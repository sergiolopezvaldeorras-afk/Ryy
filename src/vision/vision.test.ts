import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultActionFor,
  DetectionSource,
  DeviceAction,
  GestureType,
  MINIMALIST_ACTIVE_GESTURES,
  minimalistDefaults,
  PipelineStage,
  WandPointerMode,
} from '../model/gestureModels';
import { GestureKinematicsFsm } from './gestureKinematicsFsm';
import { classify21Landmarks, type Landmark3D, mapHandednessLabel } from './handClassifier';
import { HandInteractionProcessor, type RawGestureDetection } from './handInteractionProcessor';
import { OneEuroFilter } from './oneEuroFilter';
import {
  computeAdaptiveRoi,
  ENTRY_HOLD_MS,
  mapCameraPointToScreen,
  TWO_FINGER_CLICK_DWELL_MS,
  V_SPREAD_CONFIRM_MS,
  WAND_INACTIVITY_EXIT_MS,
  WandPointerFsm,
  type WandPointerInput,
  WandPointerState,
} from './wandPointerFsm';

function makeOpenPalmLandmarks(cx = 0.5, cy = 0.5): Landmark3D[] {
  return [
    { x: cx, y: cy + 0.2, z: 0 }, // 0 WRIST
    { x: cx - 0.06, y: cy + 0.14, z: 0 }, // 1 THUMB_CMC
    { x: cx - 0.1, y: cy + 0.08, z: 0 }, // 2 THUMB_MCP
    { x: cx - 0.14, y: cy + 0.03, z: 0 }, // 3 THUMB_IP
    { x: cx - 0.18, y: cy - 0.02, z: 0 }, // 4 THUMB_TIP
    { x: cx - 0.05, y: cy + 0.04, z: 0 }, // 5 INDEX_MCP
    { x: cx - 0.055, y: cy - 0.05, z: 0 }, // 6 INDEX_PIP
    { x: cx - 0.06, y: cy - 0.11, z: 0 }, // 7 INDEX_DIP
    { x: cx - 0.065, y: cy - 0.17, z: 0 }, // 8 INDEX_TIP
    { x: cx, y: cy + 0.02, z: 0 }, // 9 MIDDLE_MCP
    { x: cx, y: cy - 0.07, z: 0 }, // 10 MIDDLE_PIP
    { x: cx, y: cy - 0.14, z: 0 }, // 11 MIDDLE_DIP
    { x: cx, y: cy - 0.2, z: 0 }, // 12 MIDDLE_TIP
    { x: cx + 0.05, y: cy + 0.04, z: 0 }, // 13 RING_MCP
    { x: cx + 0.055, y: cy - 0.05, z: 0 }, // 14 RING_PIP
    { x: cx + 0.06, y: cy - 0.11, z: 0 }, // 15 RING_DIP
    { x: cx + 0.065, y: cy - 0.17, z: 0 }, // 16 RING_TIP
    { x: cx + 0.09, y: cy + 0.07, z: 0 }, // 17 PINKY_MCP
    { x: cx + 0.1, y: cy, z: 0 }, // 18 PINKY_PIP
    { x: cx + 0.11, y: cy - 0.05, z: 0 }, // 19 PINKY_DIP
    { x: cx + 0.12, y: cy - 0.1, z: 0 }, // 20 PINKY_TIP
  ];
}

function makeClosedFistLandmarks(cx = 0.5, cy = 0.5): Landmark3D[] {
  return [
    { x: cx, y: cy + 0.2, z: 0 }, // 0 WRIST
    { x: cx - 0.05, y: cy + 0.14, z: 0 }, // 1
    { x: cx - 0.09, y: cy + 0.08, z: 0 }, // 2
    { x: cx - 0.01, y: cy + 0.04, z: 0 }, // 3
    { x: cx + 0.04, y: cy + 0.03, z: 0 }, // 4 THUMB curled
    { x: cx - 0.06, y: cy + 0.0, z: 0 }, // 5
    { x: cx - 0.06, y: cy - 0.05, z: 0 }, // 6
    { x: cx - 0.06, y: cy + 0.02, z: 0 }, // 7
    { x: cx - 0.06, y: cy + 0.07, z: 0 }, // 8 INDEX curled
    { x: cx, y: cy - 0.01, z: 0 }, // 9
    { x: cx, y: cy - 0.06, z: 0 }, // 10
    { x: cx, y: cy + 0.01, z: 0 }, // 11
    { x: cx, y: cy + 0.06, z: 0 }, // 12 MIDDLE curled
    { x: cx + 0.06, y: cy + 0.0, z: 0 }, // 13
    { x: cx + 0.06, y: cy - 0.05, z: 0 }, // 14
    { x: cx + 0.06, y: cy + 0.02, z: 0 }, // 15
    { x: cx + 0.06, y: cy + 0.07, z: 0 }, // 16 RING curled
    { x: cx + 0.11, y: cy + 0.02, z: 0 }, // 17
    { x: cx + 0.11, y: cy - 0.02, z: 0 }, // 18
    { x: cx + 0.11, y: cy + 0.04, z: 0 }, // 19
    { x: cx + 0.11, y: cy + 0.08, z: 0 }, // 20 PINKY curled
  ];
}

