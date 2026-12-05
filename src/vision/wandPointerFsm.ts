import { type NormalizedPoint, WandPointerMode } from '../model/gestureModels';
import { OneEuroFilter } from './oneEuroFilter';

export type WandDragPhase = 'start' | 'move' | 'end';

export interface WandDragEvent {
  phase: WandDragPhase;
  position: NormalizedPoint;
}

export interface WandPointerInput {
  indexTipX: number;
  indexTipY: number;
  indexMcpX: number;
  indexMcpY: number;
  middleMcpX?: number;
  middleMcpY?: number;
  indexStraightnessCos: number;
  indexReachRatio: number;
  isOnlyIndexExtended: boolean;
  isTwoFingerWand?: boolean;
  isTwoFingerSympathetic?: boolean;
  twoFingerSpreadCos?: number;
  twoFingerSpreadRatio?: number;
  isOpenPalmNeutral: boolean;
  palmVelocity: number;
  frameAspectRatio?: number;
  viewportAspectRatio?: number;
}

export interface WandPointerOutput {
  isActive: boolean;
  isCursorVisible: boolean;
  cursorPosition: NormalizedPoint | null;
  isClickLocked: boolean;
  isDragging: boolean;
  clickTriggeredAt: NormalizedPoint | null;
  dragEvent: WandDragEvent | null;
  entryProgress: number;
  exitProgress: number;
  curlProgress: number;
  justExited: boolean;
}

export enum WandPointerState {
  INACTIVE = 'INACTIVE',
  AIMING_ARMED = 'AIMING_ARMED',
  TWO_FINGER_PENDING = 'TWO_FINGER_PENDING',
  DRAGGING = 'DRAGGING',
}

export interface AdaptiveRoiBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export const ENTRY_HOLD_MS = 280;
const ENTRY_ALWAYS_ON_SETTLE_MS = 90;
const ENTRY_MAX_PALM_VEL = 0.9;
const ENTRY_DRIFT_RADIUS = 0.13;

export const WAND_INACTIVITY_EXIT_MS = 1000;
const EXIT_PALM_HOLD_MS = 380;
const HAND_MISSING_EXIT_MS = 600;

const ROI_CENTER_X = 0.5;
const ROI_CENTER_Y = 0.48;
const BASE_ROI_SPAN = 0.58;
const CURSOR_DEADZONE_NORM = 0.0005;

export const TOGETHER_MAX_COS = 0.956;
export const TOGETHER_MAX_RATIO = 1.62;
export const V_SPREAD_MAX_COS = 0.942;
export const V_SPREAD_MIN_RATIO = 1.82;

export const TWO_FINGER_CLICK_DWELL_MS = 115;
export const V_SPREAD_CONFIRM_MS = 24;
const PENDING_LOST_POSE_ABORT_MS = 90;
const PENDING_STALL_TIMEOUT_MS = 260;
const MIN_CLICK_COOLDOWN_MS = 150;
const POST_CLICK_FREEZE_MS = 220;

const DRAG_SINGLE_INDEX_RELEASE_MS = 45;
const DRAG_TOGETHER_RELEASE_MS = 75;
const DRAG_PALM_RELEASE_MS = 45;
const DRAG_LOST_POSE_GRACE_MS = 160;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/**
 * Computes an orientation-aware normalized ROI inside the camera frame so physical
 * wrist movement stays balanced in both portrait and landscape orientations.
 */
