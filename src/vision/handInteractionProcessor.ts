import {
  type CalibrationSettings,
  createInitialTelemetry,
  DetectionSource,
  type DetectorTelemetry,
  DeviceAction,
  GestureType,
  type NormalizedPoint,
  type NormalizedRect,
  PipelineStage,
  WandPointerMode,
} from '../model/gestureModels';
import { GestureKinematicsFsm, FsmState } from './gestureKinematicsFsm';
import { OneEuroFilter } from './oneEuroFilter';
import {
  type WandDragEvent,
  WandPointerFsm,
  type WandPointerOutput,
  WandPointerState,
} from './wandPointerFsm';

export interface RawGestureDetection {
  gesture: GestureType;
  source: DetectionSource;
  confidence: number;
}

export interface NormalizedHandFrame {
  source: DetectionSource;
  smoothX: number;
  smoothY: number;
  avgZ?: number;
  palmSpan?: number;
  wristAngleDeg?: number;
  wristAngleRad?: number;
  fingerCount: number;
  pinchRatio: number;
  isPinched: boolean;
  isOpenPinch: boolean;
  pinchDistanceCm: number | null;
  hasPinchDistance?: boolean;
  enforcePalmHoldFingerGate?: boolean;
  staticPose?: GestureType | null;
  airPushDetected: boolean;
  pinchConfidence?: number;
  speed?: number;
  indexTipX?: number;
  indexTipY?: number;
  indexMcpX?: number;
  indexMcpY?: number;
  middleMcpX?: number;
  middleMcpY?: number;
  rawIndexTipX?: number;
  rawIndexTipY?: number;
  rawIndexMcpX?: number;
  rawIndexMcpY?: number;
  rawMiddleMcpX?: number;
  rawMiddleMcpY?: number;
  indexStraightnessCos?: number;
  indexReachRatio?: number;
  isOnlyIndexExtended?: boolean;
  isTwoFingerWand?: boolean;
  isTwoFingerSympathetic?: boolean;
  twoFingerSpreadCos?: number;
  twoFingerSpreadRatio?: number;
  isOpenPalmNeutral?: boolean;
}

const HAND_MISSING_FILTER_GRACE_MS = 160;
const ENTRY_SETTLE_MS = 220;
const POSE_TRANSITION_SWIPE_GUARD_MS = 380;
const POSE_MAX_PALM_VELOCITY = 0.45;
const POSE_ANCHOR_RADIUS = 0.085;
const PINCH_TAP_MIN_DWELL_MS = 120;
const PINCH_TAP_MAX_DWELL_MS = 600;

export class HandInteractionProcessor {
  private readonly handXFilter = new OneEuroFilter(1.4, 3.5);
  private readonly handYFilter = new OneEuroFilter(1.4, 3.5);
  private readonly kinematicsFsm = new GestureKinematicsFsm();
  private readonly wandFsm = new WandPointerFsm();

  private lastAnalyzedAtMs = 0;
  private fpsWindowStartMs = 0;
  private fpsFrameCount = 0;
  private currentFps = 0;

  private currentStage: PipelineStage;
  private lastTriggerAtMs = -1_000_000;
  private readonly perGestureLastTriggerMs = new Map<GestureType, number>();
  private _isUserSoftPaused: boolean;

  private handPresentSinceMs = 0;
  private handMissingSinceMs = 0;
  private lastShapeKey: string | null = null;
  private swipeBlockedUntilMs = 0;

  private activePoseCandidate: GestureType | null = null;
  private poseHoldAnchorX = 0;
  private poseHoldAnchorY = 0;
  private poseHoldStartMs = 0;
  private poseFiredForCurrentHold = false;

  private pinchWasOpen = false;
  private pinchClosedStartMs = 0;
  private pinchFired = false;