test('MINIMALIST_ACTIVE maps exact 5 orthogonal Plan A device actions', () => {
  assert.deepEqual(MINIMALIST_ACTIVE_GESTURES, [
    GestureType.SWIPE_RIGHT,
    GestureType.SWIPE_LEFT,
    GestureType.PEACE_V,
    GestureType.THREE_FINGERS,
    GestureType.FIST_GRAB,
  ]);
  assert.equal(defaultActionFor(GestureType.SWIPE_RIGHT), DeviceAction.TOUCH_SWIPE_LEFT);
  assert.equal(defaultActionFor(GestureType.SWIPE_LEFT), DeviceAction.GLOBAL_BACK);
  assert.equal(defaultActionFor(GestureType.PEACE_V), DeviceAction.GLOBAL_HOME);
  assert.equal(defaultActionFor(GestureType.THREE_FINGERS), DeviceAction.GLOBAL_RECENTS);
  assert.equal(defaultActionFor(GestureType.FIST_GRAB), DeviceAction.MEDIA_PLAY_PAUSE);
  assert.equal(defaultActionFor(GestureType.PALM_HOLD), DeviceAction.NONE);
  assert.equal(defaultActionFor(GestureType.PINCH_TAP), DeviceAction.NONE);
  assert.equal(defaultActionFor(GestureType.AIR_PUSH), DeviceAction.NONE);
});

test('OneEuroFilter smooths jitter, responds at 120Hz dt without clamping lag, and resets cleanly', () => {
  const filter = new OneEuroFilter(1.9, 14.0, 1.5);
  assert.equal(filter.filter(0.5, 0), 0.5);
  const s1 = filter.filter(0.55, 8);
  assert.ok(s1 > 0.5 && s1 < 0.55);
  filter.reset();
  assert.equal(filter.filter(0.2, 100), 0.2);
});

test('GestureKinematicsFsm requires 3+ monotonic samples over 120ms and suppresses return rebound', () => {
  const fsm = new GestureKinematicsFsm();
  const baseParams = {
    y: 0.45,
    shoulderY: 0.86,
    bodyScale: 0.35,
    sensitivity: 0.55,
    holdDurationMs: 340,
    allowSwipes: true,
    allowVerticalSwipes: false,
    allowHold: false,
  };

  // 2-frame jump must NOT fire
  fsm.update({ ...baseParams, x: 0.2, nowMs: 0 });
  const twoFrame = fsm.update({ ...baseParams, x: 0.65, nowMs: 160 });
  assert.equal(twoFrame.detectedGesture, null);
  fsm.reset();

  // Zigzag path must NOT fire
  fsm.update({ ...baseParams, x: 0.2, nowMs: 0 });
  fsm.update({ ...baseParams, x: 0.68, nowMs: 80 });
  const zigzag = fsm.update({ ...baseParams, x: 0.52, nowMs: 160 });
  assert.equal(zigzag.detectedGesture, null);
  fsm.reset();

  // 3 monotonic samples over 160ms fires SWIPE_RIGHT cleanly
  fsm.update({ ...baseParams, x: 0.2, nowMs: 100 });
  fsm.update({ ...baseParams, x: 0.42, nowMs: 180 });
  const swipeRight = fsm.update({ ...baseParams, x: 0.65, nowMs: 260 });
  assert.equal(swipeRight.detectedGesture, GestureType.SWIPE_RIGHT);

  // Immediate rebound to left inside 780ms refractory window must be suppressed
  fsm.update({ ...baseParams, x: 0.64, nowMs: 360 });
  fsm.update({ ...baseParams, x: 0.42, nowMs: 440 });
  const reboundLeft = fsm.update({ ...baseParams, x: 0.18, nowMs: 520 });
  assert.equal(reboundLeft.detectedGesture, null);
});