export function computeAdaptiveRoi(
  frameAspectRatio = 4 / 3,
  viewportAspectRatio = frameAspectRatio,
): AdaptiveRoiBounds {
  const safeFrameA = clamp(
    Number.isFinite(frameAspectRatio) && frameAspectRatio > 0 ? frameAspectRatio : 4 / 3,
    0.55,
    1.85,
  );
  const safeViewA = clamp(
    Number.isFinite(viewportAspectRatio) && viewportAspectRatio > 0 ? viewportAspectRatio : safeFrameA,
    0.45,
    2.25,
  );
  const viewBoost = Math.pow(clamp(safeViewA / safeFrameA, 0.72, 1.38), 0.14);
  const sqrtFrame = Math.sqrt(safeFrameA);

  const spanX = clamp((BASE_ROI_SPAN / sqrtFrame) / viewBoost, 0.42, 0.68);
  const spanY = clamp(BASE_ROI_SPAN * sqrtFrame, 0.44, 0.68);

  const minX = clamp(ROI_CENTER_X - spanX * 0.5, 0.08, 0.45);
  const maxX = clamp(ROI_CENTER_X + spanX * 0.5, 0.55, 0.92);
  const minY = clamp(ROI_CENTER_Y - spanY * 0.5, 0.08, 0.45);
  const maxY = clamp(ROI_CENTER_Y + spanY * 0.5, 0.55, 0.92);

  return { minX, maxX, minY, maxY };
}

export function mapCameraPointToScreen(
  rawX: number,
  rawY: number,
  frameAspectRatio = 4 / 3,
  viewportAspectRatio = frameAspectRatio,
): NormalizedPoint {
  const roi = computeAdaptiveRoi(frameAspectRatio, viewportAspectRatio);
  const nx = clamp((rawX - roi.minX) / Math.max(0.1, roi.maxX - roi.minX), 0, 1);
  const ny = clamp((rawY - roi.minY) / Math.max(0.1, roi.maxY - roi.minY), 0, 1);
  return {
    x: clamp(0.015 + nx * 0.97, 0.01, 0.99),
    y: clamp(0.015 + ny * 0.97, 0.01, 0.99),
  };
}

function emptyOutput(justExited = false, dragEvent: WandDragEvent | null = null): WandPointerOutput {
  return {
    isActive: false,
    isCursorVisible: false,
    cursorPosition: null,
    isClickLocked: false,
    isDragging: false,
    clickTriggeredAt: null,
    dragEvent,
    entryProgress: 0,
    exitProgress: 0,
    curlProgress: 0,
    justExited,
  };
}

export class WandPointerFsm {
  private readonly cursorXFilter = new OneEuroFilter(1.9, 14.0, 1.5);
  private readonly cursorYFilter = new OneEuroFilter(1.9, 14.0, 1.5);
  private readonly dragMcpXFilter = new OneEuroFilter(2.1, 15.0, 1.5);
  private readonly dragMcpYFilter = new OneEuroFilter(2.1, 15.0, 1.5);

  private _state: WandPointerState = WandPointerState.INACTIVE;
  private handSeenSinceMs = 0;
  private handMissingSinceMs = 0;
  private nonWandSinceMs = 0;

  private entryHoldStartMs = 0;
  private entryAnchorX = 0;
  private entryAnchorY = 0;

  private exitPalmHoldStartMs = 0;
  private twoFingerDownAtMs = 0;
  private vSpreadSinceMs = 0;
  private seenVSpreadInPending = false;
  private pendingLostPoseSinceMs = 0;

  private dragSingleIndexReleaseSinceMs = 0;
  private dragTogetherReleaseSinceMs = 0;
  private dragOpenPalmReleaseSinceMs = 0;
  private dragLostPoseSinceMs = 0;
  private lastClickAtMs = -1_000_000;

  private hasCursor = false;
  private currentCursorX = 0.5;
  private currentCursorY = 0.5;
  private lockedCursorX = 0.5;
  private lockedCursorY = 0.5;
  private delayedAnchorX = 0.5;
  private delayedAnchorY = 0.5;
  private delayedAnchorAtMs = 0;
  private dragMcpOriginX = 0.5;
  private dragMcpOriginY = 0.5;
  private armedForNextClick = false;

  get state(): WandPointerState {
    return this._state;
  }

