package com.example.vision

import com.example.model.NormalizedPoint
import com.example.model.WandPointerMode
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.sqrt

enum class WandDragPhase {
  START,
  MOVE,
  END,
}

data class WandDragEvent(
  val phase: WandDragPhase,
  val position: NormalizedPoint,
)

data class AdaptiveRoiBounds(
  val minX: Float,
  val maxX: Float,
  val minY: Float,
  val maxY: Float,
)

data class WandPointerInput(
  val indexTipX: Float,
  val indexTipY: Float,
  val indexMcpX: Float,
  val indexMcpY: Float,
  val middleMcpX: Float = indexMcpX,
  val middleMcpY: Float = indexMcpY,
  val indexStraightnessCos: Float = 1f,
  val indexReachRatio: Float = 1.2f,
  val isOnlyIndexExtended: Boolean,
  val isTwoFingerWand: Boolean = false,
  val isTwoFingerSympathetic: Boolean = false,
  val twoFingerSpreadCos: Float = 1f,
  val twoFingerSpreadRatio: Float = 1f,
  val isOpenPalmNeutral: Boolean,
  val palmVelocity: Float,
  val frameAspectRatio: Float = 4f / 3f,
  val viewportAspectRatio: Float = frameAspectRatio,
)

data class WandPointerOutput(
  val isActive: Boolean = false,
  val isCursorVisible: Boolean = false,
  val cursorPosition: NormalizedPoint? = null,
  val isClickLocked: Boolean = false,
  val isDragging: Boolean = false,
  val clickTriggeredAt: NormalizedPoint? = null,
  val dragEvent: WandDragEvent? = null,
  val entryProgress: Float = 0f,
  val exitProgress: Float = 0f,
  val curlProgress: Float = 0f,
  val justExited: Boolean = false,
  val state: WandPointerFsm.State = WandPointerFsm.State.INACTIVE,
)

typealias WandPointerState = WandPointerFsm.State

/**
 * Hybrid index-finger "magic wand" pointer FSM with:
 * - Auto-entry (only index extended ~280ms) & Auto-exit (1s without wand posture or open palm ~380ms or hand absent ~600ms)
 * - Orientation-aware adaptive virtual trackpad ROI mapping
 * - Single-stage One-Euro smoothing + ultra-low micro-deadzone stability
 * - Lift middle finger stuck next to index = fast single Click at locked pre-lift anchor
 * - Lift middle finger spread in V shape = Touch hold + directional Drag along (indexMcp + middleMcp)/2
 */
class WandPointerFsm {
  enum class State {
    INACTIVE,
    AIMING_ARMED,
    TWO_FINGER_PENDING,
    DRAGGING,
  }

