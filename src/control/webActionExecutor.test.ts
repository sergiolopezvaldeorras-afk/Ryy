import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceAction, GestureType } from '../model/gestureModels';
import {
  accumulateDragScrollStep,
  computeTouchDragScrollDelta,
  CONTROLLED_PAGES,
  createInitialDeviceControlState,
  mapNormalizedXToCanvas,
  reduceDeviceControlState,
} from './webActionExecutor';

test('WebActionExecutor advances pages on SWIPE_RIGHT (TOUCH_SWIPE_LEFT) and goes back cleanly on SWIPE_LEFT (GLOBAL_BACK)', () => {
  let state = createInitialDeviceControlState();
  assert.equal(state.currentPageIndex, 0);

  state = reduceDeviceControlState(state, DeviceAction.TOUCH_SWIPE_LEFT, GestureType.SWIPE_RIGHT, 100);
  assert.equal(state.currentPageIndex, 1);
  assert.deepEqual(state.historyStack, [0]);
  assert.equal(state.actionCount, 1);

  state = reduceDeviceControlState(state, DeviceAction.TOUCH_SWIPE_LEFT, GestureType.SWIPE_RIGHT, 200);
  assert.equal(state.currentPageIndex, 2);
  assert.deepEqual(state.historyStack, [0, 1]);

  state = reduceDeviceControlState(state, DeviceAction.GLOBAL_BACK, GestureType.SWIPE_LEFT, 300);
  assert.equal(state.currentPageIndex, 1);
  assert.deepEqual(state.historyStack, [0]);

  state = reduceDeviceControlState(state, DeviceAction.GLOBAL_BACK, GestureType.SWIPE_LEFT, 400);
  assert.equal(state.currentPageIndex, 0);
  assert.deepEqual(state.historyStack, []);

  // Wraps around gracefully at end of deck
  for (let i = 0; i < CONTROLLED_PAGES.length; i++) {
    state = reduceDeviceControlState(state, DeviceAction.TOUCH_SWIPE_LEFT, GestureType.SWIPE_RIGHT, 500 + i);
  }
  assert.equal(state.currentPageIndex, 0);
});

test('WebActionExecutor toggles Recents on THREE_FINGERS, closes via GLOBAL_BACK or GLOBAL_HOME, and toggles media playback on FIST_GRAB', () => {
  let state = createInitialDeviceControlState();
  assert.equal(state.isRecentsOpen, false);
  assert.equal(state.isMediaPlaying, true);

  state = reduceDeviceControlState(state, DeviceAction.GLOBAL_RECENTS, GestureType.THREE_FINGERS, 100);
  assert.equal(state.isRecentsOpen, true);

  // GLOBAL_BACK closes recents first
  state = reduceDeviceControlState(state, DeviceAction.GLOBAL_BACK, GestureType.SWIPE_LEFT, 200);
  assert.equal(state.isRecentsOpen, false);

  // Move to page 3, open recents, then PEACE_V (GLOBAL_HOME) closes recents and returns home
  state = reduceDeviceControlState(state, DeviceAction.TOUCH_SWIPE_LEFT, GestureType.SWIPE_RIGHT, 300);
  state = reduceDeviceControlState(state, DeviceAction.TOUCH_SWIPE_LEFT, GestureType.SWIPE_RIGHT, 400);
  state = reduceDeviceControlState(state, DeviceAction.GLOBAL_RECENTS, GestureType.THREE_FINGERS, 500);
  assert.equal(state.currentPageIndex, 2);
  assert.equal(state.isRecentsOpen, true);

  state = reduceDeviceControlState(state, DeviceAction.GLOBAL_HOME, GestureType.PEACE_V, 600);
  assert.equal(state.currentPageIndex, 0);
  assert.equal(state.isRecentsOpen, false);

  // FIST_GRAB toggles media play/pause
  state = reduceDeviceControlState(state, DeviceAction.MEDIA_PLAY_PAUSE, GestureType.FIST_GRAB, 700);
  assert.equal(state.isMediaPlaying, false);
  assert.equal(state.lastActionEffect, 'Vídeo pausado');

  state = reduceDeviceControlState(state, DeviceAction.MEDIA_PLAY_PAUSE, GestureType.FIST_GRAB, 800);
  assert.equal(state.isMediaPlaying, true);
  assert.equal(state.lastActionEffect, 'Vídeo reanudado');
});

test('mapNormalizedXToCanvas avoids double inversion regardless of mirror mode', () => {
  assert.equal(mapNormalizedXToCanvas(0.25, 10, 200), 60);
  assert.equal(mapNormalizedXToCanvas(0.75, 0, 400), 300);
});

test('computeTouchDragScrollDelta mirrors natural touchscreen drag scrolling', () => {
  // Dragging finger upward (negative dy) scrolls content down (positive scrollY)
  assert.deepEqual(computeTouchDragScrollDelta(12, -45), { scrollX: -12, scrollY: 45 });
  assert.deepEqual(computeTouchDragScrollDelta(-20, 30), { scrollX: 20, scrollY: -30 });
});

test('accumulateDragScrollStep preserves fractional scroll remainders across slow drag frames', () => {
  const f1 = accumulateDragScrollStep(0, -0.4, 0, 0);
  assert.equal(f1.scrollStepY, 0);
  assert.ok(Math.abs(f1.nextRemainderY - 0.4) < 1e-6);

  const f2 = accumulateDragScrollStep(0, -0.4, f1.nextRemainderX, f1.nextRemainderY);
  assert.equal(f2.scrollStepY, 0);
  assert.ok(Math.abs(f2.nextRemainderY - 0.8) < 1e-6);

  const f3 = accumulateDragScrollStep(0, -0.4, f2.nextRemainderX, f2.nextRemainderY);
  assert.equal(f3.scrollStepY, 1);
  assert.ok(Math.abs(f3.nextRemainderY - 0.2) < 1e-6);
});