  reset(): void {
    this._state = WandPointerState.INACTIVE;
    this.handSeenSinceMs = 0;
    this.handMissingSinceMs = 0;
    this.nonWandSinceMs = 0;
    this.entryHoldStartMs = 0;
    this.exitPalmHoldStartMs = 0;
    this.twoFingerDownAtMs = 0;
    this.vSpreadSinceMs = 0;
    this.seenVSpreadInPending = false;
    this.pendingLostPoseSinceMs = 0;
    this.dragSingleIndexReleaseSinceMs = 0;
    this.dragTogetherReleaseSinceMs = 0;
    this.dragOpenPalmReleaseSinceMs = 0;
    this.dragLostPoseSinceMs = 0;
    this.delayedAnchorAtMs = 0;
    this.hasCursor = false;
    this.armedForNextClick = false;
    this.cursorXFilter.reset();
    this.cursorYFilter.reset();
    this.dragMcpXFilter.reset();
    this.dragMcpYFilter.reset();
  }

  onHandMissed(mode: WandPointerMode, nowMs: number): WandPointerOutput {
    if (mode === WandPointerMode.OFF) {
      const wasActive = this._state !== WandPointerState.INACTIVE;
      const pendingDragEnd =
        this._state === WandPointerState.DRAGGING
          ? { phase: 'end' as const, position: { x: this.currentCursorX, y: this.currentCursorY } }
          : null;
      this.reset();
      return emptyOutput(wasActive, pendingDragEnd);
    }

    if (this.handMissingSinceMs === 0) {
      this.handMissingSinceMs = nowMs;
    }
    const missingMs = Math.max(0, nowMs - this.handMissingSinceMs);
    const inactivityExpired =
      mode === WandPointerMode.AUTO_WAND &&
      this._state !== WandPointerState.INACTIVE &&
      this.nonWandSinceMs > 0 &&
      nowMs - this.nonWandSinceMs >= WAND_INACTIVITY_EXIT_MS;

    this.entryHoldStartMs = 0;
    this.exitPalmHoldStartMs = 0;

    if (missingMs >= HAND_MISSING_EXIT_MS || inactivityExpired) {
      const wasActive = this._state !== WandPointerState.INACTIVE;
      const pendingDragEnd =
        this._state === WandPointerState.DRAGGING
          ? { phase: 'end' as const, position: { x: this.currentCursorX, y: this.currentCursorY } }
          : null;
      this.reset();
      return emptyOutput(wasActive, pendingDragEnd);
    }

    if (this._state !== WandPointerState.INACTIVE && this.hasCursor) {
      return {
        isActive: true,
        isCursorVisible: true,
        cursorPosition: { x: this.currentCursorX, y: this.currentCursorY },
        isClickLocked: this._state === WandPointerState.TWO_FINGER_PENDING,
        isDragging: this._state === WandPointerState.DRAGGING,
        clickTriggeredAt: null,
        dragEvent: null,
        entryProgress: 1,
        exitProgress:
          mode === WandPointerMode.AUTO_WAND && this.nonWandSinceMs > 0
            ? clamp((nowMs - this.nonWandSinceMs) / WAND_INACTIVITY_EXIT_MS, 0, 1)
            : 0,
        curlProgress: this._state === WandPointerState.DRAGGING ? 1 : 0,
        justExited: false,
      };
    }

    return emptyOutput(false);
  }