  companion object {
    const val ENTRY_HOLD_MS = 280L
    private const val ENTRY_ALWAYS_ON_SETTLE_MS = 90L
    private const val ENTRY_MAX_PALM_VEL = 0.90f
    private const val ENTRY_DRIFT_RADIUS = 0.13f

    const val WAND_INACTIVITY_EXIT_MS = 1000L
    private const val EXIT_PALM_HOLD_MS = 380L
    private const val HAND_MISSING_EXIT_MS = 600L

    private const val ROI_CENTER_X = 0.50f
    private const val ROI_CENTER_Y = 0.48f
    private const val BASE_ROI_SPAN = 0.58f
    private const val CURSOR_DEADZONE_NORM = 0.0005f

    const val TOGETHER_MAX_COS = 0.956f
    const val TOGETHER_MAX_RATIO = 1.62f
    const val V_SPREAD_MAX_COS = 0.942f
    const val V_SPREAD_MIN_RATIO = 1.82f

    const val TWO_FINGER_CLICK_DWELL_MS = 115L
    const val V_SPREAD_CONFIRM_MS = 24L
    private const val PENDING_LOST_POSE_ABORT_MS = 90L
    private const val PENDING_STALL_TIMEOUT_MS = 260L
    private const val MIN_CLICK_COOLDOWN_MS = 150L
    private const val POST_CLICK_FREEZE_MS = 220L

    private const val DRAG_SINGLE_INDEX_RELEASE_MS = 45L
    private const val DRAG_TOGETHER_RELEASE_MS = 75L
    private const val DRAG_PALM_RELEASE_MS = 45L
    private const val DRAG_LOST_POSE_GRACE_MS = 160L

    fun computeAdaptiveRoi(
      frameAspectRatio: Float = 4f / 3f,
      viewportAspectRatio: Float = frameAspectRatio,
    ): AdaptiveRoiBounds {
      val safeFrameA =
        (if (frameAspectRatio.isFinite() && frameAspectRatio > 0f) frameAspectRatio else 4f / 3f)
          .coerceIn(0.55f, 1.85f)
      val safeViewA =
        (if (viewportAspectRatio.isFinite() && viewportAspectRatio > 0f) viewportAspectRatio
        else safeFrameA)
          .coerceIn(0.45f, 2.25f)

      val viewBoost = (safeViewA / safeFrameA).coerceIn(0.72f, 1.38f).pow(0.14f)
      val sqrtFrame = sqrt(safeFrameA)

      val spanX = ((BASE_ROI_SPAN / sqrtFrame) / viewBoost).coerceIn(0.42f, 0.68f)
      val spanY = (BASE_ROI_SPAN * sqrtFrame).coerceIn(0.44f, 0.68f)

      val minX = (ROI_CENTER_X - spanX * 0.5f).coerceIn(0.08f, 0.45f)
      val maxX = (ROI_CENTER_X + spanX * 0.5f).coerceIn(0.55f, 0.92f)
      val minY = (ROI_CENTER_Y - spanY * 0.5f).coerceIn(0.08f, 0.45f)
      val maxY = (ROI_CENTER_Y + spanY * 0.5f).coerceIn(0.55f, 0.92f)

      return AdaptiveRoiBounds(minX = minX, maxX = maxX, minY = minY, maxY = maxY)
    }

    fun mapCameraPointToScreen(
      rawX: Float,
      rawY: Float,
      frameAspectRatio: Float = 4f / 3f,
      viewportAspectRatio: Float = frameAspectRatio,
    ): NormalizedPoint {
      val roi = computeAdaptiveRoi(frameAspectRatio, viewportAspectRatio)
      val nx = ((rawX - roi.minX) / max(0.1f, roi.maxX - roi.minX)).coerceIn(0f, 1f)
      val ny = ((rawY - roi.minY) / max(0.1f, roi.maxY - roi.minY)).coerceIn(0f, 1f)
      return NormalizedPoint(
        x = (0.015f + nx * 0.97f).coerceIn(0.01f, 0.99f),
        y = (0.015f + ny * 0.97f).coerceIn(0.01f, 0.99f),
      )
    }
  }

  private val cursorXFilter = OneEuroFilter(minCutoff = 1.9f, beta = 14.0f, dCutoff = 1.5f)
  private val cursorYFilter = OneEuroFilter(minCutoff = 1.9f, beta = 14.0f, dCutoff = 1.5f)
  private val dragMcpXFilter = OneEuroFilter(minCutoff = 2.1f, beta = 15.0f, dCutoff = 1.5f)
  private val dragMcpYFilter = OneEuroFilter(minCutoff = 2.1f, beta = 15.0f, dCutoff = 1.5f)

  var state: State = State.INACTIVE
    private set

  fun currentState(): State = state

  private var handSeenSinceMs = 0L
  private var handMissingSinceMs = 0L
  private var nonWandSinceMs = 0L

  private var entryHoldStartMs = 0L
  private var entryAnchorX = 0f
  private var entryAnchorY = 0f

  private var exitPalmHoldStartMs = 0L
  private var twoFingerDownAtMs = 0L
  private var vSpreadSinceMs = 0L
  private var seenVSpreadInPending = false
  private var pendingLostPoseSinceMs = 0L

  private var dragSingleIndexReleaseSinceMs = 0L
  private var dragTogetherReleaseSinceMs = 0L
  private var dragOpenPalmReleaseSinceMs = 0L
  private var dragLostPoseSinceMs = 0L
  private var lastClickAtMs = Long.MIN_VALUE / 4

  private var hasCursor = false
  private var currentCursorX = 0.5f
  private var currentCursorY = 0.5f
  private var lockedCursorX = 0.5f
  private var lockedCursorY = 0.5f
  private var delayedAnchorX = 0.5f
  private var delayedAnchorY = 0.5f
  private var delayedAnchorAtMs = 0L
  private var dragMcpOriginX = 0.5f
  private var dragMcpOriginY = 0.5f
  private var armedForNextClick = false