test('classify21Landmarks cleanly separates neutral open palm, fist grab, peace v, and three fingers', () => {
  const openPalm = makeOpenPalmLandmarks();
  const palmRes = classify21Landmarks(openPalm, null, 'Izq.');
  assert.ok(palmRes.fingerCount >= 4);
  assert.equal(palmRes.isPinched, false);
  assert.equal(palmRes.staticPose, null);
  assert.equal(palmRes.staticPoseLabel, 'Palma neutra (lista)');

  const fist = makeClosedFistLandmarks();
  const fistRes = classify21Landmarks(fist, null, 'Der.');
  assert.equal(fistRes.staticPose, GestureType.FIST_GRAB);
  assert.equal(fistRes.staticPoseLabel, 'Puño cerrado');
  assert.equal(fistRes.fingerCount, 0);

  const openPts = makeOpenPalmLandmarks();
  const peaceV = makeClosedFistLandmarks();
  peaceV[6] = openPts[6];
  peaceV[7] = openPts[7];
  peaceV[8] = openPts[8];
  peaceV[10] = openPts[10];
  peaceV[11] = openPts[11];
  peaceV[12] = openPts[12];
  const peaceRes = classify21Landmarks(peaceV, null, 'Der.');
  assert.equal(peaceRes.staticPose, GestureType.PEACE_V);
  assert.equal(peaceRes.staticPoseLabel, 'Dos dedos (V)');

  const threeFingers = [...peaceV];
  threeFingers[14] = openPts[14];
  threeFingers[15] = openPts[15];
  threeFingers[16] = openPts[16];
  const threeRes = classify21Landmarks(threeFingers, null, 'Der.');
  assert.equal(threeRes.staticPose, GestureType.THREE_FINGERS);
  assert.equal(threeRes.staticPoseLabel, 'Tres dedos');

  assert.equal(mapHandednessLabel('Left', true), 'Izq.');
  assert.equal(mapHandednessLabel('Left', false), 'Der.');
});

test('HandInteractionProcessor enforces entry gate, shape-transition swipe guard, single-fire pose dwell, and soft pause', () => {
  const detected: RawGestureDetection[] = [];
  const processor = new HandInteractionProcessor({
    actionForGestureProvider: defaultActionFor,
    onGestureDetected: (d) => detected.push(d),
  });
  const settings = minimalistDefaults();

  // 1. Entry gate blocks swipes in first 220ms
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.2,
      smoothY: 0.5,
      palmSpan: 0.18,
      fingerCount: 5,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: true,
      pinchDistanceCm: 6.5,
      staticPose: null,
      airPushDetected: false,
    },
    settings,
    1000,
  );
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.48,
      smoothY: 0.5,
      palmSpan: 0.18,
      fingerCount: 5,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: true,
      pinchDistanceCm: 6.5,
      staticPose: null,
      airPushDetected: false,
    },
    settings,
    1080,
  );
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.78,
      smoothY: 0.5,
      palmSpan: 0.18,
      fingerCount: 5,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: true,
      pinchDistanceCm: 6.5,
      staticPose: null,
      airPushDetected: false,
    },
    settings,
    1160,
  );
  assert.equal(detected.length, 0);

  // 2. Neutral open palm held steady NEVER fires any action
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.5,
      smoothY: 0.5,
      palmSpan: 0.18,
      fingerCount: 5,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: true,
      pinchDistanceCm: 6.5,
      staticPose: null,
      airPushDetected: false,
    },
    settings,
    1500,
  );
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.5,
      smoothY: 0.5,
      palmSpan: 0.18,
      fingerCount: 5,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: true,
      pinchDistanceCm: 6.5,
      staticPose: null,
      airPushDetected: false,
    },
    settings,
    2400,
  );
  assert.equal(detected.length, 0);

  // 3. Static pose dwell (PEACE_V for >= 340ms) fires ONCE per hold
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.5,
      smoothY: 0.5,
      palmSpan: 0.18,
      fingerCount: 2,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: true,
      pinchDistanceCm: 6.5,
      staticPose: GestureType.PEACE_V,
      airPushDetected: false,
    },
    settings,
    2600,
  );
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.502,
      smoothY: 0.501,
      palmSpan: 0.18,
      fingerCount: 2,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: true,
      pinchDistanceCm: 6.5,
      staticPose: GestureType.PEACE_V,
      airPushDetected: false,
    },
    settings,
    2960,
  );
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.502,
      smoothY: 0.501,
      palmSpan: 0.18,
      fingerCount: 2,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: true,
      pinchDistanceCm: 6.5,
      staticPose: GestureType.PEACE_V,
      airPushDetected: false,
    },
    settings,
    4000,
  );
  assert.equal(detected.length, 1);
  assert.equal(detected[0].gesture, GestureType.PEACE_V);

  // 4. Soft pause suppresses gestures
  processor.setUserSoftPaused(true);
  assert.equal(processor.buildTelemetrySnapshot().pipelineStage, PipelineStage.SLEEP_USER_PAUSED);
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.5,
      smoothY: 0.5,
      palmSpan: 0.18,
      fingerCount: 0,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: false,
      pinchDistanceCm: 6.5,
      staticPose: GestureType.FIST_GRAB,
      airPushDetected: false,
    },
    settings,
    5000,
  );
  processor.processHandFrame(
    {
      source: DetectionSource.MEDIAPIPE_21,
      smoothX: 0.5,
      smoothY: 0.5,
      palmSpan: 0.18,
      fingerCount: 0,
      pinchRatio: 0.85,
      isPinched: false,
      isOpenPinch: false,
      pinchDistanceCm: 6.5,
      staticPose: GestureType.FIST_GRAB,
      airPushDetected: false,
    },
    settings,
    5400,
  );
  assert.equal(detected.length, 1);
});

