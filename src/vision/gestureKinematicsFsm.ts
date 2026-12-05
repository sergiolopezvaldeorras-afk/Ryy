import { GestureType } from '../model/gestureModels';

export enum FsmState {
  IDLE = 'IDLE',
  TRACKING = 'TRACKING',
  REFRACTORY_RETURN = 'REFRACTORY_RETURN',
}

export interface KinematicsSample {
  timeMs: number;
  x: number;
  y: number;
}

export interface KinematicsOutput {
  detectedGesture: GestureType | null;
  confidence: number;
  holdProgress: number;
  peakVelocity: number;
  state: FsmState;
}

/**
 * Kinematic 4-state finite state machine for hand/wrist gesture detection.
 * Features:
 * - Monotonic 3+ sample path straightness check & 120..440ms swipe window
 * - Scale-normalized displacement & velocity (adapts to user distance from camera)
 * - Return-stroke suppression (780ms refractory blocks opposite rebound gesture)
 * - Optional raised palm hold progress tracking
 */
export class GestureKinematicsFsm {
  private readonly history: KinematicsSample[] = [];
  private state: FsmState = FsmState.IDLE;
  private lastTriggeredSwipe: GestureType | null = null;
  private refractoryUntilMs = 0;

  private holdAnchorX = 0;
  private holdAnchorY = 0;
  private holdStartMs = 0;
  private holdFired = false;
  private hasHoldAnchor = false;

  update(params: {
    x: number;
    y: number;
    shoulderY: number;
    bodyScale: number;
    sensitivity: number;
    holdDurationMs: number;
    nowMs: number;
    allowSwipes?: boolean;
    allowVerticalSwipes?: boolean;
    allowHold?: boolean;
  }): KinematicsOutput {
    const {
      x,
      y,
      shoulderY,
      bodyScale,
      sensitivity,
      holdDurationMs,
      nowMs,
      allowSwipes = true,
      allowVerticalSwipes = true,
      allowHold = true,
    } = params;

    if (this.state === FsmState.REFRACTORY_RETURN && nowMs >= this.refractoryUntilMs) {
      this.state = FsmState.TRACKING;
      this.lastTriggeredSwipe = null;
    }

    if (!allowSwipes) {
      this.history.length = 0;
    } else {
      this.history.push({ timeMs: nowMs, x, y });
      while (this.history.length > 0 && nowMs - this.history[0].timeMs > 440) {
        this.history.shift();
      }
    }

    if (this.state === FsmState.IDLE) {
      this.state = FsmState.TRACKING;
    }

    const safeScale = Math.min(0.62, Math.max(0.20, bodyScale));
    const scaleFactor = safeScale / 0.35;

    const baseDisp = (0.30 - sensitivity * 0.10) * scaleFactor;
    const minPeakVelocity = (0.72 - sensitivity * 0.22) * scaleFactor;

    let peakVel = 0;
    if (this.history.length >= 2) {
      const prev = this.history[this.history.length - 2];
      const curr = this.history[this.history.length - 1];
      const dtSec = Math.max(0.016, (curr.timeMs - prev.timeMs) / 1000);
      peakVel = Math.hypot(curr.x - prev.x, curr.y - prev.y) / dtSec;
    }

    const spanMs =
      this.history.length >= 2
        ? this.history[this.history.length - 1].timeMs - this.history[0].timeMs
        : 0;

    if (allowSwipes && this.history.length >= 3 && spanMs >= 120 && spanMs <= 440) {
      const start = this.history[0];
      const end = this.history[this.history.length - 1];
      const dtMs = end.timeMs - start.timeMs;
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);
      const netDist = Math.hypot(dx, dy);
      const avgVel = netDist / (dtMs / 1000);

      let pathLen = 0;
      for (let i = 1; i < this.history.length; i++) {
        pathLen += Math.hypot(
          this.history[i].x - this.history[i - 1].x,
          this.history[i].y - this.history[i - 1].y,
        );
      }
      const pathStraightEnough = netDist > 0.01 && pathLen <= netDist * 1.35;

      let candidateSwipe: GestureType | null = null;
      if (pathStraightEnough) {
        if (absDx > baseDisp && absDx > absDy * 1.65 && avgVel > minPeakVelocity) {
          candidateSwipe = dx > 0 ? GestureType.SWIPE_RIGHT : GestureType.SWIPE_LEFT;
        } else if (
          allowVerticalSwipes &&
          absDy > baseDisp &&
          absDy > absDx * 1.65 &&
          avgVel > minPeakVelocity
        ) {
          candidateSwipe = dy < 0 ? GestureType.SWIPE_UP : GestureType.SWIPE_DOWN;
        }
      }

      if (candidateSwipe !== null) {
        const isOppositeReturn =
          this.state === FsmState.REFRACTORY_RETURN &&
          this.isOpposite(candidateSwipe, this.lastTriggeredSwipe);

        if (!isOppositeReturn) {
          this.history.length = 0;
          this.resetHold();
          this.state = FsmState.REFRACTORY_RETURN;
          this.lastTriggeredSwipe = candidateSwipe;
          this.refractoryUntilMs = nowMs + 780;
          const conf = Math.min(0.99, 0.72 + (avgVel / (minPeakVelocity * 2.5)) * 0.25);
          return {
            detectedGesture: candidateSwipe,
            confidence: conf,
            holdProgress: 0,
            peakVelocity: avgVel,
            state: this.state,
          };
        } else {
          this.history.length = 0;
        }
      }
    }