  fun reset() {
    state = State.INACTIVE
    handSeenSinceMs = 0L
    handMissingSinceMs = 0L
    nonWandSinceMs = 0L
    entryHoldStartMs = 0L
    exitPalmHoldStartMs = 0L
    twoFingerDownAtMs = 0L
    vSpreadSinceMs = 0L
    seenVSpreadInPending = false
    pendingLostPoseSinceMs = 0L
    dragSingleIndexReleaseSinceMs = 0L
    dragTogetherReleaseSinceMs = 0L
    dragOpenPalmReleaseSinceMs = 0L
    dragLostPoseSinceMs = 0L
    delayedAnchorAtMs = 0L
    hasCursor = false
    armedForNextClick = false
    cursorXFilter.reset()
    cursorYFilter.reset()
    dragMcpXFilter.reset()
    dragMcpYFilter.reset()
  }

  fun resetWithDragEndIfNeeded(): WandDragEvent? {
    val pendingDragEnd =
      if (state == State.DRAGGING) {
        WandDragEvent(WandDragPhase.END, NormalizedPoint(currentCursorX, currentCursorY))
      } else {
        null
      }
    reset()
    return pendingDragEnd
  }

  fun onHandMissed(mode: WandPointerMode, nowMs: Long): WandPointerOutput {
    if (mode == WandPointerMode.OFF) {
      val wasActive = state != State.INACTIVE
      val pendingDragEnd = resetWithDragEndIfNeeded()
      return WandPointerOutput(justExited = wasActive, dragEvent = pendingDragEnd)
    }

    if (handMissingSinceMs == 0L) {
      handMissingSinceMs = nowMs
    }
    val missingMs = (nowMs - handMissingSinceMs).coerceAtLeast(0L)
    val inactivityExpired =
      mode == WandPointerMode.AUTO_WAND &&
        state != State.INACTIVE &&
        nonWandSinceMs > 0L &&
        nowMs - nonWandSinceMs >= WAND_INACTIVITY_EXIT_MS

    entryHoldStartMs = 0L
    exitPalmHoldStartMs = 0L

    if (missingMs >= HAND_MISSING_EXIT_MS || inactivityExpired) {
      val wasActive = state != State.INACTIVE
      val pendingDragEnd = resetWithDragEndIfNeeded()
      return WandPointerOutput(justExited = wasActive, dragEvent = pendingDragEnd)
    }

    return if (state != State.INACTIVE && hasCursor) {
      val exitProgress =
        if (mode == WandPointerMode.AUTO_WAND && nonWandSinceMs > 0L) {
          ((nowMs - nonWandSinceMs).toFloat() / WAND_INACTIVITY_EXIT_MS).coerceIn(0f, 1f)
        } else {
          0f
        }
      WandPointerOutput(
        isActive = true,
        isCursorVisible = true,
        cursorPosition = NormalizedPoint(currentCursorX, currentCursorY),
        isClickLocked = state == State.TWO_FINGER_PENDING,
        isDragging = state == State.DRAGGING,
        exitProgress = exitProgress,
        curlProgress = if (state == State.DRAGGING) 1f else 0f,
        state = state,
      )
    } else {
      WandPointerOutput(state = state)
    }
  }