  private latestHandPoints: NormalizedPoint[] = [];
  private latestPrimaryHandSide: string | null = null;
  private latestHandConnections: ReadonlyArray<readonly [number, number]> = [];
  private latestIsMediaPipeActive = false;
  private latestPredictedRoi: NormalizedRect | null = null;
  private latestStaticPoseLabel: string | null = null;
  private latestFingerCount: number | null = null;
  private latestWristAngleDeg = 0;
  private latestHandDepthZ = 0;
  private latestHoldProgress = 0;
  private latestPinchRatio = 1;
  private latestPinchDistanceCm: number | null = null;
  private latestPeakVelocity = 0;
  private latestEgoSuppressed = false;
  private lastDetectedGesture: GestureType | null = null;
  private lastDetectedTimestamp = 0;
  private lastDetectedElapsedMs = 0;
  private latestFrameWidth = 0;
  private latestFrameHeight = 0;
  private latestViewportWidth = 0;
  private latestViewportHeight = 0;

  private latestWandMode: WandPointerMode = WandPointerMode.AUTO_WAND;
  private latestOnlyIndexPose = false;
  private lastWandClickTimestamp = 0;
  private latestWandOutput: WandPointerOutput = {
    isActive: false,
    isCursorVisible: false,
    cursorPosition: null,
    isClickLocked: false,
    isDragging: false,
    clickTriggeredAt: null,
    dragEvent: null,
    entryProgress: 0,
    exitProgress: 0,
    curlProgress: 0,
    justExited: false,
  };

  private readonly actionForGestureProvider: (gesture: GestureType) => DeviceAction;
  private readonly onGestureDetected: (detection: RawGestureDetection) => void;
  private readonly onWandClick: (point: NormalizedPoint) => void;
  private readonly onWandDrag: (event: WandDragEvent) => void;
  private readonly onSoftPauseChanged: (paused: boolean) => void;

  constructor(params: {
    actionForGestureProvider: (gesture: GestureType) => DeviceAction;
    onGestureDetected: (detection: RawGestureDetection) => void;
    onWandClick?: (point: NormalizedPoint) => void;
    onWandDrag?: (event: WandDragEvent) => void;
    initialSoftPaused?: boolean;
    onSoftPauseChanged?: (paused: boolean) => void;
  }) {
    this.actionForGestureProvider = params.actionForGestureProvider;
    this.onGestureDetected = params.onGestureDetected;
    this.onWandClick = params.onWandClick ?? (() => {});
    this.onWandDrag = params.onWandDrag ?? (() => {});
    this._isUserSoftPaused = params.initialSoftPaused ?? false;
    this.onSoftPauseChanged = params.onSoftPauseChanged ?? (() => {});
    this.currentStage = this._isUserSoftPaused
      ? PipelineStage.SLEEP_USER_PAUSED
      : PipelineStage.ACTIVE_TRACKING;
  }

  isWandCursorActive(): boolean {
    return this.wandFsm.state !== WandPointerState.INACTIVE;
  }

  private emitEndIfDragging(): void {
    if (this.latestWandOutput.isDragging && this.latestWandOutput.cursorPosition) {
      this.onWandDrag({ phase: 'end', position: this.latestWandOutput.cursorPosition });
    }
  }

  updateWandMode(mode: WandPointerMode): void {
    this.latestWandMode = mode;
    if (mode === WandPointerMode.OFF) {
      this.emitEndIfDragging();
      this.wandFsm.reset();
      this.latestOnlyIndexPose = false;
      this.latestWandOutput = {
        isActive: false,
        isCursorVisible: false,
        cursorPosition: null,
        isClickLocked: false,
        isDragging: false,
        clickTriggeredAt: null,
        dragEvent: null,
        entryProgress: 0,
        exitProgress: 0,
        curlProgress: 0,
        justExited: false,
      };
    }
  }

  get isUserSoftPaused(): boolean {
    return this._isUserSoftPaused;
  }

  lastAnalyzedTimeMs(): number {
    return this.lastAnalyzedAtMs;
  }

  updateFrameMetrics(width: number, height: number, egoSuppressed = false): void {
    this.latestFrameWidth = width;
    this.latestFrameHeight = height;
    this.latestEgoSuppressed = egoSuppressed;
  }

  updateViewportMetrics(width: number, height: number): void {
    this.latestViewportWidth = width;
    this.latestViewportHeight = height;
  }

  setMediaPipeActive(active: boolean): void {
    this.latestIsMediaPipeActive = active;
  }