test('classify21Landmarks detects only-index pose with relaxed thumb and distinguishes two fingers together vs V-spread', () => {
  const openPts = makeOpenPalmLandmarks();
  const wandIndex = makeClosedFistLandmarks();
  wandIndex[5] = openPts[5];
  wandIndex[6] = openPts[6];
  wandIndex[7] = openPts[7];
  wandIndex[8] = openPts[8];
  // Natural relaxed thumb outward must still arm Wand mode when not pinched
  wandIndex[2] = openPts[2];
  wandIndex[3] = openPts[3];
  wandIndex[4] = openPts[4];

  const straightRes = classify21Landmarks(wandIndex, null, 'Der.');
  assert.equal(straightRes.isOnlyIndexExtended, true);
  assert.equal(straightRes.isOpenPalmNeutral, false);
  assert.equal(straightRes.staticPose, null);
  assert.equal(straightRes.staticPoseLabel, 'Índice (varita)');
  assert.ok(straightRes.indexStraightnessCos > 0.9);
  assert.ok(straightRes.indexReachRatio > 0.85);

  // Raise middle finger right next to index (pegado al índice)
  const togetherPts = [...wandIndex];
  togetherPts[9] = { x: 0.495, y: 0.52, z: 0 };
  togetherPts[10] = { x: 0.488, y: 0.43, z: 0 };
  togetherPts[11] = { x: 0.482, y: 0.36, z: 0 };
  togetherPts[12] = { x: 0.476, y: 0.31, z: 0 }; // tip gap (~0.041) ~ mcp gap (0.045)
  const togetherRes = classify21Landmarks(togetherPts, null, 'Der.');
  assert.equal(togetherRes.isOnlyIndexExtended, false);
  assert.equal(togetherRes.isTwoFingerWand, true);
  assert.ok(togetherRes.twoFingerSpreadCos > 0.96, `Expected parallel cos > 0.96, got ${togetherRes.twoFingerSpreadCos}`);
  assert.ok(togetherRes.twoFingerSpreadRatio < 1.5, `Expected parallel ratio < 1.5, got ${togetherRes.twoFingerSpreadRatio}`);

  // Spread index & middle into V shape ("forma de V")
  const vSpreadPts = [...wandIndex];
  vSpreadPts[6] = { x: 0.42, y: 0.44, z: 0 };
  vSpreadPts[7] = { x: 0.39, y: 0.37, z: 0 };
  vSpreadPts[8] = { x: 0.36, y: 0.30, z: 0 };
  vSpreadPts[9] = { x: 0.50, y: 0.52, z: 0 };
  vSpreadPts[10] = { x: 0.53, y: 0.43, z: 0 };
  vSpreadPts[11] = { x: 0.56, y: 0.36, z: 0 };
  vSpreadPts[12] = { x: 0.59, y: 0.29, z: 0 };
  const vSpreadRes = classify21Landmarks(vSpreadPts, null, 'Der.');
  assert.equal(vSpreadRes.isTwoFingerWand, true);
  assert.ok(vSpreadRes.twoFingerSpreadCos < 0.92, `Expected V spread cos < 0.92, got ${vSpreadRes.twoFingerSpreadCos}`);
  assert.ok(vSpreadRes.twoFingerSpreadRatio > 2.2, `Expected V spread ratio > 2.2, got ${vSpreadRes.twoFingerSpreadRatio}`);
});