  fun update(input: WandPointerInput, mode: WandPointerMode, nowMs: Long): WandPointerOutput {
    if (mode == WandPointerMode.OFF) {
      val wasActive = state != State.INACTIVE
      val pendingDragEnd = resetWithDragEndIfNeeded()
      return WandPointerOutput(justExited = wasActive, dragEvent = pendingDragEnd)
    }

    val frameAspect = input.frameAspectRatio
    val viewAspect = input.viewportAspectRatio

    handMissingSinceMs = 0L
    if (handSeenSinceMs == 0L) {
      handSeenSinceMs = nowMs
    }

    if (state == State.INACTIVE) {
      nonWandSinceMs = 0L
      if (mode == WandPointerMode.ALWAYS_ON) {
        if (nowMs - handSeenSinceMs >= ENTRY_ALWAYS_ON_SETTLE_MS) {
          enterActiveMode(
            input = input,
            nowMs = nowMs,
            preArmed = input.isOnlyIndexExtended,
            frameAspect = frameAspect,
            viewAspect = viewAspect,
          )
        } else {
          return WandPointerOutput()
        }
      } else {
        if (input.isOnlyIndexExtended && input.palmVelocity < ENTRY_MAX_PALM_VEL) {
          if (entryHoldStartMs == 0L) {
            entryHoldStartMs = nowMs
            entryAnchorX = input.indexMcpX
            entryAnchorY = input.indexMcpY
            return WandPointerOutput(entryProgress = 0.02f)
          }
          val drift = hypot(input.indexMcpX - entryAnchorX, input.indexMcpY - entryAnchorY)
          if (drift > ENTRY_DRIFT_RADIUS) {
            entryHoldStartMs = nowMs
            entryAnchorX = input.indexMcpX
            entryAnchorY = input.indexMcpY
            return WandPointerOutput(entryProgress = 0.02f)
          }
          val heldMs = nowMs - entryHoldStartMs
          val progress = (heldMs.toFloat() / ENTRY_HOLD_MS).coerceIn(0f, 1f)
          if (heldMs < ENTRY_HOLD_MS) {
            return WandPointerOutput(entryProgress = progress)
          }
          enterActiveMode(input, nowMs, preArmed = true, frameAspect = frameAspect, viewAspect = viewAspect)
        } else {
          entryHoldStartMs = 0L
          return WandPointerOutput(entryProgress = 0f)
        }
      }
    }

    val twoFinger = input.isTwoFingerWand
    val twoFingerSymp = input.isTwoFingerSympathetic
    val spreadCos = input.twoFingerSpreadCos
    val spreadRatio = input.twoFingerSpreadRatio

    val isVSpread =
      !input.isOpenPalmNeutral &&
        (twoFinger || twoFingerSymp) &&
        (spreadCos <= V_SPREAD_MAX_COS || spreadRatio >= V_SPREAD_MIN_RATIO)
    val isTogether =
      !input.isOpenPalmNeutral &&
        twoFinger &&
        !isVSpread &&
        spreadCos >= TOGETHER_MAX_COS &&
        spreadRatio <= TOGETHER_MAX_RATIO

    var exitProgress = 0f
    if (mode == WandPointerMode.AUTO_WAND) {
      if (input.isOpenPalmNeutral) {
        if (exitPalmHoldStartMs == 0L) {
          exitPalmHoldStartMs = nowMs
        }
        val heldMs = nowMs - exitPalmHoldStartMs
        exitProgress = (heldMs.toFloat() / EXIT_PALM_HOLD_MS).coerceIn(0f, 1f)
        if (heldMs >= EXIT_PALM_HOLD_MS) {
          val pendingDragEnd = resetWithDragEndIfNeeded()
          return WandPointerOutput(justExited = true, dragEvent = pendingDragEnd)
        }
      } else {
        exitPalmHoldStartMs = 0L
      }

      val isWandPosturePresent =
        input.isOnlyIndexExtended ||
          twoFinger ||
          (state == State.DRAGGING && twoFingerSymp)

      if (isWandPosturePresent) {
        nonWandSinceMs = 0L
      } else {
        if (nonWandSinceMs == 0L) {
          nonWandSinceMs = nowMs
        }
        val inactiveMs = (nowMs - nonWandSinceMs).coerceAtLeast(0L)
        exitProgress = max(exitProgress, (inactiveMs.toFloat() / WAND_INACTIVITY_EXIT_MS).coerceIn(0f, 1f))
        if (inactiveMs >= WAND_INACTIVITY_EXIT_MS) {
          val pendingDragEnd = resetWithDragEndIfNeeded()
          return WandPointerOutput(justExited = true, dragEvent = pendingDragEnd)
        }
      }
    } else {
      exitPalmHoldStartMs = 0L
      nonWandSinceMs = 0L
    }

    val mapped = mapCameraPointToScreen(input.indexTipX, input.indexTipY, frameAspect, viewAspect)
    val smoothX = cursorXFilter.filter(mapped.x, nowMs).coerceIn(0.01f, 0.99f)
    val smoothY = cursorYFilter.filter(mapped.y, nowMs).coerceIn(0.01f, 0.99f)

    val anchorX = (input.indexMcpX + input.middleMcpX) * 0.5f
    val anchorY = (input.indexMcpY + input.middleMcpY) * 0.5f

    var clickedPoint: NormalizedPoint? = null
    var dragEvent: WandDragEvent? = null
    var actionProgress = 0f

    when (state) {
      State.AIMING_ARMED -> {
        if (
          !armedForNextClick &&
            input.isOnlyIndexExtended &&
            nowMs - lastClickAtMs >= MIN_CLICK_COOLDOWN_MS
        ) {
          armedForNextClick = true
        }

        if (
          armedForNextClick &&
            twoFinger &&
            !input.isOpenPalmNeutral &&
            nowMs - lastClickAtMs >= MIN_CLICK_COOLDOWN_MS
        ) {
          if (delayedAnchorAtMs > 0L && nowMs - delayedAnchorAtMs <= 130L) {
            lockedCursorX = delayedAnchorX
            lockedCursorY = delayedAnchorY
          } else {
            lockedCursorX = currentCursorX
            lockedCursorY = currentCursorY
          }
          currentCursorX = lockedCursorX
          currentCursorY = lockedCursorY
          twoFingerDownAtMs = nowMs
          vSpreadSinceMs = if (isVSpread) nowMs else 0L
          seenVSpreadInPending = isVSpread
          pendingLostPoseSinceMs = 0L
          state = State.TWO_FINGER_PENDING
          actionProgress = if (isVSpread) 0.35f else 0.05f
        } else if (input.isOnlyIndexExtended) {
          updateCursorSmoothly(smoothX, smoothY)
          lockedCursorX = currentCursorX
          lockedCursorY = currentCursorY
          if (delayedAnchorAtMs == 0L || nowMs - delayedAnchorAtMs >= 55L) {
            delayedAnchorX = currentCursorX
            delayedAnchorY = currentCursorY
            delayedAnchorAtMs = nowMs
          }
        } else if (
          !armedForNextClick &&
            twoFinger &&
            nowMs - lastClickAtMs <= POST_CLICK_FREEZE_MS
        ) {
          currentCursorX = lockedCursorX
          currentCursorY = lockedCursorY
        }
      }

      State.TWO_FINGER_PENDING -> {
        currentCursorX = lockedCursorX
        currentCursorY = lockedCursorY
        val heldMs = (nowMs - twoFingerDownAtMs).coerceAtLeast(0L)

        if (isVSpread) {
          if (vSpreadSinceMs == 0L) {
            vSpreadSinceMs = nowMs
          }
          seenVSpreadInPending = true
        } else {
          vSpreadSinceMs = 0L
        }

        if (twoFinger || twoFingerSymp || input.isOnlyIndexExtended) {
          pendingLostPoseSinceMs = 0L
        }

        if (input.isOpenPalmNeutral) {
          armedForNextClick = false
          lastClickAtMs = nowMs
          state = State.AIMING_ARMED
          resetFiltersTo(lockedCursorX, lockedCursorY, nowMs)
        } else if (
          isVSpread &&
            vSpreadSinceMs > 0L &&
            nowMs - vSpreadSinceMs >= V_SPREAD_CONFIRM_MS
        ) {
          state = State.DRAGGING
          dragSingleIndexReleaseSinceMs = 0L
          dragTogetherReleaseSinceMs = 0L
          dragOpenPalmReleaseSinceMs = 0L
          dragLostPoseSinceMs = 0L
          dragMcpOriginX = anchorX
          dragMcpOriginY = anchorY
          dragMcpXFilter.reset()
          dragMcpYFilter.reset()
          dragMcpXFilter.filter(anchorX, nowMs)
          dragMcpYFilter.filter(anchorY, nowMs)
          currentCursorX = lockedCursorX
          currentCursorY = lockedCursorY
          dragEvent = WandDragEvent(WandDragPhase.START, NormalizedPoint(lockedCursorX, lockedCursorY))
          actionProgress = 1f
        } else if (!twoFinger && input.isOnlyIndexExtended && !seenVSpreadInPending) {
          clickedPoint = NormalizedPoint(lockedCursorX, lockedCursorY)
          lastClickAtMs = nowMs
          armedForNextClick = true
          state = State.AIMING_ARMED
          delayedAnchorX = lockedCursorX
          delayedAnchorY = lockedCursorY
          delayedAnchorAtMs = nowMs
          resetFiltersTo(lockedCursorX, lockedCursorY, nowMs)
        } else if (
          !isVSpread &&
            isTogether &&
            !seenVSpreadInPending &&
            heldMs >= TWO_FINGER_CLICK_DWELL_MS
        ) {
          clickedPoint = NormalizedPoint(lockedCursorX, lockedCursorY)
          lastClickAtMs = nowMs
          armedForNextClick = false
          state = State.AIMING_ARMED
          delayedAnchorX = lockedCursorX
          delayedAnchorY = lockedCursorY
          delayedAnchorAtMs = nowMs
          resetFiltersTo(lockedCursorX, lockedCursorY, nowMs)
        } else if (input.isOnlyIndexExtended && seenVSpreadInPending) {
          armedForNextClick = true
          lastClickAtMs = nowMs
          state = State.AIMING_ARMED
          resetFiltersTo(lockedCursorX, lockedCursorY, nowMs)
        } else if (!twoFinger && !twoFingerSymp && !input.isOnlyIndexExtended) {
          if (pendingLostPoseSinceMs == 0L) {
            pendingLostPoseSinceMs = nowMs
          } else if (nowMs - pendingLostPoseSinceMs >= PENDING_LOST_POSE_ABORT_MS) {
            armedForNextClick = false
            state = State.AIMING_ARMED
            resetFiltersTo(lockedCursorX, lockedCursorY, nowMs)
          }
        } else if (!isVSpread && heldMs >= PENDING_STALL_TIMEOUT_MS) {
          armedForNextClick = false
          state = State.AIMING_ARMED
          resetFiltersTo(lockedCursorX, lockedCursorY, nowMs)
        } else {
          actionProgress =
            if (isVSpread && vSpreadSinceMs > 0L) {
              ((nowMs - vSpreadSinceMs).toFloat() / V_SPREAD_CONFIRM_MS).coerceIn(0.35f, 0.98f)
            } else {
              (heldMs.toFloat() / TWO_FINGER_CLICK_DWELL_MS).coerceIn(0.08f, 0.98f)
            }
        }
      }

      State.DRAGGING -> {
        actionProgress = 1f
        var shouldEndDrag = false

        if (input.isOpenPalmNeutral) {
          if (dragOpenPalmReleaseSinceMs == 0L) {
            dragOpenPalmReleaseSinceMs = nowMs
          } else if (nowMs - dragOpenPalmReleaseSinceMs >= DRAG_PALM_RELEASE_MS) {
            shouldEndDrag = true
          }
        } else {
          dragOpenPalmReleaseSinceMs = 0L
        }

        if (input.isOnlyIndexExtended) {
          if (dragSingleIndexReleaseSinceMs == 0L) {
            dragSingleIndexReleaseSinceMs = nowMs
          } else if (nowMs - dragSingleIndexReleaseSinceMs >= DRAG_SINGLE_INDEX_RELEASE_MS) {
            shouldEndDrag = true
          }
        } else {
          dragSingleIndexReleaseSinceMs = 0L
        }

        if (isTogether && !isVSpread) {
          if (dragTogetherReleaseSinceMs == 0L) {
            dragTogetherReleaseSinceMs = nowMs
          } else if (nowMs - dragTogetherReleaseSinceMs >= DRAG_TOGETHER_RELEASE_MS) {
            shouldEndDrag = true
          }
        } else {
          dragTogetherReleaseSinceMs = 0L
        }

        val hasVOrTwoDragPose =
          isVSpread || ((twoFinger || twoFingerSymp) && !isTogether && !input.isOpenPalmNeutral)
        if (
          !hasVOrTwoDragPose &&
            !input.isOnlyIndexExtended &&
            !isTogether &&
            !input.isOpenPalmNeutral
        ) {
          if (dragLostPoseSinceMs == 0L) {
            dragLostPoseSinceMs = nowMs
          } else if (nowMs - dragLostPoseSinceMs >= DRAG_LOST_POSE_GRACE_MS) {
            shouldEndDrag = true
          }
        } else {
          dragLostPoseSinceMs = 0L
        }

        if (shouldEndDrag) {
          dragEvent = WandDragEvent(WandDragPhase.END, NormalizedPoint(currentCursorX, currentCursorY))
          dragSingleIndexReleaseSinceMs = 0L
          dragTogetherReleaseSinceMs = 0L
          dragOpenPalmReleaseSinceMs = 0L
          dragLostPoseSinceMs = 0L
          lastClickAtMs = nowMs
          armedForNextClick = false
          lockedCursorX = currentCursorX
          lockedCursorY = currentCursorY
          delayedAnchorX = currentCursorX
          delayedAnchorY = currentCursorY
          delayedAnchorAtMs = nowMs
          state = State.AIMING_ARMED
          resetFiltersTo(currentCursorX, currentCursorY, nowMs)
        } else {
          val smoothAnchorX = dragMcpXFilter.filter(anchorX, nowMs)
          val smoothAnchorY = dragMcpYFilter.filter(anchorY, nowMs)
          val nextPos = computeDraggedCursor(smoothAnchorX, smoothAnchorY, frameAspect, viewAspect)
          currentCursorX = nextPos.x
          currentCursorY = nextPos.y
          dragEvent = WandDragEvent(WandDragPhase.MOVE, NormalizedPoint(currentCursorX, currentCursorY))
        }
      }

      State.INACTIVE -> Unit
    }

    return WandPointerOutput(
      isActive = true,
      isCursorVisible = hasCursor,
      cursorPosition = NormalizedPoint(currentCursorX, currentCursorY),
      isClickLocked = state == State.TWO_FINGER_PENDING,
      isDragging = state == State.DRAGGING,
      clickTriggeredAt = clickedPoint,
      dragEvent = dragEvent,
      entryProgress = 1f,
      exitProgress = exitProgress,
      curlProgress = actionProgress,
      justExited = false,
      state = state,
    )
  }