  updatePredictedRoi(roi: NormalizedRect | null): void {
    this.latestPredictedRoi = roi;
  }

  onMediaPipeTransientMiss(): void {
    this.latestPredictedRoi = null;
    this.latestStaticPoseLabel = null;
  }

  updateMediaPipeTelemetry(params: {
    points21: NormalizedPoint[];
    handSide: string | null;
    connections: ReadonlyArray<readonly [number, number]>;
    staticPoseLabel: string | null;
    fingerCount: number;
    wristAngleDeg: number;
    avgZ: number;
    pinchRatio: number;
    pinchDistanceCm: number | null;
    speed: number;
  }): void {
    this.latestHandPoints = params.points21;
    this.latestPrimaryHandSide = params.handSide;
    this.latestHandConnections = params.connections;
    this.latestStaticPoseLabel = params.staticPoseLabel;
    this.latestFingerCount = params.fingerCount;
    this.latestWristAngleDeg = params.wristAngleDeg;
    this.latestHandDepthZ = params.avgZ;
    this.latestPinchRatio = params.pinchRatio;
    this.latestPinchDistanceCm = params.pinchDistanceCm;
    this.latestPeakVelocity = Math.max(this.latestPeakVelocity * 0.6, params.speed);
  }

  private clearPoseDwell(): void {
    this.activePoseCandidate = null;
    this.poseHoldStartMs = 0;
    this.poseFiredForCurrentHold = false;
    this.latestHoldProgress = 0;
  }

  private clearTransientPoseAndEntry(): void {
    this.handPresentSinceMs = 0;
    this.lastShapeKey = null;
    this.swipeBlockedUntilMs = 0;
    this.clearPoseDwell();
    this.pinchClosedStartMs = 0;
    this.pinchFired = false;
    this.pinchWasOpen = false;
  }

  setUserSoftPaused(paused: boolean): boolean {
    this._isUserSoftPaused = paused;
    if (paused) {
      this.emitEndIfDragging();
      this.clearPoseDwell();
      this.pinchClosedStartMs = 0;
      this.pinchFired = false;
      this.kinematicsFsm.clearHoldOnly();
      this.wandFsm.reset();
      this.latestOnlyIndexPose = false;
      this.latestWandOutput = {
        isActive: false,
        isCursorVisible: false,
        cursorPosition: null,
        isClickLocked: false,
        isDragging: false,
        clickTriggeredAt: null,
        dragEvent: null,
        entryProgress: 0,
        exitProgress: 0,
        curlProgress: 0,
        justExited: false,
      };
      this.currentStage = PipelineStage.SLEEP_USER_PAUSED;
    } else {
      this.currentStage = PipelineStage.ACTIVE_TRACKING;
    }
    this.onSoftPauseChanged(paused);
    return paused;
  }

  toggleUserSoftPause(): boolean {
    return this.setUserSoftPaused(!this._isUserSoftPaused);
  }

  resetTransientTrackingOnStop(nowMs: number): void {
    this.emitEndIfDragging();
    this.clearTransientPoseAndEntry();
    this.kinematicsFsm.reset();
    this.wandFsm.reset();
    this.handXFilter.reset();
    this.handYFilter.reset();
    this.handMissingSinceMs = 0;
    this.latestHandPoints = [];
    this.latestPrimaryHandSide = null;
    this.latestHandConnections = [];
    this.latestPredictedRoi = null;
    this.latestStaticPoseLabel = null;
    this.latestFingerCount = null;
    this.latestPeakVelocity = 0;
    this.latestPinchRatio = 1;
    this.latestPinchDistanceCm = null;
    this.latestOnlyIndexPose = false;
    this.latestWandOutput = {
      isActive: false,
      isCursorVisible: false,
      cursorPosition: null,
      isClickLocked: false,
      isDragging: false,
      clickTriggeredAt: null,
      dragEvent: null,
      entryProgress: 0,
      exitProgress: 0,
      curlProgress: 0,
      justExited: false,
    };
    if (!this._isUserSoftPaused) {
      this.currentStage = PipelineStage.ACTIVE_TRACKING;
    }
    this.lastAnalyzedAtMs = nowMs;
  }

