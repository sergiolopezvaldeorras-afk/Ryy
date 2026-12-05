package com.example

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.data.GesturePreferencesRepository
import com.example.model.CalibrationSettings
import com.example.model.DeviceAction
import com.example.model.GestureType
import com.example.model.NormalizedPoint
import com.example.model.NormalizedRect
import com.example.model.WandPointerMode
import com.example.service.DetectorCoordinator
import com.example.vision.HandPoseAnalysis
import com.example.vision.HybridGestureAnalyzer
import com.example.vision.Landmark3D
import com.example.vision.LowLightController
import com.example.vision.MediaPipeFrameOutput
import com.example.vision.RawGestureDetection
import com.example.vision.SensorFusionMonitor
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class GestoCamAuditFixesTest {

  private fun mpFrame(
    palm: NormalizedPoint,
    pinchRatio: Float = 0.85f,
    isPinched: Boolean = pinchRatio < 0.34f,
    fingerCount: Int = 5,
    staticPose: GestureType? = null,
    staticPoseLabel: String? = "Palma neutra (lista)",
    airPushDetected: Boolean = false,
    indexTip: NormalizedPoint = palm,
    middleMcp: NormalizedPoint = palm,
    indexStraightnessCos: Float = 1f,
    indexReachRatio: Float = 1.25f,
    isOnlyIndexExtended: Boolean = false,
    isTwoFingerWand: Boolean = false,
    isTwoFingerSympathetic: Boolean = false,
    twoFingerSpreadCos: Float = 1f,
    twoFingerSpreadRatio: Float = 1f,
    isOpenPalmNeutral: Boolean = fingerCount >= 4 && !isPinched,
  ): MediaPipeFrameOutput =
    MediaPipeFrameOutput(
      analysis =
        HandPoseAnalysis(
          points21 = List(21) { palm },
          landmarks3d = List(21) { Landmark3D(palm.x, palm.y, 0f) },
          worldLandmarks3d = List(21) { Landmark3D(palm.x, palm.y, 0f) },
          bounds = NormalizedRect(0.25f, 0.25f, 0.75f, 0.75f),
          primaryIndexTip = indexTip,
          indexMcp = palm,
          middleMcp = middleMcp,
          palmCenter = palm,
          pinchRatio = pinchRatio,
          isPinched = isPinched,
          fingerCount = fingerCount,
          staticPose = staticPose,
          staticPoseLabel = staticPoseLabel,
          wristAngleRad = 0f,
          wristAngleDeg = 0f,
          avgZ = 0f,
          palmSpan = 0.18f,
          indexStraightnessCos = indexStraightnessCos,
          indexReachRatio = indexReachRatio,
          isOnlyIndexExtended = isOnlyIndexExtended,
          isTwoFingerWand = isTwoFingerWand,
          isTwoFingerSympathetic = isTwoFingerSympathetic,
          twoFingerSpreadCos = twoFingerSpreadCos,
          twoFingerSpreadRatio = twoFingerSpreadRatio,
          isOpenPalmNeutral = isOpenPalmNeutral,
        ),
      secondaryHandPoints = emptyList(),
      handsDetectedCount = 1,
      primaryHandSide = "Der.",
      stableStaticGesture = null,
      airPushDetected = airPushDetected,
      bimanualGesture = null,
    )

  private fun createAnalyzer(
    context: Context,
    settingsProvider: () -> CalibrationSettings = { CalibrationSettings.minimalistDefaults() },
    actionForGestureProvider: (GestureType) -> DeviceAction = {
      GesturePreferencesRepository.defaultActionFor(it)
    },
    onGestureDetected: (RawGestureDetection) -> Unit = {},
    onWandClick: (NormalizedPoint) -> Unit = {},
  ): HybridGestureAnalyzer =
    HybridGestureAnalyzer(
      context = context,
      sensorFusion = SensorFusionMonitor(context),
      lowLightController = LowLightController(),
      settingsProvider = settingsProvider,
      actionForGestureProvider = actionForGestureProvider,
      onTelemetry = {},
      onGestureDetected = onGestureDetected,
      onLuminanceSampled = {},
      onWandClick = onWandClick,
    )

  @Test
  fun `detector coordinator shutdown preserves auto start flag while explicit user stop persists`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    try {
      DetectorCoordinator.setUserStoppedDetector(false)
      DetectorCoordinator.shutdown(context)
      assertFalse(
        "Closing MainActivity without explicit user stop must NOT disable auto-start on reopen",
        DetectorCoordinator.userStoppedDetector.value,
      )

      DetectorCoordinator.setUserStoppedDetector(true)
      assertTrue(DetectorCoordinator.userStoppedDetector.value)
    } finally {
      DetectorCoordinator.setSuppressForegroundRebind(false)
      DetectorCoordinator.setUserStoppedDetector(true)
      DetectorCoordinator.shutdown(context)
    }
  }

  @Test
  fun `transient miss under 160ms preserves 21-point skeleton and hold progress while prolonged miss clears`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val settings = CalibrationSettings.minimalistDefaults().copy(holdDurationMs = 500)
    val analyzer = createAnalyzer(context = context, settingsProvider = { settings })

    try {
      // Pass 220ms entry gate with neutral palm, then hold FIST_GRAB stationary to accumulate progress
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.50f, 0.45f)), settings, nowMs = 1000L)
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.50f, 0.45f), fingerCount = 0, staticPose = GestureType.FIST_GRAB, staticPoseLabel = "Puño cerrado"),
        settings,
        nowMs = 1240L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.502f, 0.451f), fingerCount = 0, staticPose = GestureType.FIST_GRAB, staticPoseLabel = "Puño cerrado"),
        settings,
        nowMs = 1520L,
      )
      val beforeMiss = analyzer.telemetrySnapshotForTest()
      assertEquals(21, beforeMiss.handPoints.size)
      assertTrue("Hold progress should build above 0.4 before miss", beforeMiss.holdProgress > 0.4f)

      // Brief 50ms miss (< 160ms grace window) preserves skeleton & hold progress
      analyzer.handleMediaPipeMissForTest(nowMs = 1570L)
      val duringBriefMiss = analyzer.telemetrySnapshotForTest()
      assertEquals(21, duringBriefMiss.handPoints.size)
      assertEquals(beforeMiss.holdProgress, duringBriefMiss.holdProgress, 0.001f)
      assertNull(duringBriefMiss.activeStaticHandPose)

      // Prolonged 230ms miss (>= 160ms grace window) clears skeleton and hold progress
      analyzer.handleMediaPipeMissForTest(nowMs = 1800L)
      val afterProlongedMiss = analyzer.telemetrySnapshotForTest()
      assertTrue("Prolonged miss >= 160ms must clear handPoints", afterProlongedMiss.handPoints.isEmpty())
      assertEquals(0f, afterProlongedMiss.holdProgress, 0.001f)
      assertNull(afterProlongedMiss.fingerCount)
    } finally {
      analyzer.close()
    }
  }

  @Test
  fun `entry gate and shape transition guard block phantom swipes and pose dwell fires once per hold`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val detected = mutableListOf<GestureType>()
    val settings = CalibrationSettings.minimalistDefaults().copy(cooldownMs = 150, holdDurationMs = 340)
    val analyzer =
      createAnalyzer(
        context = context,
        settingsProvider = { settings },
        onGestureDetected = { detected.add(it.gesture) },
      )

    try {
      // 1. Hand enters moving right within 220ms entry gate -> zero phantom swipe
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.20f, 0.45f)), settings, nowMs = 1000L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.45f, 0.45f)), settings, nowMs = 1070L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.72f, 0.45f)), settings, nowMs = 1140L)
      assertTrue("Swipes inside 220ms entry gate must be blocked: $detected", detected.isEmpty())

      // 2. Shape transition (open palm -> fist) blocks swipes for 380ms
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.30f, 0.45f), fingerCount = 5), settings, nowMs = 1500L)
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.30f, 0.45f), fingerCount = 0, staticPose = GestureType.FIST_GRAB),
        settings,
        nowMs = 1600L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.55f, 0.45f), fingerCount = 0, staticPose = GestureType.FIST_GRAB),
        settings,
        nowMs = 1680L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.80f, 0.45f), fingerCount = 0, staticPose = GestureType.FIST_GRAB),
        settings,
        nowMs = 1760L,
      )
      assertTrue("Swipe right after finger shape change must be blocked: $detected", detected.isEmpty())

      // 3. Holding FIST_GRAB steady for >= 340ms fires ONCE per hold
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.50f, 0.45f), fingerCount = 0, staticPose = GestureType.FIST_GRAB),
        settings,
        nowMs = 2200L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.502f, 0.451f), fingerCount = 0, staticPose = GestureType.FIST_GRAB),
        settings,
        nowMs = 2560L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.503f, 0.451f), fingerCount = 0, staticPose = GestureType.FIST_GRAB),
        settings,
        nowMs = 3100L,
      )
      assertEquals(listOf(GestureType.FIST_GRAB), detected)
    } finally {
      analyzer.close()
    }
  }

  @Test
  fun `minimalist analyzer ignores vertical lifts and open palm rest while firing all 5 orthogonal gestures cleanly`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val detected = mutableListOf<GestureType>()
    val settings = CalibrationSettings.minimalistDefaults().copy(cooldownMs = 200, holdDurationMs = 340)
    val analyzer =
      createAnalyzer(
        context = context,
        settingsProvider = { settings },
        onGestureDetected = { detected.add(it.gesture) },
      )

    try {
      // Entry settle past 220ms
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.50f, 0.82f)), settings, nowMs = 800L)

      // 1. Raising hand vertically from chest toward face -> zero phantom vertical swipes
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.50f, 0.78f)), settings, nowMs = 1050L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.50f, 0.54f)), settings, nowMs = 1130L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.50f, 0.28f)), settings, nowMs = 1210L)
      assertTrue("Vertical hand lift must not trigger SWIPE_UP/DOWN, got=$detected", detected.isEmpty())

      // Open palm held steady for > 1s -> safe neutral standby, NEVER fires actions
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.50f, 0.45f), fingerCount = 5, staticPose = null), settings, nowMs = 1500L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.50f, 0.45f), fingerCount = 5, staticPose = null), settings, nowMs = 2200L)
      assertTrue("Neutral open palm must never fire an action: $detected", detected.isEmpty())

      // 2. Move right -> SWIPE_RIGHT
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.20f, 0.45f)), settings, nowMs = 2700L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.46f, 0.45f)), settings, nowMs = 2780L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.74f, 0.45f)), settings, nowMs = 2860L)
      assertEquals(listOf(GestureType.SWIPE_RIGHT), detected)

      // 3. Move left after refractory -> SWIPE_LEFT
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.80f, 0.45f)), settings, nowMs = 3900L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.54f, 0.45f)), settings, nowMs = 3980L)
      analyzer.handleMediaPipeOutputForTest(mpFrame(NormalizedPoint(0.26f, 0.45f)), settings, nowMs = 4060L)
      assertEquals(listOf(GestureType.SWIPE_RIGHT, GestureType.SWIPE_LEFT), detected)

      // 4. Peace V dwell -> PEACE_V
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.50f, 0.45f), fingerCount = 2, staticPose = GestureType.PEACE_V, staticPoseLabel = "Dos dedos (V)"),
        settings,
        nowMs = 5000L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.502f, 0.451f), fingerCount = 2, staticPose = GestureType.PEACE_V, staticPoseLabel = "Dos dedos (V)"),
        settings,
        nowMs = 5380L,
      )
      assertEquals(
        listOf(GestureType.SWIPE_RIGHT, GestureType.SWIPE_LEFT, GestureType.PEACE_V),
        detected,
      )

      // 5. Three fingers dwell -> THREE_FINGERS
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.50f, 0.45f), fingerCount = 3, staticPose = GestureType.THREE_FINGERS, staticPoseLabel = "Tres dedos"),
        settings,
        nowMs = 5800L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.502f, 0.451f), fingerCount = 3, staticPose = GestureType.THREE_FINGERS, staticPoseLabel = "Tres dedos"),
        settings,
        nowMs = 6180L,
      )

      // 6. Fist dwell -> FIST_GRAB
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.50f, 0.45f), fingerCount = 0, staticPose = GestureType.FIST_GRAB, staticPoseLabel = "Puño cerrado"),
        settings,
        nowMs = 6600L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(NormalizedPoint(0.502f, 0.451f), fingerCount = 0, staticPose = GestureType.FIST_GRAB, staticPoseLabel = "Puño cerrado"),
        settings,
        nowMs = 6980L,
      )
      assertEquals(
        listOf(
          GestureType.SWIPE_RIGHT,
          GestureType.SWIPE_LEFT,
          GestureType.PEACE_V,
          GestureType.THREE_FINGERS,
          GestureType.FIST_GRAB,
        ),
        detected,
      )
    } finally {
      analyzer.close()
    }
  }

  @Test
  fun `preferences repository locks mappings to the 5 minimalist gestures and mediapipe defaults`() =
    runBlocking {
      val context = ApplicationProvider.getApplicationContext<Context>()
      val repo = GesturePreferencesRepository(context)
      repo.resetDefaults()

      val cal = repo.calibrationFlow.first()
      assertTrue(cal.enableMediaPipeEngine)
      assertFalse(cal.enablePoseEngine)
      assertFalse(cal.enableFaceEngine)
      assertFalse(cal.enableOpticalEngine)
      assertFalse(cal.enableYuvSegmentation)
      assertFalse(cal.enableTemporalClassifier)
      assertFalse(cal.enableBimanualGestures)

      val mappings = repo.mappingsFlow.first()
      assertEquals(5, mappings.size)
      val byGesture = mappings.associateBy { it.gesture }
      assertEquals(DeviceAction.TOUCH_SWIPE_LEFT, byGesture[GestureType.SWIPE_RIGHT]?.action)
      assertEquals(DeviceAction.GLOBAL_BACK, byGesture[GestureType.SWIPE_LEFT]?.action)
      assertEquals(DeviceAction.GLOBAL_HOME, byGesture[GestureType.PEACE_V]?.action)
      assertEquals(DeviceAction.GLOBAL_RECENTS, byGesture[GestureType.THREE_FINGERS]?.action)
      assertEquals(DeviceAction.MEDIA_PLAY_PAUSE, byGesture[GestureType.FIST_GRAB]?.action)
    }

  @Test
  fun `main viewmodel treats accessibility as disabled when settings flag is true but service is disconnected`() {
    val app = ApplicationProvider.getApplicationContext<Context>().applicationContext as android.app.Application
    val context = ApplicationProvider.getApplicationContext<Context>()
    com.example.vision.HandModelManager.modelUrlsOverride = emptyList()
    val component =
      android.content.ComponentName(
          context,
          com.example.service.GestureControlAccessibilityService::class.java,
        )
        .flattenToString()
    android.provider.Settings.Secure.putString(
      context.contentResolver,
      android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
      component,
    )
    val vmStore = androidx.lifecycle.ViewModelStore()
    val viewModel =
      androidx.lifecycle.ViewModelProvider(
        vmStore,
        androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.getInstance(app),
      )[com.example.ui.MainViewModel::class.java]
    try {
      viewModel.refreshAccessibilityStatus()
      org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
      assertTrue(viewModel.uiState.value.isAccessibilitySettingEnabled)
      assertFalse(viewModel.uiState.value.isAccessibilityConnected)
      assertFalse(
        "Accessibility must NOT show ready while service instance is disconnected",
        viewModel.uiState.value.isAccessibilityEnabled,
      )
    } finally {
      android.provider.Settings.Secure.putString(
        context.contentResolver,
        android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        "",
      )
      vmStore.clear()
      DetectorCoordinator.shutdown(context)
      com.example.vision.HandModelManager.modelUrlsOverride = null
      com.example.vision.HandModelManager.deleteLocalModel(context)
    }
  }

  @Test
  fun `hybrid wand mode suppresses FIST_GRAB and swipes while aiming and clicking with curled index`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val detected = mutableListOf<GestureType>()
    val wandClicks = mutableListOf<NormalizedPoint>()
    val settings =
      CalibrationSettings.minimalistDefaults().copy(
        wandPointerMode = WandPointerMode.AUTO_WAND,
        cooldownMs = 150,
        holdDurationMs = 340,
      )
    val analyzer =
      createAnalyzer(
        context = context,
        settingsProvider = { settings },
        onGestureDetected = { detected.add(it.gesture) },
        onWandClick = { wandClicks.add(it) },
      )

    try {
      // Hold only index steady past 360ms to arm wand mode
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(
          palm = NormalizedPoint(0.50f, 0.55f),
          fingerCount = 1,
          indexTip = NormalizedPoint(0.50f, 0.42f),
          isOnlyIndexExtended = true,
          isOpenPalmNeutral = false,
        ),
        settings,
        nowMs = 1000L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(
          palm = NormalizedPoint(0.50f, 0.55f),
          fingerCount = 1,
          indexTip = NormalizedPoint(0.50f, 0.42f),
          isOnlyIndexExtended = true,
          isOpenPalmNeutral = false,
        ),
        settings,
        nowMs = 1400L,
      )
      assertTrue(analyzer.telemetrySnapshotForTest().isWandActive)

      // Lift middle finger stuck next to index (resembles PEACE_V) followed by drop back to 1 finger -> ONLY Wand click, ZERO PEACE_V!
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(
          palm = NormalizedPoint(0.55f, 0.55f),
          fingerCount = 2,
          staticPose = GestureType.PEACE_V,
          staticPoseLabel = "Dos dedos (V)",
          indexTip = NormalizedPoint(0.55f, 0.43f),
          isOnlyIndexExtended = false,
          isTwoFingerWand = true,
          twoFingerSpreadCos = 0.985f,
          twoFingerSpreadRatio = 1.18f,
          isOpenPalmNeutral = false,
        ),
        settings,
        nowMs = 1480L,
      )
      analyzer.handleMediaPipeOutputForTest(
        mpFrame(
          palm = NormalizedPoint(0.55f, 0.55f),
          fingerCount = 1,
          staticPose = null,
          staticPoseLabel = "Índice (varita)",
          indexTip = NormalizedPoint(0.55f, 0.42f),
          indexStraightnessCos = 0.94f,
          indexReachRatio = 1.28f,
          isOnlyIndexExtended = true,
          isOpenPalmNeutral = false,
        ),
        settings,
        nowMs = 1540L,
      )
      assertEquals(1, wandClicks.size)
      assertTrue("Two-finger wand click must NEVER emit PEACE_V or FIST_GRAB: $detected", detected.isEmpty())

      // Stop showing wand finger (closed fist held >= 1000ms) -> auto-exits AUTO_WAND & re-enables Plan A FIST_GRAB
      val fistFrame =
        mpFrame(
          palm = NormalizedPoint(0.55f, 0.55f),
          fingerCount = 0,
          staticPose = GestureType.FIST_GRAB,
          staticPoseLabel = "Puño cerrado",
          isOnlyIndexExtended = false,
          isTwoFingerWand = false,
          isOpenPalmNeutral = false,
        )
      analyzer.handleMediaPipeOutputForTest(fistFrame, settings, nowMs = 1800L)
      analyzer.handleMediaPipeOutputForTest(fistFrame, settings, nowMs = 2850L)
      assertFalse("1s without wand posture must automatically exit AUTO_WAND", analyzer.telemetrySnapshotForTest().isWandActive)
    } finally {
      analyzer.close()
    }
  }

  @Test
  fun `wand pointer fsm holds pending state cleanly and recovers from brief lost-pose glitches`() {
    val fsm = com.example.vision.WandPointerFsm()
    fun input(
      tipX: Float = 0.50f,
      onlyIndex: Boolean = true,
      twoFinger: Boolean = false,
      spreadCos: Float = 1f,
      spreadRatio: Float = 1f,
    ) =
      com.example.vision.WandPointerInput(
        indexTipX = tipX,
        indexTipY = 0.48f,
        indexMcpX = 0.50f,
        indexMcpY = 0.58f,
        middleMcpX = 0.54f,
        middleMcpY = 0.58f,
        indexStraightnessCos = 0.96f,
        indexReachRatio = 1.2f,
        isOnlyIndexExtended = onlyIndex,
        isTwoFingerWand = twoFinger,
        twoFingerSpreadCos = spreadCos,
        twoFingerSpreadRatio = spreadRatio,
        isOpenPalmNeutral = false,
        palmVelocity = 0.1f,
      )

    fsm.update(input(), WandPointerMode.ALWAYS_ON, 850L)
    fsm.update(input(), WandPointerMode.ALWAYS_ON, 1000L)
    assertEquals(com.example.vision.WandPointerFsm.State.AIMING_ARMED, fsm.currentState())

    val locked =
      fsm.update(
        input(tipX = 0.62f, onlyIndex = false, twoFinger = true, spreadCos = 0.99f, spreadRatio = 1.15f),
        WandPointerMode.ALWAYS_ON,
        1050L,
      )
    assertTrue(locked.isClickLocked)
    assertEquals(com.example.vision.WandPointerFsm.State.TWO_FINGER_PENDING, fsm.currentState())

    // Losing pose for > 90ms aborts pending cleanly back to AIMING_ARMED without stray click
    fsm.update(input(onlyIndex = false, twoFinger = false), WandPointerMode.ALWAYS_ON, 1080L)
    val aborted = fsm.update(input(onlyIndex = false, twoFinger = false), WandPointerMode.ALWAYS_ON, 1180L)
    assertFalse(aborted.isClickLocked)
    assertNull(aborted.clickTriggeredAt)
    assertEquals(com.example.vision.WandPointerFsm.State.AIMING_ARMED, fsm.currentState())
  }

  @Test
  fun `hybrid analyzer updateWandMode OFF synchronously resets active wand cursor telemetry`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val settings = CalibrationSettings.minimalistDefaults().copy(wandPointerMode = WandPointerMode.ALWAYS_ON)
    val analyzer = createAnalyzer(context = context, settingsProvider = { settings })

    try {
      val primeFrame =
        mpFrame(
          palm = NormalizedPoint(0.50f, 0.55f),
          fingerCount = 1,
          indexTip = NormalizedPoint(0.50f, 0.42f),
          isOnlyIndexExtended = true,
          isOpenPalmNeutral = false,
        )
      analyzer.handleMediaPipeOutputForTest(primeFrame, settings, nowMs = 850L)
      analyzer.handleMediaPipeOutputForTest(primeFrame, settings, nowMs = 1000L)
      assertTrue(analyzer.telemetrySnapshotForTest().isWandActive)
      assertTrue(analyzer.telemetrySnapshotForTest().pointerPosition != null)

      analyzer.updateWandMode(WandPointerMode.OFF)
      val afterOff = analyzer.telemetrySnapshotForTest()
      assertEquals(WandPointerMode.OFF, afterOff.wandMode)
      assertFalse(afterOff.isWandActive)
      assertNull(afterOff.pointerPosition)
    } finally {
      analyzer.close()
    }
  }
}