  update(input: WandPointerInput, mode: WandPointerMode, nowMs: number): WandPointerOutput {
    if (mode === WandPointerMode.OFF) {
      const wasActive = this._state !== WandPointerState.INACTIVE;
      const pendingDragEnd =
        this._state === WandPointerState.DRAGGING
          ? { phase: 'end' as const, position: { x: this.currentCursorX, y: this.currentCursorY } }
          : null;
      this.reset();
      return emptyOutput(wasActive, pendingDragEnd);
    }

    const frameAspect = input.frameAspectRatio ?? 4 / 3;
    const viewAspect = input.viewportAspectRatio ?? frameAspect;

    this.handMissingSinceMs = 0;
    if (this.handSeenSinceMs === 0) {
      this.handSeenSinceMs = nowMs;
    }

    if (this._state === WandPointerState.INACTIVE) {
      this.nonWandSinceMs = 0;
      if (mode === WandPointerMode.ALWAYS_ON) {
        if (nowMs - this.handSeenSinceMs >= ENTRY_ALWAYS_ON_SETTLE_MS) {
          this.enterActiveMode(
            input,
            nowMs,
            input.isOnlyIndexExtended,
            frameAspect,
            viewAspect,
          );
        } else {
          return emptyOutput(false);
        }
      } else {
        if (input.isOnlyIndexExtended && input.palmVelocity < ENTRY_MAX_PALM_VEL) {
          if (this.entryHoldStartMs === 0) {
            this.entryHoldStartMs = nowMs;
            this.entryAnchorX = input.indexMcpX;
            this.entryAnchorY = input.indexMcpY;
            return { ...emptyOutput(false), entryProgress: 0.02 };
          }
          const drift = Math.hypot(
            input.indexMcpX - this.entryAnchorX,
            input.indexMcpY - this.entryAnchorY,
          );
          if (drift > ENTRY_DRIFT_RADIUS) {
            this.entryHoldStartMs = nowMs;
            this.entryAnchorX = input.indexMcpX;
            this.entryAnchorY = input.indexMcpY;
            return { ...emptyOutput(false), entryProgress: 0.02 };
          }
          const heldMs = nowMs - this.entryHoldStartMs;
          const progress = clamp(heldMs / ENTRY_HOLD_MS, 0, 1);
          if (heldMs < ENTRY_HOLD_MS) {
            return { ...emptyOutput(false), entryProgress: progress };
          }
          this.enterActiveMode(input, nowMs, true, frameAspect, viewAspect);
        } else {
          this.entryHoldStartMs = 0;
          return emptyOutput(false);
        }
      }
    }

    const twoFinger = Boolean(input.isTwoFingerWand);
    const twoFingerSymp = Boolean(input.isTwoFingerSympathetic);
    const spreadCos = input.twoFingerSpreadCos ?? 1;
    const spreadRatio = input.twoFingerSpreadRatio ?? 1;

    const isVSpread =
      !input.isOpenPalmNeutral &&
      (twoFinger || twoFingerSymp) &&
      (spreadCos <= V_SPREAD_MAX_COS || spreadRatio >= V_SPREAD_MIN_RATIO);
    const isTogether =
      !input.isOpenPalmNeutral &&
      twoFinger &&
      !isVSpread &&
      spreadCos >= TOGETHER_MAX_COS &&
      spreadRatio <= TOGETHER_MAX_RATIO;

    // Active state: in AUTO_WAND, exit on deliberate open palm (380ms) OR 1s without Wand finger posture
    let exitProgress = 0;
    if (mode === WandPointerMode.AUTO_WAND) {
      if (input.isOpenPalmNeutral) {
        if (this.exitPalmHoldStartMs === 0) {
          this.exitPalmHoldStartMs = nowMs;
        }
        const heldMs = nowMs - this.exitPalmHoldStartMs;
        exitProgress = clamp(heldMs / EXIT_PALM_HOLD_MS, 0, 1);
        if (heldMs >= EXIT_PALM_HOLD_MS) {
          const pendingDragEnd =
            this._state === WandPointerState.DRAGGING
              ? { phase: 'end' as const, position: { x: this.currentCursorX, y: this.currentCursorY } }
              : null;
          this.reset();
          return emptyOutput(true, pendingDragEnd);
        }
      } else {
        this.exitPalmHoldStartMs = 0;
      }

      const isWandPosturePresent =
        input.isOnlyIndexExtended ||
        twoFinger ||
        (this._state === WandPointerState.DRAGGING && twoFingerSymp);

      if (isWandPosturePresent) {
        this.nonWandSinceMs = 0;
      } else {
        if (this.nonWandSinceMs === 0) {
          this.nonWandSinceMs = nowMs;
        }
        const inactiveMs = Math.max(0, nowMs - this.nonWandSinceMs);
        exitProgress = Math.max(exitProgress, clamp(inactiveMs / WAND_INACTIVITY_EXIT_MS, 0, 1));
        if (inactiveMs >= WAND_INACTIVITY_EXIT_MS) {
          const pendingDragEnd =
            this._state === WandPointerState.DRAGGING
              ? { phase: 'end' as const, position: { x: this.currentCursorX, y: this.currentCursorY } }
              : null;
          this.reset();
          return emptyOutput(true, pendingDragEnd);
        }
      }
    } else {
      this.exitPalmHoldStartMs = 0;
      this.nonWandSinceMs = 0;
    }

    const mapped = mapCameraPointToScreen(
      input.indexTipX,
      input.indexTipY,
      frameAspect,
      viewAspect,
    );
    const smoothX = clamp(this.cursorXFilter.filter(mapped.x, nowMs), 0.01, 0.99);
    const smoothY = clamp(this.cursorYFilter.filter(mapped.y, nowMs), 0.01, 0.99);

    const anchorX = (input.indexMcpX + (input.middleMcpX ?? input.indexMcpX)) * 0.5;
    const anchorY = (input.indexMcpY + (input.middleMcpY ?? input.indexMcpY)) * 0.5;

    let clickedPoint: NormalizedPoint | null = null;
    let dragEvent: WandDragEvent | null = null;
    let actionProgress = 0;

    switch (this._state) {
      case WandPointerState.AIMING_ARMED: {
        if (
          !this.armedForNextClick &&
          input.isOnlyIndexExtended &&
          nowMs - this.lastClickAtMs >= MIN_CLICK_COOLDOWN_MS
        ) {
          this.armedForNextClick = true;
        }

        if (
          this.armedForNextClick &&
          twoFinger &&
          !input.isOpenPalmNeutral &&
          nowMs - this.lastClickAtMs >= MIN_CLICK_COOLDOWN_MS
        ) {
          if (nowMs - this.delayedAnchorAtMs <= 130 && this.delayedAnchorAtMs > 0) {
            this.lockedCursorX = this.delayedAnchorX;
            this.lockedCursorY = this.delayedAnchorY;
          } else {
            this.lockedCursorX = this.currentCursorX;
            this.lockedCursorY = this.currentCursorY;
          }
          this.currentCursorX = this.lockedCursorX;
          this.currentCursorY = this.lockedCursorY;
          this.twoFingerDownAtMs = nowMs;
          this.vSpreadSinceMs = isVSpread ? nowMs : 0;
          this.seenVSpreadInPending = isVSpread;
          this.pendingLostPoseSinceMs = 0;
          this._state = WandPointerState.TWO_FINGER_PENDING;
          actionProgress = isVSpread ? 0.35 : 0.05;
        } else if (input.isOnlyIndexExtended) {
          this.updateCursorSmoothly(smoothX, smoothY);
          this.lockedCursorX = this.currentCursorX;
          this.lockedCursorY = this.currentCursorY;
          if (this.delayedAnchorAtMs === 0 || nowMs - this.delayedAnchorAtMs >= 55) {
            this.delayedAnchorX = this.currentCursorX;
            this.delayedAnchorY = this.currentCursorY;
            this.delayedAnchorAtMs = nowMs;
          }
        } else if (
          !this.armedForNextClick &&
          twoFinger &&
          nowMs - this.lastClickAtMs <= POST_CLICK_FREEZE_MS
        ) {
          // Keep cursor rock-steady briefly after click while lowering the middle finger
          this.currentCursorX = this.lockedCursorX;
          this.currentCursorY = this.lockedCursorY;
        }
        break;
      }

      case WandPointerState.TWO_FINGER_PENDING: {
        this.currentCursorX = this.lockedCursorX;
        this.currentCursorY = this.lockedCursorY;
        const heldMs = Math.max(0, nowMs - this.twoFingerDownAtMs);

        if (isVSpread) {
          if (this.vSpreadSinceMs === 0) {
            this.vSpreadSinceMs = nowMs;
          }
          this.seenVSpreadInPending = true;
        } else {
          this.vSpreadSinceMs = 0;
        }

        if (twoFinger || twoFingerSymp || input.isOnlyIndexExtended) {
          this.pendingLostPoseSinceMs = 0;
        }

        if (input.isOpenPalmNeutral) {
          this.armedForNextClick = false;
          this.lastClickAtMs = nowMs;
          this._state = WandPointerState.AIMING_ARMED;
          this.resetFiltersTo(this.lockedCursorX, this.lockedCursorY, nowMs);
        } else if (
          isVSpread &&
          this.vSpreadSinceMs > 0 &&
          nowMs - this.vSpreadSinceMs >= V_SPREAD_CONFIRM_MS
        ) {
          // Opened into V -> Hold & Drag starting cleanly at lockedCursor!
          this._state = WandPointerState.DRAGGING;
          this.dragSingleIndexReleaseSinceMs = 0;
          this.dragTogetherReleaseSinceMs = 0;
          this.dragOpenPalmReleaseSinceMs = 0;
          this.dragLostPoseSinceMs = 0;
          this.dragMcpOriginX = anchorX;
          this.dragMcpOriginY = anchorY;
          this.dragMcpXFilter.reset();
          this.dragMcpYFilter.reset();
          this.dragMcpXFilter.filter(anchorX, nowMs);
          this.dragMcpYFilter.filter(anchorY, nowMs);
          this.currentCursorX = this.lockedCursorX;
          this.currentCursorY = this.lockedCursorY;
          dragEvent = {
            phase: 'start',
            position: { x: this.lockedCursorX, y: this.lockedCursorY },
          };
          actionProgress = 1;
        } else if (!twoFinger && input.isOnlyIndexExtended && !this.seenVSpreadInPending) {
          // Quick middle-finger lift + drop right back to single index -> Fast Click!
          clickedPoint = { x: this.lockedCursorX, y: this.lockedCursorY };
          this.lastClickAtMs = nowMs;
          this.armedForNextClick = true;
          this._state = WandPointerState.AIMING_ARMED;
          this.delayedAnchorX = this.lockedCursorX;
          this.delayedAnchorY = this.lockedCursorY;
          this.delayedAnchorAtMs = nowMs;
          this.resetFiltersTo(this.lockedCursorX, this.lockedCursorY, nowMs);
        } else if (
          !isVSpread &&
          isTogether &&
          !this.seenVSpreadInPending &&
          heldMs >= TWO_FINGER_CLICK_DWELL_MS
        ) {
          // Sustained two fingers stuck together -> Fast Click (latched so no repeat click)!
          clickedPoint = { x: this.lockedCursorX, y: this.lockedCursorY };
          this.lastClickAtMs = nowMs;
          this.armedForNextClick = false;
          this._state = WandPointerState.AIMING_ARMED;
          this.delayedAnchorX = this.lockedCursorX;
          this.delayedAnchorY = this.lockedCursorY;
          this.delayedAnchorAtMs = nowMs;
          this.resetFiltersTo(this.lockedCursorX, this.lockedCursorY, nowMs);
        } else if (input.isOnlyIndexExtended && this.seenVSpreadInPending) {
          // Aborted partial V back to 1 finger before drag confirmed -> resume aiming cleanly
          this.armedForNextClick = true;
          this.lastClickAtMs = nowMs;
          this._state = WandPointerState.AIMING_ARMED;
          this.resetFiltersTo(this.lockedCursorX, this.lockedCursorY, nowMs);
        } else if (!twoFinger && !twoFingerSymp && !input.isOnlyIndexExtended) {
          if (this.pendingLostPoseSinceMs === 0) {
            this.pendingLostPoseSinceMs = nowMs;
          } else if (nowMs - this.pendingLostPoseSinceMs >= PENDING_LOST_POSE_ABORT_MS) {
            this.armedForNextClick = false;
            this._state = WandPointerState.AIMING_ARMED;
            this.resetFiltersTo(this.lockedCursorX, this.lockedCursorY, nowMs);
          }
        } else if (!isVSpread && heldMs >= PENDING_STALL_TIMEOUT_MS) {
          this.armedForNextClick = false;
          this._state = WandPointerState.AIMING_ARMED;
          this.resetFiltersTo(this.lockedCursorX, this.lockedCursorY, nowMs);
        } else {
          actionProgress =
            isVSpread && this.vSpreadSinceMs > 0
              ? clamp((nowMs - this.vSpreadSinceMs) / V_SPREAD_CONFIRM_MS, 0.35, 0.98)
              : clamp(heldMs / TWO_FINGER_CLICK_DWELL_MS, 0.08, 0.98);
        }
        break;
      }

      case WandPointerState.DRAGGING: {
        actionProgress = 1;
        let shouldEndDrag = false;

        if (input.isOpenPalmNeutral) {
          if (this.dragOpenPalmReleaseSinceMs === 0) {
            this.dragOpenPalmReleaseSinceMs = nowMs;
          } else if (nowMs - this.dragOpenPalmReleaseSinceMs >= DRAG_PALM_RELEASE_MS) {
            shouldEndDrag = true;
          }
        } else {
          this.dragOpenPalmReleaseSinceMs = 0;
        }

        if (input.isOnlyIndexExtended) {
          if (this.dragSingleIndexReleaseSinceMs === 0) {
            this.dragSingleIndexReleaseSinceMs = nowMs;
          } else if (nowMs - this.dragSingleIndexReleaseSinceMs >= DRAG_SINGLE_INDEX_RELEASE_MS) {
            shouldEndDrag = true;
          }
        } else {
          this.dragSingleIndexReleaseSinceMs = 0;
        }

        if (isTogether && !isVSpread) {
          if (this.dragTogetherReleaseSinceMs === 0) {
            this.dragTogetherReleaseSinceMs = nowMs;
          } else if (nowMs - this.dragTogetherReleaseSinceMs >= DRAG_TOGETHER_RELEASE_MS) {
            shouldEndDrag = true;
          }
        } else {
          this.dragTogetherReleaseSinceMs = 0;
        }

        const hasVOrTwoDragPose =
          isVSpread || ((twoFinger || twoFingerSymp) && !isTogether && !input.isOpenPalmNeutral);
        if (
          !hasVOrTwoDragPose &&
          !input.isOnlyIndexExtended &&
          !isTogether &&
          !input.isOpenPalmNeutral
        ) {
          if (this.dragLostPoseSinceMs === 0) {
            this.dragLostPoseSinceMs = nowMs;
          } else if (nowMs - this.dragLostPoseSinceMs >= DRAG_LOST_POSE_GRACE_MS) {
            shouldEndDrag = true;
          }
        } else {
          this.dragLostPoseSinceMs = 0;
        }

        if (shouldEndDrag) {
          dragEvent = {
            phase: 'end',
            position: { x: this.currentCursorX, y: this.currentCursorY },
          };
          this.dragSingleIndexReleaseSinceMs = 0;
          this.dragTogetherReleaseSinceMs = 0;
          this.dragOpenPalmReleaseSinceMs = 0;
          this.dragLostPoseSinceMs = 0;
          this.lastClickAtMs = nowMs;
          this.armedForNextClick = false;
          this.lockedCursorX = this.currentCursorX;
          this.lockedCursorY = this.currentCursorY;
          this.delayedAnchorX = this.currentCursorX;
          this.delayedAnchorY = this.currentCursorY;
          this.delayedAnchorAtMs = nowMs;
          this._state = WandPointerState.AIMING_ARMED;
          this.resetFiltersTo(this.currentCursorX, this.currentCursorY, nowMs);
        } else {
          const smoothAnchorX = this.dragMcpXFilter.filter(anchorX, nowMs);
          const smoothAnchorY = this.dragMcpYFilter.filter(anchorY, nowMs);
          const nextPos = this.computeDraggedCursor(
            smoothAnchorX,
            smoothAnchorY,
            frameAspect,
            viewAspect,
          );
          this.currentCursorX = nextPos.x;
          this.currentCursorY = nextPos.y;
          dragEvent = {
            phase: 'move',
            position: { x: this.currentCursorX, y: this.currentCursorY },
          };
        }
        break;
      }

      case WandPointerState.INACTIVE:
        break;
    }

    return {
      isActive: true,
      isCursorVisible: this.hasCursor,
      cursorPosition: { x: this.currentCursorX, y: this.currentCursorY },
      isClickLocked: this._state === WandPointerState.TWO_FINGER_PENDING,
      isDragging: this._state === WandPointerState.DRAGGING,
      clickTriggeredAt: clickedPoint,
      dragEvent,
      entryProgress: 1,
      exitProgress,
      curlProgress: actionProgress,
      justExited: false,
    };
  }