test('WandPointerFsm enforces adaptive ROI, together-click (quick & dwell), V-shape directional drag, and 1s AUTO_WAND auto-exit', () => {
  const center = mapCameraPointToScreen(0.5, 0.48);
  assert.ok(Math.abs(center.x - 0.5) < 0.02);
  assert.ok(Math.abs(center.y - 0.5) < 0.02);

  const portraitRoi = computeAdaptiveRoi(3 / 4, 9 / 16);
  const landscapeRoi = computeAdaptiveRoi(16 / 9, 16 / 9);
  assert.ok(portraitRoi.maxY - portraitRoi.minY < landscapeRoi.maxY - landscapeRoi.minY);
  const portraitCenter = mapCameraPointToScreen(0.5, 0.48, 3 / 4, 9 / 16);
  const landscapeCenter = mapCameraPointToScreen(0.5, 0.48, 16 / 9, 16 / 9);
  assert.ok(Math.abs(portraitCenter.x - 0.5) < 0.02);
  assert.ok(Math.abs(portraitCenter.y - 0.5) < 0.02);
  assert.ok(Math.abs(landscapeCenter.x - 0.5) < 0.02);
  assert.ok(Math.abs(landscapeCenter.y - 0.5) < 0.02);

  const fsm = new WandPointerFsm();
  const mkInput = (overrides: Partial<WandPointerInput> = {}): WandPointerInput => ({
    indexTipX: 0.5,
    indexTipY: 0.48,
    indexMcpX: 0.5,
    indexMcpY: 0.58,
    middleMcpX: 0.54,
    middleMcpY: 0.58,
    indexStraightnessCos: 0.96,
    indexReachRatio: 0.88,
    isOnlyIndexExtended: true,
    isTwoFingerWand: false,
    isTwoFingerSympathetic: false,
    twoFingerSpreadCos: 1,
    twoFingerSpreadRatio: 1,
    isOpenPalmNeutral: false,
    palmVelocity: 0.1,
    ...overrides,
  });

  // OFF never activates
  assert.equal(fsm.update(mkInput(), WandPointerMode.OFF, 100).isActive, false);
  assert.equal(fsm.state, WandPointerState.INACTIVE);

  // AUTO_WAND activates after ENTRY_HOLD_MS (280ms)
  const t0 = fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 1000);
  assert.equal(t0.isActive, false);
  assert.ok(t0.entryProgress > 0);

  const armed = fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 1000 + ENTRY_HOLD_MS + 10);
  assert.equal(armed.isActive, true);
  assert.equal(fsm.state, WandPointerState.AIMING_ARMED);
  const lockedPos = armed.cursorPosition!;

  // 1. Lift middle finger stuck next to index -> locks cursor into TWO_FINGER_PENDING
  const togetherUp = fsm.update(
    mkInput({
      indexTipX: 0.62,
      indexTipY: 0.54,
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.99,
      twoFingerSpreadRatio: 1.15,
    }),
    WandPointerMode.AUTO_WAND,
    1340,
  );
  assert.equal(fsm.state, WandPointerState.TWO_FINGER_PENDING);
  assert.equal(togetherUp.isClickLocked, true);
  assert.equal(togetherUp.clickTriggeredAt, null);
  assert.ok(Math.abs(togetherUp.cursorPosition!.x - lockedPos.x) < 0.001);
  assert.ok(Math.abs(togetherUp.cursorPosition!.y - lockedPos.y) < 0.001);

  // Quick drop back to 1 finger (< TWO_FINGER_CLICK_DWELL_MS) -> Click fires cleanly at lockedPos!
  const quickClick = fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 1400);
  assert.ok(quickClick.clickTriggeredAt !== null);
  assert.ok(Math.abs(quickClick.clickTriggeredAt!.x - lockedPos.x) < 0.001);
  assert.ok(Math.abs(quickClick.clickTriggeredAt!.y - lockedPos.y) < 0.001);
  assert.equal(quickClick.dragEvent, null);
  assert.equal(fsm.state, WandPointerState.AIMING_ARMED);

  // 2. Sustained two fingers together (>= TWO_FINGER_CLICK_DWELL_MS) fires ONCE without repeat while still held
  fsm.update(
    mkInput({
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.985,
      twoFingerSpreadRatio: 1.2,
    }),
    WandPointerMode.AUTO_WAND,
    1700,
  );
  const dwellClick = fsm.update(
    mkInput({
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.985,
      twoFingerSpreadRatio: 1.2,
    }),
    WandPointerMode.AUTO_WAND,
    1700 + TWO_FINGER_CLICK_DWELL_MS + 10,
  );
  assert.ok(dwellClick.clickTriggeredAt !== null);
  assert.equal(fsm.state, WandPointerState.AIMING_ARMED);

  const stillHeldTogether = fsm.update(
    mkInput({
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.985,
      twoFingerSpreadRatio: 1.2,
    }),
    WandPointerMode.AUTO_WAND,
    1700 + TWO_FINGER_CLICK_DWELL_MS + 90,
  );
  assert.equal(stillHeldTogether.clickTriggeredAt, null);

  // Return to 1 finger re-arms cleanly
  fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 2000);
  fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 2120);

  // 3. Open middle finger in V shape (>= V_SPREAD_CONFIRM_MS) -> enters DRAGGING (start) & drags left/right without stray click
  const vPending = fsm.update(
    mkInput({
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.88,
      twoFingerSpreadRatio: 2.35,
    }),
    WandPointerMode.AUTO_WAND,
    2200,
  );
  assert.equal(fsm.state, WandPointerState.TWO_FINGER_PENDING);
  assert.equal(vPending.clickTriggeredAt, null);

  const dragStart = fsm.update(
    mkInput({
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.87,
      twoFingerSpreadRatio: 2.4,
    }),
    WandPointerMode.AUTO_WAND,
    2200 + V_SPREAD_CONFIRM_MS + 6,
  );
  assert.equal(fsm.state, WandPointerState.DRAGGING);
  assert.equal(dragStart.isDragging, true);
  assert.equal(dragStart.dragEvent?.phase, 'start');
  assert.equal(dragStart.clickTriggeredAt, null);

  // Move V to the right
  const dragRight = fsm.update(
    mkInput({
      indexMcpX: 0.58,
      middleMcpX: 0.62,
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.88,
      twoFingerSpreadRatio: 2.35,
    }),
    WandPointerMode.AUTO_WAND,
    2300,
  );
  assert.equal(dragRight.dragEvent?.phase, 'move');
  assert.ok(dragRight.cursorPosition!.x > lockedPos.x);

  // Sympathetic ring-finger twitch while keeping V spread does NOT drop drag
  const sympatheticMidDrag = fsm.update(
    mkInput({
      indexMcpX: 0.43,
      middleMcpX: 0.47,
      isOnlyIndexExtended: false,
      isTwoFingerWand: false,
      isTwoFingerSympathetic: true,
      twoFingerSpreadCos: 0.89,
      twoFingerSpreadRatio: 2.25,
    }),
    WandPointerMode.AUTO_WAND,
    2350,
  );
  assert.equal(fsm.state, WandPointerState.DRAGGING);
  assert.equal(sympatheticMidDrag.dragEvent?.phase, 'move');
  assert.ok(sympatheticMidDrag.cursorPosition!.x < lockedPos.x);

  // Lower middle finger back to 1 finger (>= 45ms) ends drag cleanly with ZERO click
  fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 2400);
  const dragEnd = fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 2460);
  assert.equal(fsm.state, WandPointerState.AIMING_ARMED);
  assert.equal(dragEnd.dragEvent?.phase, 'end');
  assert.equal(dragEnd.clickTriggeredAt, null);

  // 4. AUTO_WAND automatically exits after WAND_INACTIVITY_EXIT_MS (1000ms) without index/wand posture (e.g. fist/hand down)
  const fistFrame = mkInput({
    isOnlyIndexExtended: false,
    isTwoFingerWand: false,
    isTwoFingerSympathetic: false,
    isOpenPalmNeutral: false,
  });
  const idleWait = fsm.update(fistFrame, WandPointerMode.AUTO_WAND, 3000);
  assert.equal(idleWait.isActive, true);
  assert.equal(idleWait.exitProgress, 0);

  const halfwayIdle = fsm.update(fistFrame, WandPointerMode.AUTO_WAND, 3500);
  assert.equal(halfwayIdle.isActive, true);
  assert.ok(halfwayIdle.exitProgress >= 0.49);

  // Brief transient miss preserves inactivity timer and exits cleanly once 1000ms elapses
  const missedMidIdle = fsm.onHandMissed(WandPointerMode.AUTO_WAND, 4010);
  assert.equal(missedMidIdle.isActive, false);
  assert.equal(missedMidIdle.justExited, true);
  assert.equal(fsm.state, WandPointerState.INACTIVE);

  // Re-arm and confirm continuous non-wand frames also auto-exit at WAND_INACTIVITY_EXIT_MS
  fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 4200);
  fsm.update(mkInput(), WandPointerMode.AUTO_WAND, 4200 + ENTRY_HOLD_MS + 10);
  assert.equal(fsm.state, WandPointerState.AIMING_ARMED);
  fsm.update(fistFrame, WandPointerMode.AUTO_WAND, 4600);
  const autoExitByPose = fsm.update(fistFrame, WandPointerMode.AUTO_WAND, 4600 + WAND_INACTIVITY_EXIT_MS);
  assert.equal(autoExitByPose.isActive, false);
  assert.equal(autoExitByPose.justExited, true);
});

