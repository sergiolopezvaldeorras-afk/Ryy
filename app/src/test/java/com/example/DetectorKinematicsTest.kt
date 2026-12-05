package com.example

import com.example.model.GestureType
import com.example.model.NormalizedPoint
import com.example.model.NormalizedRect
import com.example.model.WandPointerMode
import com.example.vision.GestureKinematicsFsm
import com.example.vision.HandSkeletonSmoother
import com.example.vision.KalmanFilter2D
import com.example.vision.KalmanRoiTracker
import com.example.vision.Landmark3D
import com.example.vision.MediaPipeHandEngine
import com.example.vision.OneEuroFilter
import com.example.vision.WandPointerFsm
import com.example.vision.WandPointerInput
import com.example.vision.WandPointerState
import com.example.vision.YuvHandSegmenter
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.math.abs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DetectorKinematicsTest {

  @Test
  fun `one euro filter smooths stationary jitter while tracking rapid motion`() {
    val filter = OneEuroFilter()
    val noisy = listOf(0.50f, 0.53f, 0.47f, 0.52f, 0.48f, 0.51f)
    var last = 0f
    noisy.forEachIndexed { idx, v -> last = filter.filter(v, idx * 40L) }
    assertTrue("Expected smoothed steady value near 0.50, got $last", abs(last - 0.50f) < 0.025f)

    val fast1 = filter.filter(0.72f, 280L)
    val fast2 = filter.filter(0.85f, 320L)
    assertTrue("Expected fast tracking above 0.72, got $fast2", fast2 > fast1 && fast2 > 0.75f)
  }

  @Test
  fun `one euro filter stays finite and monotonic when timestamps arrive out of order`() {
    val filter = OneEuroFilter()
    val first = filter.filter(0.50f, 1000L)
    val outOfOrder = filter.filter(0.60f, 950L)
    val next = filter.filter(0.62f, 1040L)
    assertFalse(outOfOrder.isNaN())
    assertFalse(next.isNaN())
    assertTrue(outOfOrder > first && next >= outOfOrder)
  }

  @Test
  fun `kinematics fsm triggers swipe right and swipe left and blocks immediate return rebound`() {
    val fsm = GestureKinematicsFsm()
    fsm.update(0.25f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 0L, allowVerticalSwipes = false)
    fsm.update(0.40f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 80L, allowVerticalSwipes = false)
    val trigger =
      fsm.update(0.58f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 160L, allowVerticalSwipes = false)

    assertEquals(GestureType.SWIPE_RIGHT, trigger.detectedGesture)
    assertEquals(GestureKinematicsFsm.State.REFRACTORY_RETURN, trigger.state)

    fsm.update(0.55f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 240L, allowVerticalSwipes = false)
    fsm.update(0.42f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 320L, allowVerticalSwipes = false)
    val rebound =
      fsm.update(0.26f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 400L, allowVerticalSwipes = false)

    assertNull("Return stroke should be suppressed during refractory", rebound.detectedGesture)

    // After refractory completes, moving left triggers SWIPE_LEFT on frame 3
    fsm.update(0.75f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 1000L, allowVerticalSwipes = false)
    fsm.update(0.62f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 1080L, allowVerticalSwipes = false)
    val leftTrigger =
      fsm.update(0.36f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.62f, holdDurationMs = 600, nowMs = 1160L, allowVerticalSwipes = false)
    assertEquals(GestureType.SWIPE_LEFT, leftTrigger.detectedGesture)
  }

  @Test
  fun `kinematics fsm suppresses vertical swipes when allowVerticalSwipes is false while preserving horizontal swipes and palm hold`() {
    val fsm = GestureKinematicsFsm()
    // Fast upward hand lift (would be SWIPE_UP if vertical swipes were enabled)
    fsm.update(0.50f, 0.80f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.65f, holdDurationMs = 500, nowMs = 0L, allowVerticalSwipes = false)
    fsm.update(0.50f, 0.58f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.65f, holdDurationMs = 500, nowMs = 70L, allowVerticalSwipes = false)
    val verticalOut =
      fsm.update(0.50f, 0.32f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.65f, holdDurationMs = 500, nowMs = 140L, allowVerticalSwipes = false)
    assertNull("Upward hand lift must NOT trigger SWIPE_UP when allowVerticalSwipes=false", verticalOut.detectedGesture)

    // Hold steady after lift triggers PALM_HOLD cleanly
    fsm.update(0.50f, 0.32f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.65f, holdDurationMs = 500, nowMs = 450L, allowVerticalSwipes = false)
    val holdOut =
      fsm.update(0.505f, 0.322f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.65f, holdDurationMs = 500, nowMs = 700L, allowVerticalSwipes = false)
    assertEquals(GestureType.PALM_HOLD, holdOut.detectedGesture)
  }

  @Test
  fun `kinematics fsm triggers palm hold after configured hold duration and clearHoldOnly resets anchor`() {
    val fsm = GestureKinematicsFsm()
    val first =
      fsm.update(0.50f, 0.42f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 1000L, allowVerticalSwipes = false)
    assertNull(first.detectedGesture)

    val mid =
      fsm.update(0.51f, 0.42f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 1300L, allowVerticalSwipes = false)
    assertNull(mid.detectedGesture)
    assertTrue(mid.holdProgress in 0.4f..0.8f)

    // Calling clearHoldOnly() drops progress without losing tracking state
    fsm.clearHoldOnly()
    val resetCheck =
      fsm.update(0.51f, 0.42f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 1350L, allowVerticalSwipes = false)
    assertEquals(0f, resetCheck.holdProgress, 0.001f)

    val fired =
      fsm.update(0.505f, 0.425f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 1900L, allowVerticalSwipes = false)
    assertEquals(GestureType.PALM_HOLD, fired.detectedGesture)
  }

  @Test
  fun `kinematics fsm suppresses swipes when allowSwipes is false while keeping palm hold active`() {
    val fsm = GestureKinematicsFsm()
    fsm.update(0.25f, 0.50f, shoulderY = 0.70f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 0L, allowSwipes = false)
    fsm.update(0.45f, 0.50f, shoulderY = 0.70f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 70L, allowSwipes = false)
    val suppressedSwipe =
      fsm.update(0.68f, 0.50f, shoulderY = 0.70f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 140L, allowSwipes = false)
    assertNull("Swipes must be suppressed when allowSwipes is false", suppressedSwipe.detectedGesture)

    val holdStart =
      fsm.update(0.68f, 0.50f, shoulderY = 0.70f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 300L, allowSwipes = false)
    assertNull(holdStart.detectedGesture)
    val holdFire =
      fsm.update(0.682f, 0.502f, shoulderY = 0.70f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 500, nowMs = 850L, allowSwipes = false)
    assertEquals(GestureType.PALM_HOLD, holdFire.detectedGesture)
  }

  @Test
  fun `kinematics fsm requires at least 3 monotonic samples over 120ms and rejects 2-frame jumps or zigzags`() {
    val fsm2 = GestureKinematicsFsm()
    fsm2.update(0.20f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 0L)
    val twoFrameJump =
      fsm2.update(0.60f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 150L)
    assertNull("2-frame jump must not trigger swipe", twoFrameJump.detectedGesture)

    val fsmFast = GestureKinematicsFsm()
    fsmFast.update(0.20f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 0L)
    fsmFast.update(0.40f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 45L)
    val sub120Burst =
      fsmFast.update(0.62f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 95L)
    assertNull("Sub-120ms burst must not trigger swipe", sub120Burst.detectedGesture)

    val fsmZigzag = GestureKinematicsFsm()
    fsmZigzag.update(0.25f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 0L)
    fsmZigzag.update(0.65f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 80L)
    val zigzagOut =
      fsmZigzag.update(0.50f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 160L)
    assertNull("Non-monotonic back-and-forth path must be rejected", zigzagOut.detectedGesture)

    val validFsm = GestureKinematicsFsm()
    validFsm.update(0.20f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 0L)
    validFsm.update(0.40f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 80L)
    val validSwipe =
      validFsm.update(0.60f, 0.50f, shoulderY = 0.86f, bodyScale = 0.35f, sensitivity = 0.6f, holdDurationMs = 340, nowMs = 160L)
    assertEquals(GestureType.SWIPE_RIGHT, validSwipe.detectedGesture)
  }

  @Test
  fun `yuv hand segmenter isolates foreground while ignoring uniform ambient flicker`() {
    val cols = 32
    val rows = 24
    val n = cols * rows
    val seg = YuvHandSegmenter(cols, rows)

    val bgY = FloatArray(n) { i -> if ((i / cols + i % cols) % 2 == 0) 0.42f else 0.54f }
    val bgU = FloatArray(n) { 0.56f }
    val bgV = FloatArray(n) { 0.44f }
    seg.analyzeGrids(bgY, bgU, bgV, sensitivity = 0.6f, enableSkinMask = true, hardwareProximityNear = false, nowMs = 0L)

    val flickerY = FloatArray(n) { i -> (bgY[i] + 0.12f).coerceAtMost(1f) }
    val flickerRes =
      seg.analyzeGrids(flickerY, bgU, bgV, sensitivity = 0.6f, enableSkinMask = true, hardwareProximityNear = false, nowMs = 60L)
    assertNull("Ambient light flicker must not fabricate hand centroid", flickerRes.foregroundCentroid)

    val handY = bgY.copyOf()
    val handU = bgU.copyOf()
    val handV = bgV.copyOf()
    for (gy in 8..15) {
      for (gx in 18..24) {
        val idx = gy * cols + gx
        handY[idx] = 0.64f
        handU[idx] = 0.41f
        handV[idx] = 0.61f
      }
    }
    val handRes =
      seg.analyzeGrids(handY, handU, handV, sensitivity = 0.65f, enableSkinMask = true, hardwareProximityNear = false, nowMs = 120L)
    assertNotNull(handRes.foregroundCentroid)
    assertTrue((handRes.foregroundCentroid?.x ?: 0f) > 0.55f)
    assertNotNull(handRes.foregroundBounds)
  }

  @Test
  fun `yuv segmenter adapts out of dark room cover and supports concurrent calls`() {
    val cols = 32
    val rows = 24
    val n = cols * rows
    val seg = YuvHandSegmenter(cols, rows)

    val litY = FloatArray(n) { i -> if ((i / cols + i % cols) % 2 == 0) 0.50f else 0.70f }
    val neutral = FloatArray(n) { 0.50f }
    seg.analyzeGrids(litY, neutral, neutral, sensitivity = 0.6f, enableSkinMask = false, hardwareProximityNear = false, nowMs = 0L)

    val darkY = FloatArray(n) { 0.08f }
    val coveredRes =
      seg.analyzeGrids(darkY, neutral, neutral, sensitivity = 0.6f, enableSkinMask = false, hardwareProximityNear = false, nowMs = 200L)
    assertTrue(coveredRes.isCovered)

    var lastRes = coveredRes
    for (step in 1..40) {
      lastRes =
        seg.analyzeGrids(darkY, neutral, neutral, sensitivity = 0.6f, enableSkinMask = false, hardwareProximityNear = false, nowMs = 200L + step * 150L)
    }
    assertFalse(lastRes.isCovered)

    val errors = CopyOnWriteArrayList<Throwable>()
    val yGrid = FloatArray(n) { i -> 0.45f + (i % 5) * 0.03f }
    val workers =
      (0 until 4).map { tid ->
        Thread {
          try {
            for (step in 1..60) {
              when ((step + tid) % 15) {
                0 -> seg.reset()
                5, 10 -> seg.clearMotionTrail()
                else -> {
                  val res = seg.analyzeGrids(yGrid, neutral, neutral, sensitivity = 0.62f, enableSkinMask = false, hardwareProximityNear = false, nowMs = step * 33L)
                  assertFalse(res.meanLuma.isNaN())
                }
              }
            }
          } catch (t: Throwable) {
            errors.add(t)
          }
        }.apply { start() }
      }
    workers.forEach { it.join() }
    assertTrue("Expected no concurrency errors, found: $errors", errors.isEmpty())
  }

  @Test
  fun `kalman filter 2d predicts trajectory and roi tracker un-crops and clears cleanly`() {
    val kf = KalmanFilter2D()
    kf.update(0.20f, 0.50f)
    kf.predict(0.05f)
    kf.update(0.28f, 0.50f)
    kf.predict(0.05f)
    kf.update(0.36f, 0.50f)

    val predicted = kf.predict(0.05f)
    assertTrue("Predicted X should lead forward past 0.36, got ${predicted.x}", predicted.x > 0.38f)

    val tracker = KalmanRoiTracker()
    tracker.observeHandBounds(NormalizedRect(0.25f, 0.30f, 0.45f, 0.55f), nowMs = 100L, isHighConfidence = true)
    val firstPeek = tracker.predictNextRoi(nowMs = 160L)
    val secondPeek = tracker.predictNextRoi(nowMs = 160L)
    assertNotNull(firstPeek)
    assertEquals(firstPeek!!.left, secondPeek!!.left, 0.0001f)
    assertEquals(firstPeek.right, secondPeek.right, 0.0001f)

    val uncropped = tracker.mapRoiPointToFrame(0.5f, 0.5f, firstPeek)
    assertTrue(abs(uncropped.x - firstPeek.centerX) < 0.02f)
    assertTrue(abs(uncropped.y - firstPeek.centerY) < 0.02f)

    val mappedRect =
      tracker.mapRoiRectToFrame(
        NormalizedRect(0.25f, 0.50f, 0.75f, 1.0f),
        NormalizedRect(0.20f, 0.30f, 0.60f, 0.70f),
      )
    assertEquals(0.30f, mappedRect.left, 0.001f)
    assertEquals(0.50f, mappedRect.top, 0.001f)
    assertEquals(0.50f, mappedRect.right, 0.001f)
    assertEquals(0.70f, mappedRect.bottom, 0.001f)

    repeat(7) { tracker.onHandMissed() }
    assertNull("Kalman ROI must clear after exceeding MAX_MISSED_FRAMES", tracker.predictNextRoi(300L))
  }

  @Test
  fun `mediapipe 21 landmark classifier cleanly separates neutral open palm, fist grab, peace v, and three fingers`() {
    fun openPalmLandmarks(): MutableList<Landmark3D> =
      MutableList(21) { i ->
        when (i) {
          0 -> Landmark3D(0.50f, 0.80f, 0f)
          1 -> Landmark3D(0.45f, 0.74f, 0f)
          2 -> Landmark3D(0.40f, 0.68f, 0f)
          3 -> Landmark3D(0.34f, 0.62f, 0f)
          4 -> Landmark3D(0.28f, 0.56f, 0f)   // Thumb extended
          5 -> Landmark3D(0.44f, 0.60f, 0f)
          6 -> Landmark3D(0.44f, 0.50f, 0f)
          7 -> Landmark3D(0.44f, 0.42f, 0f)
          8 -> Landmark3D(0.44f, 0.34f, 0f)   // Index extended
          9 -> Landmark3D(0.50f, 0.59f, 0f)
          10 -> Landmark3D(0.50f, 0.48f, 0f)
          11 -> Landmark3D(0.50f, 0.39f, 0f)
          12 -> Landmark3D(0.50f, 0.31f, 0f)  // Middle extended
          13 -> Landmark3D(0.56f, 0.60f, 0f)
          14 -> Landmark3D(0.56f, 0.50f, 0f)
          15 -> Landmark3D(0.56f, 0.42f, 0f)
          16 -> Landmark3D(0.56f, 0.34f, 0f)  // Ring extended
          17 -> Landmark3D(0.61f, 0.62f, 0f)
          18 -> Landmark3D(0.61f, 0.53f, 0f)
          19 -> Landmark3D(0.61f, 0.46f, 0f)
          20 -> Landmark3D(0.61f, 0.39f, 0f)  // Pinky extended
          else -> Landmark3D(0.5f, 0.5f, 0f)
        }
      }

    // Open palm -> neutral standby (staticPose = null, never fires actions)
    val openPalm = MediaPipeHandEngine.classify21Landmarks(openPalmLandmarks())
    assertNull(openPalm.staticPose)
    assertEquals("Palma neutra (lista)", openPalm.staticPoseLabel)
    assertTrue(openPalm.fingerCount >= 4)
    assertFalse(openPalm.isPinched)

    // Folded fist -> FIST_GRAB
    val fistPts =
      MutableList(21) { i ->
        when (i) {
          0 -> Landmark3D(0.50f, 0.80f, 0f)
          1 -> Landmark3D(0.45f, 0.74f, 0f)
          2 -> Landmark3D(0.41f, 0.68f, 0f)
          3 -> Landmark3D(0.49f, 0.64f, 0f)
          4 -> Landmark3D(0.54f, 0.63f, 0f)
          5 -> Landmark3D(0.44f, 0.60f, 0f)
          6 -> Landmark3D(0.44f, 0.55f, 0f)
          8 -> Landmark3D(0.44f, 0.67f, 0f)
          9 -> Landmark3D(0.50f, 0.59f, 0f)
          10 -> Landmark3D(0.50f, 0.54f, 0f)
          12 -> Landmark3D(0.50f, 0.66f, 0f)
          13 -> Landmark3D(0.56f, 0.60f, 0f)
          14 -> Landmark3D(0.56f, 0.55f, 0f)
          16 -> Landmark3D(0.56f, 0.67f, 0f)
          17 -> Landmark3D(0.61f, 0.62f, 0f)
          18 -> Landmark3D(0.61f, 0.58f, 0f)
          20 -> Landmark3D(0.61f, 0.68f, 0f)
          else -> Landmark3D(0.5f, 0.62f, 0f)
        }
      }
    val fist = MediaPipeHandEngine.classify21Landmarks(fistPts)
    assertEquals(GestureType.FIST_GRAB, fist.staticPose)
    assertEquals("Puño cerrado", fist.staticPoseLabel)
    assertEquals(0, fist.fingerCount)

    // Peace V (index + middle extended; thumb/ring/pinky curled) -> PEACE_V
    val peaceVPts =
      fistPts.toMutableList().apply {
        this[6] = Landmark3D(0.44f, 0.50f, 0f)
        this[7] = Landmark3D(0.44f, 0.42f, 0f)
        this[8] = Landmark3D(0.44f, 0.34f, 0f)
        this[10] = Landmark3D(0.50f, 0.48f, 0f)
        this[11] = Landmark3D(0.50f, 0.39f, 0f)
        this[12] = Landmark3D(0.50f, 0.31f, 0f)
      }
    val peaceV = MediaPipeHandEngine.classify21Landmarks(peaceVPts)
    assertEquals(GestureType.PEACE_V, peaceV.staticPose)
    assertEquals("Dos dedos (V)", peaceV.staticPoseLabel)

    // Three fingers (index + middle + ring extended; pinky curled) -> THREE_FINGERS
    val threeFingersPts =
      peaceVPts.toMutableList().apply {
        this[14] = Landmark3D(0.56f, 0.50f, 0f)
        this[15] = Landmark3D(0.56f, 0.42f, 0f)
        this[16] = Landmark3D(0.56f, 0.34f, 0f)
      }
    val threeFingers = MediaPipeHandEngine.classify21Landmarks(threeFingersPts)
    assertEquals(GestureType.THREE_FINGERS, threeFingers.staticPose)
    assertEquals("Tres dedos", threeFingers.staticPoseLabel)
  }

  @Test
  fun `metric 3d world pinch and handedness mirror mapping work accurately`() {
    val normPts = List(21) { Landmark3D(0.5f, 0.5f, 0f) }
    val worldPts =
      MutableList(21) { i ->
        when (i) {
          0 -> Landmark3D(0f, 0.08f, 0f)
          4 -> Landmark3D(0.01f, 0.0f, 0f)
          8 -> Landmark3D(0.022f, 0.008f, 0.01f)
          9 -> Landmark3D(0f, 0f, 0f)
          12 -> Landmark3D(0f, -0.06f, 0f)
          else -> Landmark3D(0f, 0.02f, 0f)
        }
      }
    val pinchedAnalysis =
      MediaPipeHandEngine.classify21Landmarks(
        landmarks3d = normPts,
        worldLandmarks3d = worldPts,
        primaryHandSide = MediaPipeHandEngine.mapHandednessLabel("Right", mirrorHorizontal = true),
      )
    assertTrue("Expected metric 3D pinch", pinchedAnalysis.isPinched)
    assertNotNull(pinchedAnalysis.pinchDistanceCm)
    assertTrue((pinchedAnalysis.pinchDistanceCm ?: 99f) < 3.2f)
    assertEquals("Der.", pinchedAnalysis.primaryHandSide)
    assertEquals("Izq.", MediaPipeHandEngine.mapHandednessLabel("Right", mirrorHorizontal = false))

    val cosStraight =
      MediaPipeHandEngine.phalanxStraightnessCos3D(
        Landmark3D(0f, 0f, 0f),
        Landmark3D(0f, -0.04f, -0.02f),
        Landmark3D(0f, -0.08f, -0.04f),
      )
    assertTrue("Straight 3D phalanx cos must be near +1.0, got $cosStraight", cosStraight > 0.99f)
  }

  @Test
  fun `21-joint skeleton smoother dampens stationary tremor across all joints`() {
    val smoother = HandSkeletonSmoother()
    val base = List(21) { i -> NormalizedPoint(0.3f + i * 0.02f, 0.5f) }
    smoother.smooth(base, nowMs = 0L)
    val jittery = List(21) { i -> NormalizedPoint(0.3f + i * 0.02f + 0.04f, 0.54f) }
    val out = smoother.smooth(jittery, nowMs = 33L)
    assertEquals(21, out.size)
    assertTrue("Expected smoothed X < raw spike ${jittery[8].x}, got ${out[8].x}", out[8].x < jittery[8].x - 0.01f)
  }

  @Test
  fun `mediapipe classifier detects only index wand pose and two fingers together vs V spread`() {
    val indexOnlyPts =
      MutableList(21) { i ->
        when (i) {
          0 -> Landmark3D(0.50f, 0.80f, 0f)
          1 -> Landmark3D(0.45f, 0.74f, 0f)
          2 -> Landmark3D(0.42f, 0.68f, 0f)
          3 -> Landmark3D(0.40f, 0.64f, 0f)
          4 -> Landmark3D(0.38f, 0.61f, 0f) // Relaxed natural thumb outward
          5 -> Landmark3D(0.44f, 0.60f, 0f)
          6 -> Landmark3D(0.44f, 0.50f, 0f)
          7 -> Landmark3D(0.44f, 0.41f, 0f)
          8 -> Landmark3D(0.44f, 0.32f, 0f) // Index straight up
          9 -> Landmark3D(0.50f, 0.59f, 0f)
          10 -> Landmark3D(0.50f, 0.56f, 0f)
          12 -> Landmark3D(0.50f, 0.66f, 0f)
          13 -> Landmark3D(0.56f, 0.60f, 0f)
          14 -> Landmark3D(0.56f, 0.57f, 0f)
          16 -> Landmark3D(0.56f, 0.67f, 0f)
          17 -> Landmark3D(0.61f, 0.62f, 0f)
          18 -> Landmark3D(0.61f, 0.59f, 0f)
          20 -> Landmark3D(0.61f, 0.68f, 0f)
          else -> Landmark3D(0.50f, 0.62f, 0f)
        }
      }
    val extended = MediaPipeHandEngine.classify21Landmarks(indexOnlyPts)
    assertTrue("Only-index pose must set isOnlyIndexExtended=true", extended.isOnlyIndexExtended)
    assertNull("Only-index pose must not falsely fire staticPose", extended.staticPose)
    assertTrue("Straight index cosine must stay near 1.0", extended.indexStraightnessCos > 0.90f)

    // Middle raised right next to index (pegado al índice)
    val togetherPts =
      indexOnlyPts.toMutableList().apply {
        this[9] = Landmark3D(0.495f, 0.59f, 0f)
        this[10] = Landmark3D(0.488f, 0.50f, 0f)
        this[11] = Landmark3D(0.482f, 0.41f, 0f)
        this[12] = Landmark3D(0.478f, 0.32f, 0f)
      }
    val togetherRes = MediaPipeHandEngine.classify21Landmarks(togetherPts)
    assertFalse(togetherRes.isOnlyIndexExtended)
    assertTrue(togetherRes.isTwoFingerWand)
    assertTrue("Expected parallel two-finger cos > 0.96, got ${togetherRes.twoFingerSpreadCos}", togetherRes.twoFingerSpreadCos > 0.96f)
    assertTrue("Expected parallel ratio < 1.5, got ${togetherRes.twoFingerSpreadRatio}", togetherRes.twoFingerSpreadRatio < 1.5f)

    // Index & middle opened in V shape ("forma de V")
    val vSpreadPts =
      indexOnlyPts.toMutableList().apply {
        this[6] = Landmark3D(0.41f, 0.50f, 0f)
        this[7] = Landmark3D(0.38f, 0.41f, 0f)
        this[8] = Landmark3D(0.35f, 0.32f, 0f)
        this[10] = Landmark3D(0.53f, 0.50f, 0f)
        this[11] = Landmark3D(0.56f, 0.41f, 0f)
        this[12] = Landmark3D(0.59f, 0.32f, 0f)
      }
    val vSpreadRes = MediaPipeHandEngine.classify21Landmarks(vSpreadPts)
    assertTrue(vSpreadRes.isTwoFingerWand)
    assertTrue("Expected V cos < 0.92, got ${vSpreadRes.twoFingerSpreadCos}", vSpreadRes.twoFingerSpreadCos < 0.92f)
    assertTrue("Expected V ratio > 2.2, got ${vSpreadRes.twoFingerSpreadRatio}", vSpreadRes.twoFingerSpreadRatio > 2.2f)
  }

  @Test
  fun `wand pointer fsm clicks on adjacent middle finger, drags in V shape, and auto-exits after 1s inactivity`() {
    val fsm = WandPointerFsm()
    val armInput =
      WandPointerInput(
        indexTipX = 0.50f,
        indexTipY = 0.48f,
        indexMcpX = 0.50f,
        indexMcpY = 0.62f,
        middleMcpX = 0.54f,
        middleMcpY = 0.62f,
        indexStraightnessCos = 0.96f,
        indexReachRatio = 1.35f,
        isOnlyIndexExtended = true,
        isOpenPalmNeutral = false,
        palmVelocity = 0.05f,
      )
    val startOut = fsm.update(armInput, WandPointerMode.AUTO_WAND, nowMs = 100L)
    assertFalse(startOut.isActive)
    assertEquals(WandPointerState.INACTIVE, startOut.state)

    val armed = fsm.update(armInput, WandPointerMode.AUTO_WAND, nowMs = 100L + WandPointerFsm.ENTRY_HOLD_MS + 10L)
    assertTrue("Holding only-index steady must arm wand", armed.isActive)
    assertEquals(WandPointerState.AIMING_ARMED, armed.state)
    val lockedPos = armed.cursorPosition!!

    // Raise middle finger stuck next to index -> locks cursor into TWO_FINGER_PENDING
    val togetherUp =
      fsm.update(
        armInput.copy(
          indexTipX = 0.58f,
          indexTipY = 0.55f,
          isOnlyIndexExtended = false,
          isTwoFingerWand = true,
          twoFingerSpreadCos = 0.99f,
          twoFingerSpreadRatio = 1.15f,
        ),
        WandPointerMode.AUTO_WAND,
        nowMs = 440L,
      )
    assertEquals(WandPointerState.TWO_FINGER_PENDING, togetherUp.state)
    assertTrue(togetherUp.isClickLocked)
    assertNull(togetherUp.clickTriggeredAt)
    assertEquals(lockedPos.x, togetherUp.cursorPosition!!.x, 0.0001f)
    assertEquals(lockedPos.y, togetherUp.cursorPosition!!.y, 0.0001f)

    // Quick drop back to 1 finger fires click cleanly at locked coordinate
    val quickClickOut = fsm.update(armInput, WandPointerMode.AUTO_WAND, nowMs = 500L)
    assertNotNull("Quick together lift + drop must trigger wand click", quickClickOut.clickTriggeredAt)
    assertEquals(lockedPos.x, quickClickOut.clickTriggeredAt!!.x, 0.0001f)
    assertEquals(lockedPos.y, quickClickOut.clickTriggeredAt!!.y, 0.0001f)
    assertEquals(WandPointerState.AIMING_ARMED, quickClickOut.state)

    // Open in V shape >= V_SPREAD_CONFIRM_MS -> enters DRAGGING with knuckle-bridge MOVE (right & left) and END without stray click
    val vPending =
      fsm.update(
        armInput.copy(
          isOnlyIndexExtended = false,
          isTwoFingerWand = true,
          twoFingerSpreadCos = 0.88f,
          twoFingerSpreadRatio = 2.35f,
        ),
        WandPointerMode.AUTO_WAND,
        nowMs = 800L,
      )
    assertEquals(WandPointerState.TWO_FINGER_PENDING, vPending.state)

    val dragStart =
      fsm.update(
        armInput.copy(
          isOnlyIndexExtended = false,
          isTwoFingerWand = true,
          twoFingerSpreadCos = 0.87f,
          twoFingerSpreadRatio = 2.40f,
        ),
        WandPointerMode.AUTO_WAND,
        nowMs = 800L + WandPointerFsm.V_SPREAD_CONFIRM_MS + 6L,
      )
    assertTrue(dragStart.isDragging)
    assertEquals(com.example.vision.WandDragPhase.START, dragStart.dragEvent?.phase)
    assertNull("Drag start must not fire a tap click", dragStart.clickTriggeredAt)

    val dragRight =
      fsm.update(
        armInput.copy(
          indexMcpX = 0.58f,
          middleMcpX = 0.62f,
          isOnlyIndexExtended = false,
          isTwoFingerWand = true,
          twoFingerSpreadCos = 0.88f,
          twoFingerSpreadRatio = 2.35f,
        ),
        WandPointerMode.AUTO_WAND,
        nowMs = 900L,
      )
    assertEquals(com.example.vision.WandDragPhase.MOVE, dragRight.dragEvent?.phase)
    assertTrue("Drag move must advance right", dragRight.cursorPosition!!.x > lockedPos.x)

    // Sympathetic ring twitch while maintaining V spread keeps drag alive and supports moving left
    val dragLeftSymp =
      fsm.update(
        armInput.copy(
          indexMcpX = 0.42f,
          middleMcpX = 0.46f,
          isOnlyIndexExtended = false,
          isTwoFingerWand = false,
          isTwoFingerSympathetic = true,
          twoFingerSpreadCos = 0.89f,
          twoFingerSpreadRatio = 2.25f,
        ),
        WandPointerMode.AUTO_WAND,
        nowMs = 950L,
      )
    assertEquals(WandPointerState.DRAGGING, fsm.state)
    assertEquals(com.example.vision.WandDragPhase.MOVE, dragLeftSymp.dragEvent?.phase)
    assertTrue("Drag move must track left", dragLeftSymp.cursorPosition!!.x < lockedPos.x)

    // Lower middle finger back to 1 finger (>= 45ms) ends drag cleanly with NO stray click
    fsm.update(armInput, WandPointerMode.AUTO_WAND, nowMs = 1000L)
    val dragEnd = fsm.update(armInput, WandPointerMode.AUTO_WAND, nowMs = 1060L)
    assertFalse(dragEnd.isDragging)
    assertEquals(com.example.vision.WandDragPhase.END, dragEnd.dragEvent?.phase)
    assertNull("Ending drag must never emit a stray tap click", dragEnd.clickTriggeredAt)

    // Verify adaptive ROI centers neutral point in both portrait and landscape
    val portraitPt = WandPointerFsm.mapCameraPointToScreen(0.50f, 0.48f, frameAspectRatio = 0.75f, viewportAspectRatio = 0.56f)
    val landscapePt = WandPointerFsm.mapCameraPointToScreen(0.50f, 0.48f, frameAspectRatio = 1.77f, viewportAspectRatio = 1.77f)
    assertEquals(0.50f, portraitPt.x, 0.03f)
    assertEquals(0.50f, portraitPt.y, 0.03f)
    assertEquals(0.50f, landscapePt.x, 0.03f)
    assertEquals(0.50f, landscapePt.y, 0.03f)

    // Holding closed fist / non-wand posture for WAND_INACTIVITY_EXIT_MS (1000ms) automatically exits AUTO_WAND
    val nonWandInput = armInput.copy(isOnlyIndexExtended = false, isTwoFingerWand = false, isOpenPalmNeutral = false)
    val waitStart = fsm.update(nonWandInput, WandPointerMode.AUTO_WAND, nowMs = 1200L)
    assertTrue(waitStart.isActive)
    val autoExit = fsm.update(nonWandInput, WandPointerMode.AUTO_WAND, nowMs = 1200L + WandPointerFsm.WAND_INACTIVITY_EXIT_MS)
    assertFalse("1s without wand finger must exit AUTO_WAND automatically", autoExit.isActive)
    assertTrue(autoExit.justExited)
  }

  @Test
  fun `wand pointer fsm dwell click latches once without repeating and closes drag cleanly on open palm`() {
    val fsm = WandPointerFsm()
    val armInput =
      WandPointerInput(
        indexTipX = 0.50f,
        indexTipY = 0.48f,
        indexMcpX = 0.50f,
        indexMcpY = 0.62f,
        middleMcpX = 0.54f,
        middleMcpY = 0.62f,
        indexStraightnessCos = 0.96f,
        indexReachRatio = 1.35f,
        isOnlyIndexExtended = true,
        isOpenPalmNeutral = false,
        palmVelocity = 0.05f,
      )

    fsm.update(armInput, WandPointerMode.ALWAYS_ON, nowMs = 900L)
    fsm.update(armInput, WandPointerMode.ALWAYS_ON, nowMs = 1020L)
    assertEquals(WandPointerState.AIMING_ARMED, fsm.state)

    val togetherFrame =
      armInput.copy(
        isOnlyIndexExtended = false,
        isTwoFingerWand = true,
        twoFingerSpreadCos = 0.985f,
        twoFingerSpreadRatio = 1.20f,
      )
    fsm.update(togetherFrame, WandPointerMode.ALWAYS_ON, nowMs = 1080L)
    assertEquals(WandPointerState.TWO_FINGER_PENDING, fsm.state)

    val dwellClick =
      fsm.update(
        togetherFrame,
        WandPointerMode.ALWAYS_ON,
        nowMs = 1080L + WandPointerFsm.TWO_FINGER_CLICK_DWELL_MS + 10L,
      )
    assertNotNull(dwellClick.clickTriggeredAt)
    assertEquals(WandPointerState.AIMING_ARMED, fsm.state)

    // Staying together must NOT fire a repeat click
    val repeatFrame =
      fsm.update(
        togetherFrame,
        WandPointerMode.ALWAYS_ON,
        nowMs = 1080L + WandPointerFsm.TWO_FINGER_CLICK_DWELL_MS + 90L,
      )
    assertNull(repeatFrame.clickTriggeredAt)

    // Return to 1 finger then V-drag, then open palm (>= 380ms) exits AUTO_WAND or drops drag cleanly
    fsm.update(armInput, WandPointerMode.AUTO_WAND, nowMs = 1400L)
    fsm.update(armInput, WandPointerMode.AUTO_WAND, nowMs = 1560L)
    val palmInput = armInput.copy(isOnlyIndexExtended = false, isOpenPalmNeutral = true)
    fsm.update(palmInput, WandPointerMode.AUTO_WAND, nowMs = 1600L)
    val palmExit = fsm.update(palmInput, WandPointerMode.AUTO_WAND, nowMs = 2000L)
    assertFalse(palmExit.isActive)
    assertTrue(palmExit.justExited)
  }
}