    if (
      this.state === FsmState.REFRACTORY_RETURN &&
      peakVel < 0.12 &&
      nowMs >= this.refractoryUntilMs - 240
    ) {
      this.state = FsmState.TRACKING;
      this.lastTriggeredSwipe = null;
    }

    if (!allowHold) {
      this.resetHold();
      return {
        detectedGesture: null,
        confidence: 0,
        holdProgress: 0,
        peakVelocity: peakVel,
        state: this.state,
      };
    }

    const isRaised = y < Math.min(0.84, shoulderY + 0.12);
    if (!isRaised || this.state === FsmState.REFRACTORY_RETURN) {
      this.resetHold();
      return {
        detectedGesture: null,
        confidence: 0,
        holdProgress: 0,
        peakVelocity: peakVel,
        state: this.state,
      };
    }

    const holdRadius = 0.06 * scaleFactor;
    if (
      !this.hasHoldAnchor ||
      Math.hypot(x - this.holdAnchorX, y - this.holdAnchorY) > holdRadius
    ) {
      this.holdAnchorX = x;
      this.holdAnchorY = y;
      this.holdStartMs = nowMs;
      this.holdFired = false;
      this.hasHoldAnchor = true;
      return {
        detectedGesture: null,
        confidence: 0,
        holdProgress: 0,
        peakVelocity: peakVel,
        state: this.state,
      };
    }

    const heldMs = nowMs - this.holdStartMs;
    const targetMs = Math.max(300, holdDurationMs);
    const progress = Math.min(1, Math.max(0, heldMs / targetMs));

    if (!this.holdFired && heldMs >= holdDurationMs) {
      this.holdFired = true;
      return {
        detectedGesture: GestureType.PALM_HOLD,
        confidence: 0.95,
        holdProgress: 1,
        peakVelocity: peakVel,
        state: this.state,
      };
    }

    return {
      detectedGesture: null,
      confidence: 0,
      holdProgress: progress,
      peakVelocity: peakVel,
      state: this.state,
    };
  }

  clearSwipeHistory(): void {
    this.history.length = 0;
  }

  reset(): void {
    this.history.length = 0;
    this.state = FsmState.IDLE;
    this.lastTriggeredSwipe = null;
    this.refractoryUntilMs = 0;
    this.resetHold();
  }

  clearHoldOnly(): void {
    this.resetHold();
  }

  private resetHold(): void {
    this.hasHoldAnchor = false;
    this.holdStartMs = 0;
    this.holdFired = false;
  }

  private isOpposite(a: GestureType, b: GestureType | null): boolean {
    switch (a) {
      case GestureType.SWIPE_LEFT:
        return b === GestureType.SWIPE_RIGHT;
      case GestureType.SWIPE_RIGHT:
        return b === GestureType.SWIPE_LEFT;
      case GestureType.SWIPE_UP:
        return b === GestureType.SWIPE_DOWN;
      case GestureType.SWIPE_DOWN:
        return b === GestureType.SWIPE_UP;
      default:
        return false;
    }
  }
}
