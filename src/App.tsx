import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CONTROLLED_PAGES,
  createInitialDeviceControlState,
  type DeviceControlState,
  dispatchWebWandClickAt,
  dispatchWebWandDragPhase,
  executeBrowserAndBridgeEffects,
  reduceDeviceControlState,
  tryEnterPictureInPicture,
  tryExitPictureInPicture,
} from './control/webActionExecutor';
import {
  createInitialTelemetry,
  DetectionSource,
  type DetectorTelemetry,
  defaultActionFor,
  DeviceAction,
  type GestureType,
  type HandModelState,
  type MainUiState,
  minimalistDefaults,
  PipelineStage,
  WandPointerMode,
} from './model/gestureModels';
import { DetectorScreen } from './screens/DetectorScreen';
import { WandCursorOverlay, wandCursorBus } from './components/WandCursorOverlay';
import { HAND_CONNECTIONS } from './vision/handClassifier';
import { HandInteractionProcessor } from './vision/handInteractionProcessor';
import { WebHandLandmarkerEngine } from './vision/webHandLandmarker';

const STORAGE_KEY_ACCESSIBILITY = 'gestocam_accessibility_enabled';
const STORAGE_KEY_WAND_MODE = 'gestocam_wand_mode';

function readStoredWandMode(): WandPointerMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_WAND_MODE);
    if (
      raw === WandPointerMode.AUTO_WAND ||
      raw === WandPointerMode.ALWAYS_ON ||
      raw === WandPointerMode.OFF
    ) {
      return raw;
    }
  } catch {
    // Ignore storage error
  }
  return WandPointerMode.AUTO_WAND;
}