  resetHandTrackingOutputs(nowMs: number, wandMode: WandPointerMode = this.latestWandMode): void {
    this.latestWandMode = wandMode;
    if (this.handMissingSinceMs === 0) {
      this.handMissingSinceMs = nowMs;
    }
    const missingDurationMs = Math.max(0, nowMs - this.handMissingSinceMs);
    this.latestPredictedRoi = null;
    this.latestStaticPoseLabel = null;
    this.latestOnlyIndexPose = false;
    const wandOut = this.wandFsm.onHandMissed(wandMode, nowMs);
    this.latestWandOutput = wandOut;
    if (wandOut.dragEvent !== null) {
      this.onWandDrag(wandOut.dragEvent);
    }
    if (wandOut.justExited) {
      this.swipeBlockedUntilMs = nowMs + POSE_TRANSITION_SWIPE_GUARD_MS;
    }
    if (missingDurationMs >= HAND_MISSING_FILTER_GRACE_MS) {
      this.handXFilter.reset();
      this.handYFilter.reset();
      this.latestHandPoints = [];
      this.latestPrimaryHandSide = null;
      this.latestHandConnections = [];
      this.latestPinchDistanceCm = null;
      this.latestFingerCount = null;
      this.kinematicsFsm.reset();
      this.clearTransientPoseAndEntry();
      this.latestPeakVelocity = 0;
      this.latestPinchRatio = 1;
      if (!this._isUserSoftPaused && this.currentStage === PipelineStage.REFRACTORY) {
        this.currentStage = PipelineStage.ACTIVE_TRACKING;
      }
    }
  }

  private resolveShapeKey(frame: NormalizedHandFrame): string {
    const pose = frame.staticPose;
    if (
      pose === GestureType.FIST_GRAB ||
      pose === GestureType.PEACE_V ||
      pose === GestureType.THREE_FINGERS
    ) {
      return pose;
    }
    if (frame.fingerCount >= 4) return 'OPEN_PALM';
    if (frame.fingerCount <= 1) return 'CURLED';
    return `TRANSITION_${frame.fingerCount}`;
  }