test('HandInteractionProcessor isolates Plan A gestures in Wand mode and auto-exits after 1s to re-enable Plan A gestures', () => {
  const gestures: RawGestureDetection[] = [];
  const clicks: Array<{ x: number; y: number }> = [];
  const drags: Array<{ phase: string; position: { x: number; y: number } }> = [];
  const processor = new HandInteractionProcessor({
    actionForGestureProvider: defaultActionFor,
    onGestureDetected: (g) => gestures.push(g),
    onWandClick: (pt) => clicks.push(pt),
    onWandDrag: (ev) => drags.push(ev),
  });
  processor.updateViewportMetrics(1280, 720);
  processor.updateFrameMetrics(640, 480, false);
  const settings = { ...minimalistDefaults(), wandPointerMode: WandPointerMode.AUTO_WAND };

  const mkWandFrame = (
    overrides: Partial<{
      smoothX: number;
      smoothY: number;
      indexTipX: number;
      indexTipY: number;
      indexMcpX: number;
      indexMcpY: number;
      middleMcpX: number;
      middleMcpY: number;
      fingerCount: number;
      staticPose: GestureType | null;
      isOnlyIndexExtended: boolean;
      isTwoFingerWand: boolean;
      isTwoFingerSympathetic: boolean;
      twoFingerSpreadCos: number;
      twoFingerSpreadRatio: number;
      isOpenPalmNeutral: boolean;
      speed: number;
    }> = {},
  ) => ({
    source: DetectionSource.MEDIAPIPE_21,
    smoothX: 0.5,
    smoothY: 0.5,
    palmSpan: 0.18,
    fingerCount: 1,
    pinchRatio: 0.8,
    isPinched: false,
    isOpenPinch: true,
    pinchDistanceCm: 5.5,
    staticPose: null,
    airPushDetected: false,
    speed: 0.15,
    indexTipX: 0.5,
    indexTipY: 0.45,
    indexMcpX: 0.5,
    indexMcpY: 0.56,
    middleMcpX: 0.54,
    middleMcpY: 0.56,
    indexStraightnessCos: 0.96,
    indexReachRatio: 1.25,
    isOnlyIndexExtended: true,
    isTwoFingerWand: false,
    isTwoFingerSympathetic: false,
    twoFingerSpreadCos: 1,
    twoFingerSpreadRatio: 1,
    isOpenPalmNeutral: false,
    ...overrides,
  });

  // Arm wand
  processor.processHandFrame(mkWandFrame(), settings, 1000);
  processor.processHandFrame(mkWandFrame(), settings, 1320);
  assert.equal(processor.isWandCursorActive(), true);

  // Lift middle finger together -> drop back to 1 finger -> triggers 1 Wand click ONLY (NEVER PEACE_V)
  processor.processHandFrame(
    mkWandFrame({
      fingerCount: 2,
      staticPose: GestureType.PEACE_V,
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.985,
      twoFingerSpreadRatio: 1.18,
    }),
    settings,
    1400,
  );
  processor.processHandFrame(mkWandFrame(), settings, 1460);
  assert.equal(clicks.length, 1);
  assert.equal(gestures.length, 0);
  assert.equal(drags.length, 0);

  // Open in V shape -> starts Drag, pausing guarantees clean 'end' drag event
  processor.processHandFrame(
    mkWandFrame({
      fingerCount: 2,
      staticPose: GestureType.PEACE_V,
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.88,
      twoFingerSpreadRatio: 2.35,
    }),
    settings,
    1700,
  );
  processor.processHandFrame(
    mkWandFrame({
      fingerCount: 2,
      staticPose: GestureType.PEACE_V,
      isOnlyIndexExtended: false,
      isTwoFingerWand: true,
      twoFingerSpreadCos: 0.88,
      twoFingerSpreadRatio: 2.35,
    }),
    settings,
    1740,
  );
  assert.equal(processor.buildTelemetrySnapshot().isWandDragging, true);
  assert.equal(drags[0]?.phase, 'start');

  processor.setUserSoftPaused(true);
  assert.equal(processor.buildTelemetrySnapshot().isWandDragging, false);
  assert.equal(drags[drags.length - 1]?.phase, 'end');
  processor.setUserSoftPaused(false);

  // Re-arm wand, then stop showing index finger (hold closed fist for >= 1000ms) -> auto-exits & triggers FIST_GRAB!
  processor.processHandFrame(mkWandFrame(), settings, 2200);
  processor.processHandFrame(mkWandFrame(), settings, 2520);
  assert.equal(processor.isWandCursorActive(), true);

  const fistFrame = mkWandFrame({
    fingerCount: 0,
    staticPose: GestureType.FIST_GRAB,
    isOnlyIndexExtended: false,
    isTwoFingerWand: false,
    isOpenPalmNeutral: false,
  });
  processor.processHandFrame(fistFrame, settings, 2600);
  processor.processHandFrame(fistFrame, settings, 3620);
  assert.equal(processor.isWandCursorActive(), false);

  processor.processHandFrame(fistFrame, settings, 4000);
  assert.equal(gestures.some((g) => g.gesture === GestureType.FIST_GRAB), true);
});

