package com.example.vision

import android.os.SystemClock
import com.example.model.CalibrationSettings
import com.example.model.DetectionSource
import com.example.model.DetectorTelemetry
import com.example.model.DeviceAction
import com.example.model.GestureType
import com.example.model.NormalizedPoint
import com.example.model.NormalizedRect
import com.example.model.PipelineStage
import com.example.model.WandPointerMode
import kotlin.math.hypot
import kotlin.math.max

internal data class NormalizedHandFrame(
  val source: DetectionSource,
  val smoothX: Float,
  val smoothY: Float,
  val avgZ: Float = 0f,
  val palmSpan: Float = 0.2f,
  val wristAngleDeg: Float = 0f,
  val wristAngleRad: Float = 0f,
  val fingerCount: Int = 5,
  val pinchRatio: Float = 1f,
  val isPinched: Boolean = false,
  val isOpenPinch: Boolean = true,
  val pinchDistanceCm: Float? = null,
  val hasPinchDistance: Boolean = true,
  val enforcePalmHoldFingerGate: Boolean = true,
  val staticPose: GestureType? = null,
  val stableStaticGesture: GestureType? = null,
  val airPushDetected: Boolean = false,
  val pinchConfidence: Float = 0.94f,
  val speed: Float = 0f,
  val indexTipX: Float = smoothX,
  val indexTipY: Float = smoothY,
  val indexMcpX: Float = smoothX,
  val indexMcpY: Float = smoothY,
  val middleMcpX: Float = indexMcpX,
  val middleMcpY: Float = indexMcpY,
  val rawIndexTipX: Float = indexTipX,
  val rawIndexTipY: Float = indexTipY,
  val rawIndexMcpX: Float = indexMcpX,
  val rawIndexMcpY: Float = indexMcpY,
  val rawMiddleMcpX: Float = middleMcpX,
  val rawMiddleMcpY: Float = middleMcpY,
  val indexStraightnessCos: Float = 1f,
  val indexReachRatio: Float = 1.2f,
  val isOnlyIndexExtended: Boolean = false,
  val isTwoFingerWand: Boolean = false,
  val isTwoFingerSympathetic: Boolean = false,
  val twoFingerSpreadCos: Float = 1f,
  val twoFingerSpreadRatio: Float = 1f,
  val isOpenPalmNeutral: Boolean = fingerCount >= 4 && !isPinched,
)

/**
 * Orthogonal 5-gesture MediaPipe hand interaction processor + hybrid index-finger wand pointer:
 * - SWIPE_RIGHT (palm sweeps right) -> Turn page (TOUCH_SWIPE_LEFT)
 * - SWIPE_LEFT (palm sweeps left) -> Back (GLOBAL_BACK)
 * - PEACE_V (index + middle held ~340ms) -> Home (GLOBAL_HOME)
 * - THREE_FINGERS (index + middle + ring held ~340ms) -> Overview / Recents (GLOBAL_RECENTS)
 * - FIST_GRAB (closed fist held ~340ms) -> Play / Pause media (MEDIA_PLAY_PAUSE)
 * - Hybrid Wand (only index extended ~360ms in AUTO_WAND or ALWAYS_ON) -> floating cursor + curl-to-click
 *   with strict suppression of swipes/fist while aiming or clicking.
 *
 * Open palm acts strictly as a safe neutral standby pose (or clean wand exit) and never fires actions on its own.
 */