  processHandFrame(
    frame: NormalizedHandFrame,
    settings: CalibrationSettings,
    nowMs: number,
  ): void {
    this.handMissingSinceMs = 0;

    if (this._isUserSoftPaused) {
      this.clearPoseDwell();
      this.pinchClosedStartMs = 0;
      this.pinchFired = false;
      this.kinematicsFsm.clearHoldOnly();
      return;
    }

    if (this.handPresentSinceMs === 0) {
      this.handPresentSinceMs = nowMs;
    }

    const filteredX = Math.min(1, Math.max(0, this.handXFilter.filter(frame.smoothX, nowMs)));
    const filteredY = Math.min(1, Math.max(0, this.handYFilter.filter(frame.smoothY, nowMs)));

    const frameAspect =
      this.latestFrameWidth > 0 && this.latestFrameHeight > 0
        ? this.latestFrameWidth / this.latestFrameHeight
        : 4 / 3;
    const viewportAspect =
      this.latestViewportWidth > 0 && this.latestViewportHeight > 0
        ? this.latestViewportWidth / this.latestViewportHeight
        : frameAspect;

    this.latestWandMode = settings.wandPointerMode;
    this.latestOnlyIndexPose = frame.isOnlyIndexExtended ?? false;
    const wandOut = this.wandFsm.update(
      {
        indexTipX: frame.rawIndexTipX ?? frame.indexTipX ?? frame.smoothX,
        indexTipY: frame.rawIndexTipY ?? frame.indexTipY ?? frame.smoothY,
        indexMcpX: frame.rawIndexMcpX ?? frame.indexMcpX ?? frame.smoothX,
        indexMcpY: frame.rawIndexMcpY ?? frame.indexMcpY ?? frame.smoothY,
        middleMcpX: frame.rawMiddleMcpX ?? frame.middleMcpX ?? frame.rawIndexMcpX ?? frame.indexMcpX ?? frame.smoothX,
        middleMcpY: frame.rawMiddleMcpY ?? frame.middleMcpY ?? frame.rawIndexMcpY ?? frame.indexMcpY ?? frame.smoothY,
        indexStraightnessCos: frame.indexStraightnessCos ?? 1,
        indexReachRatio: frame.indexReachRatio ?? 1.2,
        isOnlyIndexExtended: frame.isOnlyIndexExtended ?? false,
        isTwoFingerWand: frame.isTwoFingerWand ?? false,
        isTwoFingerSympathetic: frame.isTwoFingerSympathetic ?? false,
        twoFingerSpreadCos: frame.twoFingerSpreadCos ?? 1,
        twoFingerSpreadRatio: frame.twoFingerSpreadRatio ?? 1,
        isOpenPalmNeutral: frame.isOpenPalmNeutral ?? (frame.fingerCount >= 4 && !frame.isPinched),
        palmVelocity: frame.speed ?? 0,
        frameAspectRatio: frameAspect,
        viewportAspectRatio: viewportAspect,
      },
      settings.wandPointerMode,
      nowMs,
    );
    this.latestWandOutput = wandOut;

    if (wandOut.clickTriggeredAt !== null) {
      this.lastWandClickTimestamp = Date.now();
      this.onWandClick(wandOut.clickTriggeredAt);
    }
    if (wandOut.dragEvent !== null) {
      this.onWandDrag(wandOut.dragEvent);
    }

    if (wandOut.isActive) {
      this.clearPoseDwell();
      this.pinchClosedStartMs = 0;
      this.pinchFired = false;
      this.kinematicsFsm.clearSwipeHistory();
      this.latestHoldProgress = wandOut.curlProgress;
      this.currentStage = PipelineStage.ACTIVE_TRACKING;
      return;
    }

    if (wandOut.justExited) {
      this.kinematicsFsm.reset();
      this.swipeBlockedUntilMs = nowMs + 450;
    }

    const currentShape = this.resolveShapeKey(frame);
    if (this.lastShapeKey !== null && this.lastShapeKey !== currentShape) {
      this.swipeBlockedUntilMs = nowMs + POSE_TRANSITION_SWIPE_GUARD_MS;
      this.kinematicsFsm.clearSwipeHistory();
    }
    this.lastShapeKey = currentShape;

    const settlingEntry = nowMs - this.handPresentSinceMs < ENTRY_SETTLE_MS;
    if (settlingEntry) {
      this.kinematicsFsm.clearSwipeHistory();
    }
    const allowSwipesNow = !settlingEntry && nowMs >= this.swipeBlockedUntilMs;
    const aspectSwipeComp =
      this.latestFrameWidth > 0 && this.latestFrameHeight > 0
        ? Math.min(1.18, Math.max(0.84, Math.sqrt(4 / 3 / frameAspect)))
        : 1;
    const effectiveScale = Math.min(
      0.55,
      Math.max(0.22, ((frame.palmSpan ?? 0.18) / 0.18) * 0.35 * aspectSwipeComp),
    );

    if (
      !settlingEntry &&
      frame.airPushDetected &&
      this.actionForGestureProvider(GestureType.AIR_PUSH) !== DeviceAction.NONE
    ) {
      const emitted = this.tryEmitGesture(
        {
          gesture: GestureType.AIR_PUSH,
          source: frame.source,
          confidence: 0.93,
        },
        settings,
        nowMs,
      );
      if (emitted) {
        this.kinematicsFsm.reset();
        this.clearPoseDwell();
        this.pinchClosedStartMs = 0;
        this.pinchFired = false;
        return;
      }
    }

    const fsmOutput = this.kinematicsFsm.update({
      x: filteredX,
      y: filteredY,
      shoulderY: 0.86,
      bodyScale: effectiveScale,
      sensitivity: settings.sensitivity,
      holdDurationMs: settings.holdDurationMs,
      nowMs,
      allowSwipes: allowSwipesNow,
      allowVerticalSwipes: false,
      allowHold: false,
    });

    this.latestPeakVelocity = fsmOutput.peakVelocity;
    this.currentStage =
      fsmOutput.state === FsmState.REFRACTORY_RETURN
        ? PipelineStage.REFRACTORY
        : PipelineStage.ACTIVE_TRACKING;

    if (fsmOutput.detectedGesture !== null) {
      const emitted = this.tryEmitGesture(
        {
          gesture: fsmOutput.detectedGesture,
          source: frame.source,
          confidence: fsmOutput.confidence,
        },
        settings,
        nowMs,
      );
      if (emitted) {
        this.clearPoseDwell();
        this.pinchClosedStartMs = 0;
        this.pinchFired = false;
        return;
      }
    }

    // Velocity-gated pose dwell for orthogonal static poses (PEACE_V, THREE_FINGERS, FIST_GRAB)
    const poseCandidate = frame.staticPose ?? null;
    const poseAction =
      poseCandidate !== null ? this.actionForGestureProvider(poseCandidate) : DeviceAction.NONE;

    if (
      poseCandidate === null ||
      poseAction === DeviceAction.NONE ||
      settlingEntry ||
      fsmOutput.state === FsmState.REFRACTORY_RETURN
    ) {
      this.clearPoseDwell();
    } else if (poseCandidate !== this.activePoseCandidate) {
      this.activePoseCandidate = poseCandidate;
      this.poseHoldAnchorX = filteredX;
      this.poseHoldAnchorY = filteredY;
      this.poseHoldStartMs = nowMs;
      this.poseFiredForCurrentHold = false;
      this.latestHoldProgress = 0;
    } else if (this.poseFiredForCurrentHold) {
      this.latestHoldProgress = 1;
    } else {
      const palmDrift = Math.hypot(
        filteredX - this.poseHoldAnchorX,
        filteredY - this.poseHoldAnchorY,
      );
      if (fsmOutput.peakVelocity >= POSE_MAX_PALM_VELOCITY || palmDrift > POSE_ANCHOR_RADIUS) {
        this.poseHoldAnchorX = filteredX;
        this.poseHoldAnchorY = filteredY;
        this.poseHoldStartMs = nowMs;
        this.latestHoldProgress = 0;
      } else {
        const heldMs = nowMs - this.poseHoldStartMs;
        const targetMs = Math.max(180, settings.holdDurationMs);
        this.latestHoldProgress = Math.min(1, Math.max(0, heldMs / targetMs));
        if (heldMs >= settings.holdDurationMs) {
          const emitted = this.tryEmitGesture(
            {
              gesture: poseCandidate,
              source: frame.source,
              confidence: 0.95,
            },
            settings,
            nowMs,
          );
          if (emitted) {
            this.poseFiredForCurrentHold = true;
            this.latestHoldProgress = 1;
            this.kinematicsFsm.clearSwipeHistory();
            return;
          }
        }
      }
    }

    const hasPinchDistance = frame.hasPinchDistance ?? true;
    if (
      !settlingEntry &&
      hasPinchDistance &&
      fsmOutput.peakVelocity < POSE_MAX_PALM_VELOCITY &&
      this.actionForGestureProvider(GestureType.PINCH_TAP) !== DeviceAction.NONE
    ) {
      let shouldEmitPinch = false;
      if (frame.isOpenPinch) {
        const dwell = nowMs - this.pinchClosedStartMs;
        const releasedQuickPinch =
          this.pinchWasOpen &&
          this.pinchClosedStartMs > 0 &&
          !this.pinchFired &&
          dwell >= PINCH_TAP_MIN_DWELL_MS &&
          dwell <= PINCH_TAP_MAX_DWELL_MS;
        this.pinchWasOpen = true;
        this.pinchClosedStartMs = 0;
        this.pinchFired = false;
        shouldEmitPinch = releasedQuickPinch;
      } else if (this.pinchWasOpen && frame.isPinched) {
        if (this.pinchClosedStartMs === 0) {
          this.pinchClosedStartMs = nowMs;
        } else if (nowMs - this.pinchClosedStartMs > PINCH_TAP_MAX_DWELL_MS) {
          this.pinchFired = true;
        }
      }

      if (shouldEmitPinch) {
        const emitted = this.tryEmitGesture(
          {
            gesture: GestureType.PINCH_TAP,
            source: frame.source,
            confidence: frame.pinchConfidence ?? 0.94,
          },
          settings,
          nowMs,
        );
        if (emitted) {
          this.kinematicsFsm.reset();
          this.clearPoseDwell();
        }
      }
    }
  }