test('HandInteractionProcessor.updateWandMode(OFF) synchronously resets active pointer and telemetry', () => {
  const processor = new HandInteractionProcessor({
    actionForGestureProvider: defaultActionFor,
    onGestureDetected: () => {},
  });
  const settings = { ...minimalistDefaults(), wandPointerMode: WandPointerMode.ALWAYS_ON };
  const frame = {
    source: DetectionSource.MEDIAPIPE_21,
    smoothX: 0.5,
    smoothY: 0.5,
    palmSpan: 0.18,
    fingerCount: 1,
    pinchRatio: 0.8,
    isPinched: false,
    isOpenPinch: true,
    pinchDistanceCm: 5.5,
    staticPose: null,
    airPushDetected: false,
    speed: 0.1,
    indexTipX: 0.5,
    indexTipY: 0.45,
    indexMcpX: 0.5,
    indexMcpY: 0.56,
    indexStraightnessCos: 0.96,
    indexReachRatio: 1.25,
    isOnlyIndexExtended: true,
    isOpenPalmNeutral: false,
  };
  processor.processHandFrame(frame, settings, 850);
  processor.processHandFrame(frame, settings, 1000);
  assert.equal(processor.isWandCursorActive(), true);
  assert.ok(processor.buildTelemetrySnapshot().pointerPosition !== null);

  processor.updateWandMode(WandPointerMode.OFF);
  const snap = processor.buildTelemetrySnapshot();
  assert.equal(processor.isWandCursorActive(), false);
  assert.equal(snap.wandMode, WandPointerMode.OFF);
  assert.equal(snap.isWandActive, false);
  assert.equal(snap.pointerPosition, null);
});