internal class HandInteractionProcessor(
  private val actionForGestureProvider: (GestureType) -> DeviceAction,
  private val onGestureDetected: (RawGestureDetection) -> Unit,
  initialSoftPaused: Boolean = false,
  private val onSoftPauseChanged: (Boolean) -> Unit = {},
  private val onWandClick: (NormalizedPoint) -> Unit = {},
  private val onWandDrag: (WandDragEvent) -> Unit = {},
) {
  companion object {
    const val WATCHDOG_INTERVAL_MS = 260L
    private const val HAND_MISSING_FILTER_GRACE_MS = 160L
    private const val ENTRY_SETTLE_MS = 220L
    private const val POSE_TRANSITION_SWIPE_GUARD_MS = 380L
    private const val POSE_MAX_PALM_VELOCITY = 0.45f
    private const val POSE_ANCHOR_RADIUS = 0.085f
    private const val PINCH_TAP_MIN_DWELL_MS = 120L
    private const val PINCH_TAP_MAX_DWELL_MS = 600L
  }

  private val stateLock = Any()

  private val handXFilter = OneEuroFilter(minCutoff = 1.4f, beta = 3.5f)
  private val handYFilter = OneEuroFilter(minCutoff = 1.4f, beta = 3.5f)
  private val kinematicsFsm = GestureKinematicsFsm()
  private val wandFsm = WandPointerFsm()

  @Volatile private var lastAnalyzedAtMs = 0L
  private var fpsWindowStartMs = SystemClock.elapsedRealtime()
  private var fpsFrameCount = 0
  @Volatile private var currentFps = 0

  @Volatile
  var currentStage: PipelineStage =
    if (initialSoftPaused) PipelineStage.SLEEP_USER_PAUSED else PipelineStage.ACTIVE_TRACKING
    private set

  private var lastTriggerAtMs = Long.MIN_VALUE / 4
  private val perGestureLastTriggerMs = mutableMapOf<GestureType, Long>()

  @Volatile
  var isUserSoftPaused: Boolean = initialSoftPaused
    private set

  // Entry gate & pose-transition anti-crosstalk state
  private var handPresentSinceMs = 0L
  private var handMissingSinceMs = 0L
  private var lastShapeKey: String? = null
  private var swipeBlockedUntilMs = 0L

  // Velocity-gated pose dwell state (PEACE_V, THREE_FINGERS, FIST_GRAB)
  private var activePoseCandidate: GestureType? = null
  private var poseHoldAnchorX = 0f
  private var poseHoldAnchorY = 0f
  private var poseHoldStartMs = 0L
  private var poseFiredForCurrentHold = false

  // Legacy optional pinch release tracking (only active if user maps PINCH_TAP)
  private var pinchWasOpen = false
  private var pinchClosedStartMs = 0L
  private var pinchFired = false

  // Shared telemetry snapshot state
  @Volatile var latestHandPoints: List<NormalizedPoint> = emptyList()
  @Volatile var latestPrimaryHandSide: String? = null
  @Volatile var latestHandConnections: List<Pair<Int, Int>> = emptyList()
  @Volatile var latestIsMediaPipeActive: Boolean = false
  @Volatile var latestPredictedRoi: NormalizedRect? = null
  @Volatile var latestStaticPoseLabel: String? = null
  @Volatile var latestFingerCount: Int? = null
  @Volatile var latestWristAngleDeg: Float = 0f
  @Volatile var latestHandDepthZ: Float = 0f
  @Volatile var latestHoldProgress: Float = 0f
  @Volatile var latestPinchRatio: Float = 1f
  @Volatile var latestPinchDistanceCm: Float? = null
  @Volatile var latestPeakVelocity: Float = 0f
  @Volatile var latestMeanLuma: Float = 0.5f
  @Volatile var latestEgoSuppressed: Boolean = false
  @Volatile var lastDetectedGesture: GestureType? = null
  @Volatile var lastDetectedTimestamp: Long = 0L
  @Volatile var lastDetectedElapsedMs: Long = 0L
  @Volatile var latestFrameWidth: Int = 0
  @Volatile var latestFrameHeight: Int = 0
  @Volatile var latestViewportAspectRatio: Float = 0f
  @Volatile var latestWandMode: WandPointerMode = WandPointerMode.AUTO_WAND
  @Volatile var latestWandOutput: WandPointerOutput = WandPointerOutput()
  @Volatile var latestOnlyIndexPose: Boolean = false
  @Volatile var lastWandClickTimestamp: Long = 0L

  fun isWandCursorActive(): Boolean = !isUserSoftPaused && latestWandOutput.isActive

  fun lastAnalyzedTimeMs(): Long = lastAnalyzedAtMs

  fun updateViewportMetrics(width: Int, height: Int) {
    if (width <= 0 || height <= 0) return
    synchronized(stateLock) {
      latestViewportAspectRatio = width.toFloat() / height.toFloat()
    }
  }

  fun updateFrameMetrics(width: Int, height: Int, egoSuppressed: Boolean) {
    synchronized(stateLock) {
      latestFrameWidth = width
      latestFrameHeight = height
      latestEgoSuppressed = egoSuppressed
    }
  }

  fun updateMeanLuma(meanLuma: Float) {
    synchronized(stateLock) {
      latestMeanLuma = meanLuma
    }
  }

  fun setMediaPipeActive(active: Boolean) {
    synchronized(stateLock) {
      latestIsMediaPipeActive = active
    }
  }

  fun updatePredictedRoi(roi: NormalizedRect?) {
    synchronized(stateLock) {
      latestPredictedRoi = roi
    }
  }

  fun onMediaPipeTransientMiss() {
    synchronized(stateLock) {
      latestPredictedRoi = null
      latestStaticPoseLabel = null
    }
  }

  fun clearMediaPipeMissTelemetry() {
    synchronized(stateLock) {
      latestPredictedRoi = null
      latestPrimaryHandSide = null
      latestPinchDistanceCm = null
      latestStaticPoseLabel = null
      latestFingerCount = null
    }
  }

  fun updateMediaPipeTelemetry(
    points21: List<NormalizedPoint>,
    handSide: String?,
    connections: List<Pair<Int, Int>>,
    staticPoseLabel: String?,
    fingerCount: Int,
    wristAngleDeg: Float,
    avgZ: Float,
    pinchRatio: Float,
    pinchDistanceCm: Float?,
    speed: Float,
  ) {
    synchronized(stateLock) {
      latestHandPoints = points21
      latestPrimaryHandSide = handSide
      latestHandConnections = connections
      latestStaticPoseLabel = staticPoseLabel
      latestFingerCount = fingerCount
      latestWristAngleDeg = wristAngleDeg
      latestHandDepthZ = avgZ
      latestPinchRatio = pinchRatio
      latestPinchDistanceCm = pinchDistanceCm
      latestPeakVelocity = max(latestPeakVelocity * 0.6f, speed)
    }
  }

  private fun clearPoseDwellLocked() {
    activePoseCandidate = null
    poseHoldStartMs = 0L
    poseFiredForCurrentHold = false
    latestHoldProgress = 0f
  }

  private fun clearTransientPoseAndEntryLocked() {
    handPresentSinceMs = 0L
    lastShapeKey = null
    swipeBlockedUntilMs = 0L
    clearPoseDwellLocked()
    pinchClosedStartMs = 0L
    pinchFired = false
    pinchWasOpen = false
  }

  fun setUserSoftPaused(paused: Boolean): Boolean {
    var pendingDragEnd: WandDragEvent? = null
    synchronized(stateLock) {
      isUserSoftPaused = paused
      if (paused) {
        clearPoseDwellLocked()
        pinchClosedStartMs = 0L
        pinchFired = false
        kinematicsFsm.clearHoldOnly()
        pendingDragEnd = wandFsm.resetWithDragEndIfNeeded()
        latestWandOutput = WandPointerOutput()
        latestOnlyIndexPose = false
        currentStage = PipelineStage.SLEEP_USER_PAUSED
      } else {
        currentStage = PipelineStage.ACTIVE_TRACKING
      }
    }
    pendingDragEnd?.let(onWandDrag)
    onSoftPauseChanged(paused)
    return paused
  }

  fun toggleUserSoftPause(): Boolean = setUserSoftPaused(!isUserSoftPaused)

  fun updateWandMode(mode: WandPointerMode) {
    var pendingDragEnd: WandDragEvent? = null
    synchronized(stateLock) {
      latestWandMode = mode
      if (mode == WandPointerMode.OFF) {
        pendingDragEnd = wandFsm.resetWithDragEndIfNeeded()
        latestOnlyIndexPose = false
        latestWandOutput = WandPointerOutput()
      }
    }
    pendingDragEnd?.let(onWandDrag)
  }

  fun enterScreenSleepIfNeeded(
    nowMs: Long,
    watchdogIntervalMs: Long,
  ): Boolean {
    val shouldUpdate: Boolean
    var pendingDragEnd: WandDragEvent? = null
    synchronized(stateLock) {
      val enteringSleep = currentStage != PipelineStage.SLEEP_SCREEN_OFF
      currentStage = PipelineStage.SLEEP_SCREEN_OFF
      pinchClosedStartMs = 0L
      pinchFired = false
      if (enteringSleep) {
        kinematicsFsm.reset()
        pendingDragEnd = wandFsm.resetWithDragEndIfNeeded()
        handXFilter.reset()
        handYFilter.reset()
        handMissingSinceMs = 0L
        clearTransientPoseAndEntryLocked()
        latestHandPoints = emptyList()
        latestPrimaryHandSide = null
        latestHandConnections = emptyList()
        latestPredictedRoi = null
        latestStaticPoseLabel = null
        latestFingerCount = null
        latestPeakVelocity = 0f
        latestPinchRatio = 1f
        latestPinchDistanceCm = null
        latestWandOutput = WandPointerOutput()
        latestOnlyIndexPose = false
      }
      shouldUpdate = enteringSleep || (nowMs - lastAnalyzedAtMs >= watchdogIntervalMs)
      if (shouldUpdate) {
        lastAnalyzedAtMs = nowMs
      }
    }
    pendingDragEnd?.let(onWandDrag)
    return shouldUpdate
  }

  fun resetTransientTrackingOnStop(nowMs: Long) {
    var pendingDragEnd: WandDragEvent? = null
    synchronized(stateLock) {
      clearTransientPoseAndEntryLocked()
      kinematicsFsm.reset()
      pendingDragEnd = wandFsm.resetWithDragEndIfNeeded()
      handXFilter.reset()
      handYFilter.reset()
      handMissingSinceMs = 0L
      latestHandPoints = emptyList()
      latestPrimaryHandSide = null
      latestHandConnections = emptyList()
      latestPredictedRoi = null
      latestStaticPoseLabel = null
      latestFingerCount = null
      latestPeakVelocity = 0f
      latestPinchRatio = 1f
      latestPinchDistanceCm = null
      latestWandOutput = WandPointerOutput()
      latestOnlyIndexPose = false
      if (!isUserSoftPaused) {
        currentStage = PipelineStage.ACTIVE_TRACKING
      }
      lastAnalyzedAtMs = nowMs
    }
    pendingDragEnd?.let(onWandDrag)
  }

  fun resetHandTrackingOutputs(
    nowMs: Long,
    wandMode: WandPointerMode = latestWandMode,
  ) {
    var pendingDragEnd: WandDragEvent? = null
    synchronized(stateLock) {
      if (handMissingSinceMs == 0L) {
        handMissingSinceMs = nowMs
      }
      val missingDurationMs = (nowMs - handMissingSinceMs).coerceAtLeast(0L)
      latestPredictedRoi = null
      latestStaticPoseLabel = null
      latestOnlyIndexPose = false
      val wandOut = wandFsm.onHandMissed(wandMode, nowMs)
      latestWandOutput = wandOut
      pendingDragEnd = wandOut.dragEvent
      if (wandOut.justExited) {
        swipeBlockedUntilMs = nowMs + POSE_TRANSITION_SWIPE_GUARD_MS
      }
      if (missingDurationMs >= HAND_MISSING_FILTER_GRACE_MS) {
        handXFilter.reset()
        handYFilter.reset()
        latestHandPoints = emptyList()
        latestPrimaryHandSide = null
        latestHandConnections = emptyList()
        latestPinchDistanceCm = null
        latestFingerCount = null
        kinematicsFsm.reset()
        clearTransientPoseAndEntryLocked()
        latestPeakVelocity = 0f
        latestPinchRatio = 1f
        if (!isUserSoftPaused && currentStage == PipelineStage.REFRACTORY) {
          currentStage = PipelineStage.ACTIVE_TRACKING
        }
      }
    }
    pendingDragEnd?.let(onWandDrag)
  }

  private fun resolveShapeKey(frame: NormalizedHandFrame): String =
    when (val pose = frame.staticPose) {
      GestureType.FIST_GRAB,
      GestureType.PEACE_V,
      GestureType.THREE_FINGERS,
      -> pose.name
      else ->
        when {
          frame.fingerCount >= 4 -> "OPEN_PALM"
          frame.fingerCount <= 1 -> "CURLED"
          else -> "TRANSITION_${frame.fingerCount}"
        }
    }

  fun processHandFrame(
    frame: NormalizedHandFrame,
    settings: CalibrationSettings,
    nowMs: Long,
  ) {
    if (isUserSoftPaused) {
      synchronized(stateLock) {
        handMissingSinceMs = 0L
        clearPoseDwellLocked()
        pinchClosedStartMs = 0L
        pinchFired = false
        kinematicsFsm.clearHoldOnly()
      }
      return
    }

    val filteredX: Float
    val filteredY: Float
    val settlingEntry: Boolean
    val allowSwipesNow: Boolean
    val wandOut: WandPointerOutput
    synchronized(stateLock) {
      handMissingSinceMs = 0L
      if (handPresentSinceMs == 0L) {
        handPresentSinceMs = nowMs
      }

      // Actually feed One-Euro smoothed palm center coordinates into the kinematics FSM
      filteredX = handXFilter.filter(frame.smoothX, nowMs).coerceIn(0f, 1f)
      filteredY = handYFilter.filter(frame.smoothY, nowMs).coerceIn(0f, 1f)

      val frameAspectRatio =
        if (latestFrameWidth > 0 && latestFrameHeight > 0) {
          latestFrameWidth.toFloat() / latestFrameHeight.toFloat()
        } else {
          4f / 3f
        }
      val viewportAspectRatio =
        if (latestViewportAspectRatio > 0f) latestViewportAspectRatio else frameAspectRatio

      latestWandMode = settings.wandPointerMode
      latestOnlyIndexPose = frame.isOnlyIndexExtended
      wandOut =
        wandFsm.update(
          input =
            WandPointerInput(
              indexTipX = frame.rawIndexTipX,
              indexTipY = frame.rawIndexTipY,
              indexMcpX = frame.rawIndexMcpX,
              indexMcpY = frame.rawIndexMcpY,
              middleMcpX = frame.rawMiddleMcpX,
              middleMcpY = frame.rawMiddleMcpY,
              indexStraightnessCos = frame.indexStraightnessCos,
              indexReachRatio = frame.indexReachRatio,
              isOnlyIndexExtended = frame.isOnlyIndexExtended,
              isTwoFingerWand = frame.isTwoFingerWand,
              isTwoFingerSympathetic = frame.isTwoFingerSympathetic,
              twoFingerSpreadCos = frame.twoFingerSpreadCos,
              twoFingerSpreadRatio = frame.twoFingerSpreadRatio,
              isOpenPalmNeutral = frame.isOpenPalmNeutral,
              palmVelocity = frame.speed,
              frameAspectRatio = frameAspectRatio,
              viewportAspectRatio = viewportAspectRatio,
            ),
          mode = settings.wandPointerMode,
          nowMs = nowMs,
        )
      latestWandOutput = wandOut

      if (wandOut.clickTriggeredAt != null) {
        lastWandClickTimestamp = System.currentTimeMillis()
      }

      if (wandOut.isActive) {
        clearPoseDwellLocked()
        pinchClosedStartMs = 0L
        pinchFired = false
        kinematicsFsm.clearSwipeHistory()
        latestHoldProgress = wandOut.curlProgress
        currentStage = PipelineStage.ACTIVE_TRACKING
      } else {
        if (wandOut.justExited) {
          kinematicsFsm.reset()
          swipeBlockedUntilMs = nowMs + 450L
        }
        // Guard against folding/opening finger transitions masquerading as lateral palm swipes
        val currentShape = resolveShapeKey(frame)
        if (lastShapeKey != null && lastShapeKey != currentShape) {
          swipeBlockedUntilMs = nowMs + POSE_TRANSITION_SWIPE_GUARD_MS
          kinematicsFsm.clearSwipeHistory()
        }
        lastShapeKey = currentShape
      }

      settlingEntry = (nowMs - handPresentSinceMs) < ENTRY_SETTLE_MS
      if (settlingEntry) {
        kinematicsFsm.clearSwipeHistory()
      }
      allowSwipesNow = !wandOut.isActive && !settlingEntry && nowMs >= swipeBlockedUntilMs
    }

    if (wandOut.dragEvent != null) {
      onWandDrag(wandOut.dragEvent)
    }

    if (wandOut.clickTriggeredAt != null) {
      onWandClick(wandOut.clickTriggeredAt)
    }

    // Strict mode isolation: when Wand pointer is active, NEVER fire swipes, FIST_GRAB, PEACE_V, or THREE_FINGERS
    if (wandOut.isActive) {
      return
    }

    // Distance-adaptive & orientation-aware palm scale
    val frameAspect =
      if (latestFrameWidth > 0 && latestFrameHeight > 0) {
        (latestFrameWidth.toFloat() / latestFrameHeight.toFloat()).coerceIn(0.6f, 1.8f)
      } else {
        1f
      }
    val aspectSwipeComp =
      if (frameAspect > 1.05f) (1f / kotlin.math.sqrt(frameAspect)).coerceIn(0.75f, 1.0f) else 1f
    val effectiveScale = ((frame.palmSpan / 0.18f) * 0.35f * aspectSwipeComp).coerceIn(0.20f, 0.55f)

    if (!settlingEntry && frame.airPushDetected && actionForGestureProvider(GestureType.AIR_PUSH) != DeviceAction.NONE) {
      val emitted =
        tryEmitGesture(
          RawGestureDetection(
            gesture = GestureType.AIR_PUSH,
            source = frame.source,
            confidence = 0.93f,
          ),
          settings,
          nowMs,
        )
      if (emitted) {
        synchronized(stateLock) {
          kinematicsFsm.reset()
          clearPoseDwellLocked()
          pinchClosedStartMs = 0L
          pinchFired = false
        }
        return
      }
    }

    val fsmOutput =
      synchronized(stateLock) {
        kinematicsFsm.update(
          x = filteredX,
          y = filteredY,
          shoulderY = 0.86f,
          bodyScale = effectiveScale,
          sensitivity = settings.sensitivity,
          holdDurationMs = settings.holdDurationMs,
          nowMs = nowMs,
          allowSwipes = allowSwipesNow,
          allowVerticalSwipes = false,
          allowHold = false, // Open palm is strictly a safe neutral rest state
        )
      }

    synchronized(stateLock) {
      latestPeakVelocity = fsmOutput.peakVelocity
      currentStage =
        when (fsmOutput.state) {
          GestureKinematicsFsm.State.REFRACTORY_RETURN -> PipelineStage.REFRACTORY
          else -> PipelineStage.ACTIVE_TRACKING
        }
    }

    if (fsmOutput.detectedGesture != null) {
      val emitted =
        tryEmitGesture(
          RawGestureDetection(
            gesture = fsmOutput.detectedGesture,
            source = frame.source,
            confidence = fsmOutput.confidence,
          ),
          settings,
          nowMs,
        )
      if (emitted) {
        synchronized(stateLock) {
          clearPoseDwellLocked()
          pinchClosedStartMs = 0L
          pinchFired = false
        }
        return
      }
    }

    // Velocity-gated pose dwell for orthogonal static poses (PEACE_V, THREE_FINGERS, FIST_GRAB)
    val poseCandidate = frame.staticPose
    val poseAction =
      if (poseCandidate != null) actionForGestureProvider(poseCandidate) else DeviceAction.NONE
    var poseToEmit: GestureType? = null

    synchronized(stateLock) {
      val isNeutralOrBlocked =
        poseCandidate == null ||
          poseAction == DeviceAction.NONE ||
          settlingEntry ||
          fsmOutput.state == GestureKinematicsFsm.State.REFRACTORY_RETURN
      if (isNeutralOrBlocked) {
        clearPoseDwellLocked()
      } else {
        if (poseCandidate != activePoseCandidate) {
          activePoseCandidate = poseCandidate
          poseHoldAnchorX = filteredX
          poseHoldAnchorY = filteredY
          poseHoldStartMs = nowMs
          poseFiredForCurrentHold = false
          latestHoldProgress = 0f
        } else if (poseFiredForCurrentHold) {
          // Stay locked until user leaves the pose so holding a fist never toggles twice
          latestHoldProgress = 1f
        } else {
          val palmDrift = hypot(filteredX - poseHoldAnchorX, filteredY - poseHoldAnchorY)
          if (fsmOutput.peakVelocity >= POSE_MAX_PALM_VELOCITY || palmDrift > POSE_ANCHOR_RADIUS) {
            poseHoldAnchorX = filteredX
            poseHoldAnchorY = filteredY
            poseHoldStartMs = nowMs
            latestHoldProgress = 0f
          } else {
            val heldMs = nowMs - poseHoldStartMs
            val targetMs = settings.holdDurationMs.toFloat().coerceAtLeast(180f)
            latestHoldProgress = (heldMs / targetMs).coerceIn(0f, 1f)
            if (heldMs >= settings.holdDurationMs) {
              poseToEmit = poseCandidate
            }
          }
        }
      }
    }

    poseToEmit?.let { pendingPose ->
      val emitted =
        tryEmitGesture(
          RawGestureDetection(
            gesture = pendingPose,
            source = frame.source,
            confidence = 0.95f,
          ),
          settings,
          nowMs,
        )
      if (emitted) {
        synchronized(stateLock) {
          poseFiredForCurrentHold = true
          latestHoldProgress = 1f
          kinematicsFsm.clearSwipeHistory()
        }
        return
      }
    }

    // Legacy optional Pinch Tap (only evaluates if user explicitly maps PINCH_TAP != NONE)
    if (
      !settlingEntry &&
        frame.hasPinchDistance &&
        fsmOutput.peakVelocity < POSE_MAX_PALM_VELOCITY &&
        actionForGestureProvider(GestureType.PINCH_TAP) != DeviceAction.NONE
    ) {
      val shouldEmitPinch =
        synchronized(stateLock) {
          if (frame.isOpenPinch) {
            val releasedQuickPinch =
              pinchWasOpen &&
                pinchClosedStartMs > 0L &&
                !pinchFired &&
                (nowMs - pinchClosedStartMs) in PINCH_TAP_MIN_DWELL_MS..PINCH_TAP_MAX_DWELL_MS
            pinchWasOpen = true
            pinchClosedStartMs = 0L
            pinchFired = false
            releasedQuickPinch
          } else if (pinchWasOpen && frame.isPinched) {
            if (pinchClosedStartMs == 0L) {
              pinchClosedStartMs = nowMs
            } else if (nowMs - pinchClosedStartMs > PINCH_TAP_MAX_DWELL_MS) {
              pinchFired = true
            }
            false
          } else {
            false
          }
        }
      if (shouldEmitPinch) {
        val emitted =
          tryEmitGesture(
            RawGestureDetection(
              gesture = GestureType.PINCH_TAP,
              source = frame.source,
              confidence = frame.pinchConfidence,
            ),
            settings,
            nowMs,
          )
        if (emitted) {
          synchronized(stateLock) {
            kinematicsFsm.reset()
            clearPoseDwellLocked()
          }
        }
      }
    }
  }

  private fun tryEmitGesture(
    detection: RawGestureDetection,
    settings: CalibrationSettings,
    nowMs: Long,
  ): Boolean {
    val resolvedAction = actionForGestureProvider(detection.gesture)
    if (resolvedAction == DeviceAction.NONE || isUserSoftPaused) {
      return false
    }

    var shouldInvokeGesture = false
    synchronized(stateLock) {
      val cooldownFloor = settings.cooldownMs
      if (nowMs - lastTriggerAtMs < cooldownFloor) {
        return false
      }
      val lastForGesture = perGestureLastTriggerMs[detection.gesture] ?: (Long.MIN_VALUE / 4)
      if (nowMs - lastForGesture < cooldownFloor) {
        return false
      }

      lastTriggerAtMs = nowMs
      perGestureLastTriggerMs[detection.gesture] = nowMs
      lastDetectedGesture = detection.gesture
      lastDetectedTimestamp = System.currentTimeMillis()
      lastDetectedElapsedMs = nowMs
      shouldInvokeGesture = true
    }

    if (shouldInvokeGesture) {
      onGestureDetected(detection)
    }
    return shouldInvokeGesture
  }

  fun recordCommittedFrame(nowMs: Long) {
    synchronized(stateLock) {
      lastAnalyzedAtMs = nowMs
      fpsFrameCount++
      if (nowMs - fpsWindowStartMs >= 1000L) {
        currentFps = fpsFrameCount
        fpsFrameCount = 0
        fpsWindowStartMs = nowMs
      }
    }
  }

  fun buildTelemetrySnapshot(
    exposureEv: Int,
    isLowLightBoostActive: Boolean,
    thermalThrottled: Boolean,
  ): DetectorTelemetry {
    synchronized(stateLock) {
      val snapshotStage = if (isUserSoftPaused) PipelineStage.SLEEP_USER_PAUSED else currentStage
      return DetectorTelemetry(
        fps = currentFps,
        handPoints = latestHandPoints,
        handConnections = latestHandConnections,
        handPoints3dCount = if (latestIsMediaPipeActive && latestHandPoints.size == 21) 21 else 0,
        handsDetectedCount = if (latestHandPoints.isNotEmpty()) 1 else 0,
        primaryHandSide = latestPrimaryHandSide,
        isMediaPipeActive = latestIsMediaPipeActive,
        predictedRoi = latestPredictedRoi,
        activeStaticHandPose = latestStaticPoseLabel,
        fingerCount = latestFingerCount,
        wristAngleDeg = latestWristAngleDeg,
        handDepthZ = latestHandDepthZ,
        holdProgress = latestHoldProgress,
        pinchRatio = latestPinchRatio,
        pinchDistanceCm = latestPinchDistanceCm,
        peakVelocity = latestPeakVelocity,
        meanLuma = latestMeanLuma,
        exposureEv = exposureEv,
        isLowLightBoostActive = isLowLightBoostActive,
        pipelineStage = snapshotStage,
        egoMotionSuppressed = latestEgoSuppressed,
        thermalThrottled = thermalThrottled,
        isUserSoftPaused = isUserSoftPaused,
        pointerPosition = if (latestWandOutput.isCursorVisible) latestWandOutput.cursorPosition else null,
        isPointerDragging = latestWandOutput.isDragging,
        wandMode = latestWandMode,
        isWandActive = latestWandOutput.isActive,
        isWandClickLocked = latestWandOutput.isClickLocked,
        isOnlyIndexPose = latestOnlyIndexPose,
        wandEntryProgress = latestWandOutput.entryProgress,
        wandCurlProgress = latestWandOutput.curlProgress,
        lastWandClickTimestamp = lastWandClickTimestamp,
        lastDetectedGesture = lastDetectedGesture,
        lastDetectionTimestamp = lastDetectedTimestamp,
        lastDetectionElapsedMs = lastDetectedElapsedMs,
        frameWidth = latestFrameWidth,
        frameHeight = latestFrameHeight,
      )
    }
  }
}