  private tryEmitGesture(
    detection: RawGestureDetection,
    settings: CalibrationSettings,
    nowMs: number,
  ): boolean {
    const resolvedAction = this.actionForGestureProvider(detection.gesture);
    if (resolvedAction === DeviceAction.NONE || this._isUserSoftPaused) {
      return false;
    }

    const cooldownFloor = settings.cooldownMs;
    if (nowMs - this.lastTriggerAtMs < cooldownFloor) {
      return false;
    }
    const lastForGesture = this.perGestureLastTriggerMs.get(detection.gesture) ?? -1_000_000;
    if (nowMs - lastForGesture < cooldownFloor) {
      return false;
    }

    this.lastTriggerAtMs = nowMs;
    this.perGestureLastTriggerMs.set(detection.gesture, nowMs);
    this.lastDetectedGesture = detection.gesture;
    this.lastDetectedTimestamp = Date.now();
    this.lastDetectedElapsedMs = nowMs;

    this.onGestureDetected(detection);
    return true;
  }

  recordCommittedFrame(nowMs: number): void {
    this.lastAnalyzedAtMs = nowMs;
    this.fpsFrameCount++;
    if (this.fpsWindowStartMs === 0) {
      this.fpsWindowStartMs = nowMs;
    }
    if (nowMs - this.fpsWindowStartMs >= 1000) {
      this.currentFps = this.fpsFrameCount;
      this.fpsFrameCount = 0;
      this.fpsWindowStartMs = nowMs;
    }
  }