  private computeDraggedCursor(
    smoothAnchorX: number,
    smoothAnchorY: number,
    frameAspect: number,
    viewAspect: number,
  ): NormalizedPoint {
    const roi = computeAdaptiveRoi(frameAspect, viewAspect);
    const scaleX = 0.97 / Math.max(0.1, roi.maxX - roi.minX);
    const scaleY = 0.97 / Math.max(0.1, roi.maxY - roi.minY);
    const dx = (smoothAnchorX - this.dragMcpOriginX) * scaleX;
    const dy = (smoothAnchorY - this.dragMcpOriginY) * scaleY;
    return {
      x: clamp(this.lockedCursorX + dx, 0.01, 0.99),
      y: clamp(this.lockedCursorY + dy, 0.01, 0.99),
    };
  }

  private resetFiltersTo(x: number, y: number, nowMs: number): void {
    this.cursorXFilter.reset();
    this.cursorYFilter.reset();
    this.cursorXFilter.filter(x, nowMs);
    this.cursorYFilter.filter(y, nowMs);
  }

  private enterActiveMode(
    input: WandPointerInput,
    nowMs: number,
    preArmed: boolean,
    frameAspect: number,
    viewAspect: number,
  ): void {
    this.nonWandSinceMs = 0;
    this.entryHoldStartMs = 0;
    this.exitPalmHoldStartMs = 0;
    this.twoFingerDownAtMs = 0;
    this.vSpreadSinceMs = 0;
    this.seenVSpreadInPending = false;
    this.pendingLostPoseSinceMs = 0;
    this.dragSingleIndexReleaseSinceMs = 0;
    this.dragTogetherReleaseSinceMs = 0;
    this.dragOpenPalmReleaseSinceMs = 0;
    this.dragLostPoseSinceMs = 0;
    this.cursorXFilter.reset();
    this.cursorYFilter.reset();
    this.dragMcpXFilter.reset();
    this.dragMcpYFilter.reset();
    const mapped = mapCameraPointToScreen(
      input.indexTipX,
      input.indexTipY,
      frameAspect,
      viewAspect,
    );
    const fx = clamp(this.cursorXFilter.filter(mapped.x, nowMs), 0.01, 0.99);
    const fy = clamp(this.cursorYFilter.filter(mapped.y, nowMs), 0.01, 0.99);
    this.currentCursorX = fx;
    this.currentCursorY = fy;
    this.lockedCursorX = fx;
    this.lockedCursorY = fy;
    this.delayedAnchorX = fx;
    this.delayedAnchorY = fy;
    this.delayedAnchorAtMs = nowMs;
    this.hasCursor = true;
    this.armedForNextClick = preArmed;
    this._state = WandPointerState.AIMING_ARMED;
  }

  private updateCursorSmoothly(smoothX: number, smoothY: number): void {
    if (!this.hasCursor) {
      this.currentCursorX = smoothX;
      this.currentCursorY = smoothY;
      this.hasCursor = true;
      return;
    }
    if (
      Math.hypot(smoothX - this.currentCursorX, smoothY - this.currentCursorY) >=
      CURSOR_DEADZONE_NORM
    ) {
      this.currentCursorX = smoothX;
      this.currentCursorY = smoothY;
    }
  }
}