export default function App() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const landmarkerRef = useRef<WebHandLandmarkerEngine | null>(null);
  const processorRef = useRef<HandInteractionProcessor | null>(null);
  const rafRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const activeNotificationRef = useRef<Notification | null>(null);
  const autoDownloadAttemptedRef = useRef(false);
  const settingsRef = useRef(minimalistDefaults());
  const isActiveRef = useRef(false);
  const lastUiTelemetryAtRef = useRef(0);
  const lastTelemetryRef = useRef<DetectorTelemetry | null>(null);
  const lastProcessedVideoTimeRef = useRef(-1);
  const lastVideoDetectAtRef = useRef(0);

  const [hasCameraPermission, setHasCameraPermission] = useState(false);
  const [hasNotificationPermission, setHasNotificationPermission] = useState<boolean>(() =>
    typeof Notification !== 'undefined' && Notification.permission === 'granted',
  );

  const [controlState, setControlState] = useState<DeviceControlState>(() =>
    createInitialDeviceControlState(),
  );
  const controlStateRef = useRef<DeviceControlState>(controlState);
  controlStateRef.current = controlState;

  const [uiState, setUiState] = useState<MainUiState>(() => {
    const initialWandMode = readStoredWandMode();
    settingsRef.current.wandPointerMode = initialWandMode;
    let accEnabled = false;
    try {
      accEnabled = localStorage.getItem(STORAGE_KEY_ACCESSIBILITY) === 'true';
    } catch {
      accEnabled = false;
    }
    const telemetry = createInitialTelemetry();
    telemetry.wandMode = initialWandMode;
    return {
      telemetry,
      isDetectorActive: false,
      isBackgroundRunning: false,
      isCameraYielded: false,
      isCameraTransitioning: false,
      userStoppedDetector: false,
      isAccessibilityEnabled: accEnabled,
      wandPointerMode: initialWandMode,
      cameraError: null,
      handModelState: { status: 'not_installed' },
      isStateHydrated: true,
    };
  });

  const executeControlAction = useCallback(
    (action: DeviceAction, gesture: GestureType | null = null) => {
      if (action === DeviceAction.NONE) return;
      const next = reduceDeviceControlState(controlStateRef.current, action, gesture, Date.now());
      controlStateRef.current = next;
      setControlState(next);
      executeBrowserAndBridgeEffects({
        action,
        gesture,
        nextState: next,
        hapticFeedback: settingsRef.current.hapticFeedback,
      });
    },
    [],
  );

  const handleSelectControlPage = useCallback((index: number) => {
    const safeIdx = Math.max(0, Math.min(CONTROLLED_PAGES.length - 1, index));
    setControlState((prev) => {
      const next: DeviceControlState = {
        ...prev,
        currentPageIndex: safeIdx,
        historyStack:
          prev.currentPageIndex !== safeIdx
            ? [...prev.historyStack, prev.currentPageIndex].slice(-12)
            : prev.historyStack,
        isRecentsOpen: false,
        lastActionEffect: `${CONTROLLED_PAGES[safeIdx].title} (${safeIdx + 1}/${CONTROLLED_PAGES.length})`,
        actionCount: prev.actionCount + 1,
        lastUpdatedAtMs: Date.now(),
      };
      controlStateRef.current = next;
      return next;
    });
  }, []);

  // Expose high-level state on <body> for browser inspection
  useEffect(() => {
    const state = uiState.isDetectorActive
      ? uiState.telemetry.isUserSoftPaused
        ? 'paused'
        : 'active'
      : 'idle';
    document.body.setAttribute('data-state', state);
  }, [uiState.isDetectorActive, uiState.telemetry.isUserSoftPaused]);

  const handleDownloadHandModel = useCallback(async () => {
    const engine = landmarkerRef.current;
    if (!engine) return;
    const result: HandModelState = await engine.downloadOfficialModel((progressState) => {
      setUiState((prev) => ({ ...prev, handModelState: progressState }));
    });
    setUiState((prev) => ({ ...prev, handModelState: result }));
    if (result.status === 'ready') {
      await engine.ensureDetectorInitialized();
    }
  }, []);

  const handleCancelDownloadHandModel = useCallback(() => {
    landmarkerRef.current?.cancelDownload();
    setUiState((prev) => ({
      ...prev,
      handModelState: { status: 'not_installed' },
    }));
  }, []);

  // Initialize MediaPipe engine, check cached model, and auto-download if missing
  useEffect(() => {
    const engine = new WebHandLandmarkerEngine();
    landmarkerRef.current = engine;

    const processor = new HandInteractionProcessor({
      actionForGestureProvider: defaultActionFor,
      onGestureDetected: (detection) => {
        const action = defaultActionFor(detection.gesture);
        if (action === DeviceAction.NONE) return;
        executeControlAction(action, detection.gesture);
      },
      onWandClick: (point) => {
        dispatchWebWandClickAt(point.x, point.y, settingsRef.current.hapticFeedback);
      },
      onWandDrag: (event) => {
        dispatchWebWandDragPhase(
          event.phase,
          event.position.x,
          event.position.y,
          settingsRef.current.hapticFeedback,
        );
      },
    });
    processor.updateWandMode(settingsRef.current.wandPointerMode);
    if (typeof window !== 'undefined') {
      processor.updateViewportMetrics(window.innerWidth, window.innerHeight);
    }
    processorRef.current = processor;

    let cancelled = false;
    engine.checkCachedModel().then((state) => {
      if (cancelled) return;
      setUiState((prev) => ({ ...prev, handModelState: state }));
      if (state.status === 'ready') {
        void engine.ensureDetectorInitialized();
      } else if (!autoDownloadAttemptedRef.current) {
        autoDownloadAttemptedRef.current = true;
        void engine.downloadOfficialModel((progressState) => {
          if (!cancelled) {
            setUiState((prev) => ({ ...prev, handModelState: progressState }));
          }
        }).then((downloaded) => {
          if (!cancelled) {
            setUiState((prev) => ({ ...prev, handModelState: downloaded }));
            if (downloaded.status === 'ready') {
              void engine.ensureDetectorInitialized();
            }
          }
        });
      }
    });

    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      navigator.permissions
        .query({ name: 'camera' as PermissionName })
        .then((perm) => {
          if (!cancelled && perm.state === 'granted') {
            setHasCameraPermission(true);
          }
        })
        .catch(() => {});
    }

    const onVisibility = () => {
      if (typeof Notification !== 'undefined') {
        setHasNotificationPermission(Notification.permission === 'granted');
      }
      if (!document.hidden && isActiveRef.current && videoRef.current && streamRef.current) {
        void videoRef.current.play().catch(() => {});
      }
    };
    const onResizeOrRotate = () => {
      processor.updateViewportMetrics(window.innerWidth, window.innerHeight);
      const vid = videoRef.current;
      if (vid && vid.videoWidth > 0 && vid.videoHeight > 0) {
        processor.updateFrameMetrics(vid.videoWidth, vid.videoHeight, false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('resize', onResizeOrRotate);
    window.screen?.orientation?.addEventListener?.('change', onResizeOrRotate);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('resize', onResizeOrRotate);
      window.screen?.orientation?.removeEventListener?.('change', onResizeOrRotate);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      void wakeLockRef.current?.release().catch(() => {});
      wakeLockRef.current = null;
      activeNotificationRef.current?.close();
      activeNotificationRef.current = null;
      engine.close();
    };
  }, [executeControlAction]);

  // Reactively attach MediaStream whenever <video> mounts or active state changes
  useEffect(() => {
    const video = videoRef.current;
    const stream = streamRef.current;
    if (uiState.isDetectorActive && !uiState.cameraError && video && stream) {
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      const syncVideoMetrics = () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          processorRef.current?.updateFrameMetrics(video.videoWidth, video.videoHeight, false);
        }
        processorRef.current?.updateViewportMetrics(window.innerWidth, window.innerHeight);
      };
      video.addEventListener('loadedmetadata', syncVideoMetrics);
      video.addEventListener('resize', syncVideoMetrics);
      void video.play().catch(() => {});
      return () => {
        video.removeEventListener('loadedmetadata', syncVideoMetrics);
        video.removeEventListener('resize', syncVideoMetrics);
      };
    }
  }, [uiState.isDetectorActive, uiState.cameraError, uiState.isCameraYielded]);

  // Screen wake lock while detector is actively tracking
  useEffect(() => {
    const shouldHoldWakeLock = uiState.isDetectorActive && !uiState.telemetry.isUserSoftPaused;
    if (shouldHoldWakeLock && 'wakeLock' in navigator && !wakeLockRef.current) {
      void navigator.wakeLock
        .request('screen')
        .then((sentinel) => {
          wakeLockRef.current = sentinel;
        })
        .catch(() => {});
    } else if (!shouldHoldWakeLock && wakeLockRef.current) {
      void wakeLockRef.current.release().catch(() => {});
      wakeLockRef.current = null;
    }
  }, [uiState.isDetectorActive, uiState.telemetry.isUserSoftPaused]);

  const stopCameraStream = useCallback(() => {
    isActiveRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    activeNotificationRef.current?.close();
    activeNotificationRef.current = null;
    void tryExitPictureInPicture();
    processorRef.current?.resetTransientTrackingOnStop(performance.now());
    landmarkerRef.current?.resetTransientStates();
    wandCursorBus.publish({
      visible: false,
      x: 0.5,
      y: 0.5,
      isClickLocked: false,
      isDragging: false,
      curlProgress: 0,
      lastClickTimestamp: 0,
    });
    lastTelemetryRef.current = null;
    lastProcessedVideoTimeRef.current = -1;
    lastVideoDetectAtRef.current = 0;
    setUiState((prev) => {
      const nextTelemetry = createInitialTelemetry();
      nextTelemetry.wandMode = settingsRef.current.wandPointerMode;
      return {
        ...prev,
        isDetectorActive: false,
        isBackgroundRunning: false,
        isCameraTransitioning: false,
        userStoppedDetector: true,
        telemetry: nextTelemetry,
      };
    });
  }, []);

  const runAnalysisLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const step = () => {
      if (!isActiveRef.current) return;
      const nowMs = performance.now();
      const processor = processorRef.current;
      const engine = landmarkerRef.current;
      const video = videoRef.current;
      const settings = settingsRef.current;

      if (processor && engine && video) {
        const targetInterval = processor.isUserSoftPaused
          ? 260
          : processor.isWandCursorActive()
            ? 6
            : settings.intervalMs;
        if (nowMs - processor.lastAnalyzedTimeMs() >= targetInterval) {
          const ready = engine.isReady();
          const videoReady = !processor.isUserSoftPaused && ready && video.readyState >= 2;
          const curVideoTime = video.currentTime;
          const isNewVideoFrame =
            curVideoTime !== lastProcessedVideoTimeRef.current ||
            nowMs - lastVideoDetectAtRef.current >= 90;

          if (!videoReady || isNewVideoFrame) {
            processor.updateViewportMetrics(window.innerWidth, window.innerHeight);
            if (video.videoWidth > 0 && video.videoHeight > 0) {
              processor.updateFrameMetrics(video.videoWidth, video.videoHeight, false);
            }
            processor.setMediaPipeActive(ready);
            processor.recordCommittedFrame(nowMs);

            if (videoReady) {
              lastProcessedVideoTimeRef.current = curVideoTime;
              lastVideoDetectAtRef.current = nowMs;
              const output = engine.detectVideoFrame(video, nowMs, settings.mirrorHorizontal);
              if (output) {
                const { analysis, pointerSpeed } = output;
                processor.updatePredictedRoi(analysis.bounds);
                processor.updateMediaPipeTelemetry({
                  points21: analysis.points21,
                  handSide: output.primaryHandSide,
                  connections: HAND_CONNECTIONS,
                  staticPoseLabel: analysis.staticPoseLabel,
                  fingerCount: analysis.fingerCount,
                  wristAngleDeg: analysis.wristAngleDeg,
                  avgZ: analysis.avgZ,
                  pinchRatio: analysis.pinchRatio,
                  pinchDistanceCm: analysis.pinchDistanceCm,
                  speed: pointerSpeed,
                });
                processor.processHandFrame(
                  {
                    source: DetectionSource.MEDIAPIPE_21,
                    smoothX: analysis.palmCenter.x,
                    smoothY: analysis.palmCenter.y,
                    avgZ: analysis.avgZ,
                    palmSpan: analysis.palmSpan,
                    wristAngleDeg: analysis.wristAngleDeg,
                    wristAngleRad: analysis.wristAngleRad,
                    fingerCount: analysis.fingerCount,
                    pinchRatio: analysis.pinchRatio,
                    isPinched: analysis.isPinched || analysis.pinchRatio < 0.34,
                    isOpenPinch: !analysis.isPinched && analysis.pinchRatio > 0.46,
                    pinchDistanceCm: analysis.pinchDistanceCm,
                    hasPinchDistance: true,
                    enforcePalmHoldFingerGate: true,
                    staticPose: analysis.staticPose,
                    airPushDetected: output.airPushDetected,
                    pinchConfidence: analysis.pinchDistanceCm !== null ? 0.96 : 0.94,
                    speed: pointerSpeed,
                    indexTipX: analysis.primaryIndexTip.x,
                    indexTipY: analysis.primaryIndexTip.y,
                    indexMcpX: analysis.indexMcp.x,
                    indexMcpY: analysis.indexMcp.y,
                    middleMcpX: analysis.middleMcp.x,
                    middleMcpY: analysis.middleMcp.y,
                    rawIndexTipX: analysis.rawIndexTip?.x,
                    rawIndexTipY: analysis.rawIndexTip?.y,
                    rawIndexMcpX: analysis.rawIndexMcp?.x,
                    rawIndexMcpY: analysis.rawIndexMcp?.y,
                    rawMiddleMcpX: analysis.rawMiddleMcp?.x,
                    rawMiddleMcpY: analysis.rawMiddleMcp?.y,
                    indexStraightnessCos: analysis.indexStraightnessCos,
                    indexReachRatio: analysis.indexReachRatio,
                    isOnlyIndexExtended: analysis.isOnlyIndexExtended,
                    isTwoFingerWand: analysis.isTwoFingerWand,
                    isTwoFingerSympathetic: analysis.isTwoFingerSympathetic,
                    twoFingerSpreadCos: analysis.twoFingerSpreadCos,
                    twoFingerSpreadRatio: analysis.twoFingerSpreadRatio,
                    isOpenPalmNeutral: analysis.isOpenPalmNeutral,
                  },
                  settings,
                  nowMs,
                );
              } else {
                processor.onMediaPipeTransientMiss();
                processor.resetHandTrackingOutputs(nowMs, settings.wandPointerMode);
              }
            }

            const snapshot = processor.buildTelemetrySnapshot();

            // Push fresh cursor target directly to WandCursorOverlay compositor bus
            wandCursorBus.publish({
              visible:
                !snapshot.isUserSoftPaused && snapshot.isWandActive && snapshot.pointerPosition !== null,
              x: snapshot.pointerPosition?.x ?? 0.5,
              y: snapshot.pointerPosition?.y ?? 0.5,
              isClickLocked: snapshot.isWandClickLocked,
              isDragging: snapshot.isWandDragging,
              curlProgress: snapshot.wandCurlProgress,
              lastClickTimestamp: snapshot.lastWandClickTimestamp,
            });

            // Throttle React HUD telemetry commits (~13Hz) unless a discrete state edge occurred
            const prevSnap = lastTelemetryRef.current;
            const discreteChanged =
              !prevSnap ||
              prevSnap.isWandActive !== snapshot.isWandActive ||
              prevSnap.isWandClickLocked !== snapshot.isWandClickLocked ||
              prevSnap.isWandDragging !== snapshot.isWandDragging ||
              prevSnap.isUserSoftPaused !== snapshot.isUserSoftPaused ||
              prevSnap.lastWandClickTimestamp !== snapshot.lastWandClickTimestamp ||
              prevSnap.lastDetectionTimestamp !== snapshot.lastDetectionTimestamp ||
              prevSnap.handsDetectedCount !== snapshot.handsDetectedCount ||
              prevSnap.activeStaticHandPose !== snapshot.activeStaticHandPose ||
              prevSnap.pipelineStage !== snapshot.pipelineStage ||
              prevSnap.frameWidth !== snapshot.frameWidth ||
              prevSnap.frameHeight !== snapshot.frameHeight;

            if (discreteChanged || nowMs - lastUiTelemetryAtRef.current >= 75) {
              lastUiTelemetryAtRef.current = nowMs;
              lastTelemetryRef.current = snapshot;
              setUiState((prev) => ({ ...prev, telemetry: snapshot }));
            }
          }
        }
      }

      rafRef.current = requestAnimationFrame(step);
    };

    rafRef.current = requestAnimationFrame(step);
  }, []);

  const startDetector = useCallback(async () => {
    if (isActiveRef.current) return;
    setUiState((prev) => ({
      ...prev,
      isCameraTransitioning: true,
      cameraError: null,
      userStoppedDetector: false,
    }));

    if (!navigator.mediaDevices?.getUserMedia) {
      setUiState((prev) => ({
        ...prev,
        isCameraTransitioning: false,
        isDetectorActive: false,
        cameraError: 'Cámara frontal no disponible en este navegador',
      }));
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });

      streamRef.current = stream;
      lastProcessedVideoTimeRef.current = -1;
      lastVideoDetectAtRef.current = 0;
      setHasCameraPermission(true);
      isActiveRef.current = true;

      if (landmarkerRef.current) {
        const cached = await landmarkerRef.current.checkCachedModel();
        if (cached.status === 'ready') {
          void landmarkerRef.current.ensureDetectorInitialized();
        }
      }

      setUiState((prev) => ({
        ...prev,
        isDetectorActive: true,
        isCameraTransitioning: false,
        cameraError: null,
      }));

      runAnalysisLoop();
    } catch (err) {
      const errName = err instanceof DOMException ? err.name : '';
      const denied = errName === 'NotAllowedError' || errName === 'PermissionDeniedError';
      if (denied) {
        setHasCameraPermission(false);
      }
      setUiState((prev) => ({
        ...prev,
        isDetectorActive: false,
        isCameraTransitioning: false,
        cameraError: denied
          ? 'Permiso de cámara requerido o revocado'
          : 'Error al iniciar la cámara frontal',
      }));
    }
  }, [runAnalysisLoop]);

  // Support ?autostart=1 for automated flows
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('autostart') === '1') {
      void startDetector();
    }
  }, [startDetector]);

  const handleToggleSoftPause = useCallback(() => {
    const processor = processorRef.current;
    if (!processor) return;
    const paused = processor.toggleUserSoftPause();
    if (paused) {
      wandCursorBus.publish({
        visible: false,
        x: 0.5,
        y: 0.5,
        isClickLocked: false,
        isDragging: false,
        curlProgress: 0,
        lastClickTimestamp: 0,
      });
    }
    setUiState((prev) => ({
      ...prev,
      telemetry: {
        ...prev.telemetry,
        isUserSoftPaused: paused,
        ...(paused
          ? {
              isWandActive: false,
              isWandClickLocked: false,
              isWandDragging: false,
              pointerPosition: null,
            }
          : {}),
        pipelineStage: paused
          ? PipelineStage.SLEEP_USER_PAUSED
          : PipelineStage.ACTIVE_TRACKING,
      },
    }));
  }, []);

  const handleToggleBackground = useCallback(
    async (enable: boolean) => {
      if (enable) {
        if (!isActiveRef.current) {
          await startDetector();
        }
        if (isActiveRef.current) {
          setUiState((prev) => ({ ...prev, isBackgroundRunning: true }));
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            try {
              activeNotificationRef.current?.close();
              activeNotificationRef.current = new Notification('GestoCam activo', {
                body: 'El detector de gestos sigue funcionando.',
                tag: 'gestocam-active',
              });
            } catch {
              // Notification constructor can fail in some PWA/sandbox frames
            }
          }
          void tryEnterPictureInPicture(videoRef.current);
        }
      } else {
        activeNotificationRef.current?.close();
        activeNotificationRef.current = null;
        void tryExitPictureInPicture();
        setUiState((prev) => ({ ...prev, isBackgroundRunning: false }));
      }
    },
    [startDetector],
  );

  const handleEnableAccessibility = useCallback(() => {
    try {
      localStorage.setItem(STORAGE_KEY_ACCESSIBILITY, 'true');
    } catch {
      // Ignore storage error
    }
    setUiState((prev) => ({ ...prev, isAccessibilityEnabled: true }));
  }, []);

  const handleChangeWandMode = useCallback((mode: WandPointerMode) => {
    try {
      localStorage.setItem(STORAGE_KEY_WAND_MODE, mode);
    } catch {
      // Ignore storage error
    }
    settingsRef.current = { ...settingsRef.current, wandPointerMode: mode };
    processorRef.current?.updateWandMode(mode);
    setUiState((prev) => ({
      ...prev,
      wandPointerMode: mode,
      telemetry: {
        ...prev.telemetry,
        wandMode: mode,
        ...(mode === WandPointerMode.OFF
          ? {
              isWandActive: false,
              isWandClickLocked: false,
              isWandDragging: false,
              pointerPosition: null,
              wandEntryProgress: 0,
              wandCurlProgress: 0,
            }
          : {}),
      },
    }));
    if (mode === WandPointerMode.OFF) {
      wandCursorBus.publish({
        visible: false,
        x: 0.5,
        y: 0.5,
        isClickLocked: false,
        isDragging: false,
        curlProgress: 0,
        lastClickTimestamp: 0,
      });
    }
  }, []);

  const handleRequestNotificationPermission = useCallback(async (): Promise<boolean> => {
    if (typeof Notification === 'undefined') {
      setHasNotificationPermission(false);
      return false;
    }
    if (Notification.permission === 'granted') {
      setHasNotificationPermission(true);
      return true;
    }
    if (Notification.permission === 'denied') {
      setHasNotificationPermission(false);
      return false;
    }
    try {
      const status = await Notification.requestPermission();
      const granted = status === 'granted';
      setHasNotificationPermission(granted);
      return granted;
    } catch {
      setHasNotificationPermission(false);
      return false;
    }
  }, []);

  return (
    <div className="min-h-screen w-full bg-[#090E14] text-[#F0F6FC] flex flex-col">
      {/* CenterAlignedTopAppBar */}
      <header className="w-full h-16 bg-[#090E14] flex items-center justify-center shrink-0">
        <h1 className="font-display text-[18px] leading-[24px] font-semibold text-[#F0F6FC] tracking-tight">
          GestoCam
        </h1>
      </header>

      <main className="flex-1 w-full">
        <DetectorScreen
          uiState={uiState}
          hasCameraPermission={hasCameraPermission}
          hasNotificationPermission={hasNotificationPermission}
          videoRef={videoRef}
          controlState={controlState}
          onStartDetector={() => {
            void startDetector();
          }}
          onStopDetector={stopCameraStream}
          onToggleSoftPause={handleToggleSoftPause}
          onToggleBackground={(enable) => {
            void handleToggleBackground(enable);
          }}
          onEnableAccessibility={handleEnableAccessibility}
          onRequestNotificationPermission={handleRequestNotificationPermission}
          onDownloadHandModel={() => {
            void handleDownloadHandModel();
          }}
          onCancelDownloadHandModel={handleCancelDownloadHandModel}
          onExecuteControlAction={executeControlAction}
          onSelectControlPage={handleSelectControlPage}
          onChangeWandMode={handleChangeWandMode}
        />
      </main>

      <WandCursorOverlay
        visible={
          uiState.isDetectorActive &&
          !uiState.telemetry.isUserSoftPaused &&
          uiState.telemetry.isWandActive
        }
        cursorPosition={uiState.telemetry.pointerPosition}
        isClickLocked={uiState.telemetry.isWandClickLocked}
        isDragging={uiState.telemetry.isWandDragging}
        curlProgress={uiState.telemetry.wandCurlProgress}
        lastClickTimestamp={uiState.telemetry.lastWandClickTimestamp}
      />
    </div>
  );
}