  buildTelemetrySnapshot(): DetectorTelemetry {
    const base = createInitialTelemetry();
    return {
      ...base,
      fps: this.currentFps,
      handPoints: this.latestHandPoints,
      handConnections: this.latestHandConnections,
      handPoints3dCount:
        this.latestIsMediaPipeActive && this.latestHandPoints.length === 21 ? 21 : 0,
      handsDetectedCount: this.latestHandPoints.length > 0 ? 1 : 0,
      primaryHandSide: this.latestPrimaryHandSide,
      isMediaPipeActive: this.latestIsMediaPipeActive,
      predictedRoi: this.latestPredictedRoi,
      activeStaticHandPose: this.latestStaticPoseLabel,
      fingerCount: this.latestFingerCount,
      wristAngleDeg: this.latestWristAngleDeg,
      handDepthZ: this.latestHandDepthZ,
      holdProgress: this.latestHoldProgress,
      pinchRatio: this.latestPinchRatio,
      pinchDistanceCm: this.latestPinchDistanceCm,
      peakVelocity: this.latestPeakVelocity,
      pipelineStage: this._isUserSoftPaused
        ? PipelineStage.SLEEP_USER_PAUSED
        : this.currentStage,
      egoMotionSuppressed: this.latestEgoSuppressed,
      isUserSoftPaused: this._isUserSoftPaused,
      lastDetectedGesture: this.lastDetectedGesture,
      lastCustomGestureName: null,
      lastDetectionTimestamp: this.lastDetectedTimestamp,
      lastDetectionElapsedMs: this.lastDetectedElapsedMs,
      frameWidth: this.latestFrameWidth,
      frameHeight: this.latestFrameHeight,
      pointerPosition: this.latestWandOutput.isCursorVisible ? this.latestWandOutput.cursorPosition : null,
      wandMode: this.latestWandMode,
      isWandActive: this.latestWandOutput.isActive,
      isWandClickLocked: this.latestWandOutput.isClickLocked,
      isWandDragging: this.latestWandOutput.isDragging,
      isOnlyIndexPose: this.latestOnlyIndexPose,
      wandEntryProgress: this.latestWandOutput.entryProgress,
      wandCurlProgress: this.latestWandOutput.curlProgress,
      lastWandClickTimestamp: this.lastWandClickTimestamp,
    };
  }
}