  private fun computeDraggedCursor(
    smoothAnchorX: Float,
    smoothAnchorY: Float,
    frameAspect: Float,
    viewAspect: Float,
  ): NormalizedPoint {
    val roi = computeAdaptiveRoi(frameAspect, viewAspect)
    val scaleX = 0.97f / max(0.1f, roi.maxX - roi.minX)
    val scaleY = 0.97f / max(0.1f, roi.maxY - roi.minY)
    val dx = (smoothAnchorX - dragMcpOriginX) * scaleX
    val dy = (smoothAnchorY - dragMcpOriginY) * scaleY
    return NormalizedPoint(
      x = (lockedCursorX + dx).coerceIn(0.01f, 0.99f),
      y = (lockedCursorY + dy).coerceIn(0.01f, 0.99f),
    )
  }

  private fun resetFiltersTo(x: Float, y: Float, nowMs: Long) {
    cursorXFilter.reset()
    cursorYFilter.reset()
    cursorXFilter.filter(x, nowMs)
    cursorYFilter.filter(y, nowMs)
  }

  private fun enterActiveMode(
    input: WandPointerInput,
    nowMs: Long,
    preArmed: Boolean,
    frameAspect: Float,
    viewAspect: Float,
  ) {
    nonWandSinceMs = 0L
    entryHoldStartMs = 0L
    exitPalmHoldStartMs = 0L
    twoFingerDownAtMs = 0L
    vSpreadSinceMs = 0L
    seenVSpreadInPending = false
    pendingLostPoseSinceMs = 0L
    dragSingleIndexReleaseSinceMs = 0L
    dragTogetherReleaseSinceMs = 0L
    dragOpenPalmReleaseSinceMs = 0L
    dragLostPoseSinceMs = 0L
    cursorXFilter.reset()
    cursorYFilter.reset()
    dragMcpXFilter.reset()
    dragMcpYFilter.reset()
    val mapped = mapCameraPointToScreen(input.indexTipX, input.indexTipY, frameAspect, viewAspect)
    val fx = cursorXFilter.filter(mapped.x, nowMs).coerceIn(0.01f, 0.99f)
    val fy = cursorYFilter.filter(mapped.y, nowMs).coerceIn(0.01f, 0.99f)
    currentCursorX = fx
    currentCursorY = fy
    lockedCursorX = fx
    lockedCursorY = fy
    delayedAnchorX = fx
    delayedAnchorY = fy
    delayedAnchorAtMs = nowMs
    hasCursor = true
    armedForNextClick = preArmed
    state = State.AIMING_ARMED
  }

  private fun updateCursorSmoothly(smoothX: Float, smoothY: Float) {
    if (!hasCursor) {
      currentCursorX = smoothX
      currentCursorY = smoothY
      hasCursor = true
      return
    }
    if (hypot(smoothX - currentCursorX, smoothY - currentCursorY) >= CURSOR_DEADZONE_NORM) {
      currentCursorX = smoothX
      currentCursorY = smoothY
    }
  }
}
