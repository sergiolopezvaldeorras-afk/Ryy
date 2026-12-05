import { useEffect, useRef, useState, type RefObject } from 'react';
import { mapNormalizedXToCanvas } from '../control/webActionExecutor';
import {
  DEVICE_ACTION_METADATA,
  type DetectorTelemetry,
  defaultActionFor,
  GestureType,
  type HandModelState,
  PipelineStage,
} from '../model/gestureModels';
import { CameraSwitchIcon, GestureIcon, SensorsIcon, VideocamOffIcon } from './GestureIcon';

interface CameraHudViewProps {
  isDetectorActive: boolean;
  hasCameraPermission: boolean;
  isBackgroundRunning: boolean;
  isCameraYielded: boolean;
  telemetry: DetectorTelemetry;
  handModelState?: HandModelState;
  cameraError: string | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  mirrorHorizontal?: boolean;
  aspectClassName?: string;
}

export function CameraHudView({
  isDetectorActive,
  hasCameraPermission,
  isBackgroundRunning,
  isCameraYielded,
  telemetry,
  handModelState,
  cameraError,
  videoRef,
  mirrorHorizontal = true,
  aspectClassName = 'aspect-[16/9]',
}: CameraHudViewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasTick, setCanvasTick] = useState(0);
  const [bannerState, setBannerState] = useState<{
    visible: boolean;
    label: string | null;
    gesture: GestureType | null;
  }>({ visible: false, label: null, gesture: null });
  const lastShownTsRef = useRef<number>(telemetry.lastDetectionTimestamp);
  const lastShownElapsedRef = useRef<number>(telemetry.lastDetectionElapsedMs);
  const lastShownWandClickTsRef = useRef<number>(telemetry.lastWandClickTimestamp);

  useEffect(() => {
    if (!isDetectorActive) {
      setBannerState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    }
  }, [isDetectorActive]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setCanvasTick((t) => t + 1));
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [isDetectorActive]);

  useEffect(() => {
    if (!isDetectorActive) return;
    const wandClickTs = telemetry.lastWandClickTimestamp;
    if (
      wandClickTs > lastShownWandClickTsRef.current &&
      Date.now() - wandClickTs >= 0 &&
      Date.now() - wandClickTs <= 2500
    ) {
      lastShownWandClickTsRef.current = wandClickTs;
      setBannerState({ visible: true, label: 'Clic con varita', gesture: null });
      const timer = window.setTimeout(() => {
        setBannerState((prev) => ({ ...prev, visible: false }));
      }, 1100);
      return () => window.clearTimeout(timer);
    }

    const elapsed = telemetry.lastDetectionElapsedMs;
    const ts = telemetry.lastDetectionTimestamp;
    const detected = telemetry.lastDetectedGesture;
    const customName = telemetry.lastCustomGestureName;

    const nowPerf = performance.now();
    const isFresh =
      elapsed > 0
        ? elapsed > lastShownElapsedRef.current && nowPerf - elapsed >= 0 && nowPerf - elapsed <= 2500
        : ts > lastShownTsRef.current && Date.now() - ts >= 0 && Date.now() - ts <= 2500;

    if ((detected || customName) && isFresh) {
      if (elapsed > 0) lastShownElapsedRef.current = elapsed;
      lastShownTsRef.current = ts;
      const actionLabel = detected
        ? DEVICE_ACTION_METADATA[defaultActionFor(detected)].displayName
        : null;
      const label = customName ?? actionLabel ?? null;
      setBannerState({ visible: true, label, gesture: detected });
      const timer = window.setTimeout(() => {
        setBannerState((prev) => ({ ...prev, visible: false }));
      }, 1300);
      return () => window.clearTimeout(timer);
    }
  }, [
    isDetectorActive,
    telemetry.lastDetectionTimestamp,
    telemetry.lastDetectionElapsedMs,
    telemetry.lastDetectedGesture,
    telemetry.lastCustomGestureName,
    telemetry.lastWandClickTimestamp,
  ]);

  // Draw HUD brackets, 21-point hand skeleton, and hold progress ring on canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    if (hasCameraPermission && isDetectorActive && (!cameraError || isCameraYielded)) {
      const srcW = telemetry.frameWidth > 0 ? telemetry.frameWidth : 640;
      const srcH = telemetry.frameHeight > 0 ? telemetry.frameHeight : 480;
      const previewScale = Math.max(w / srcW, h / srcH);
      const drawnW = srcW * previewScale;
      const drawnH = srcH * previewScale;
      const offsetX = (w - drawnW) * 0.5;
      const offsetY = (h - drawnH) * 0.5;

      const mapX = (nx: number) => mapNormalizedXToCanvas(nx, offsetX, drawnW);
      const mapY = (ny: number) => offsetY + ny * drawnH;

      // Subtle corner framing brackets
      const bracketLen = 22;
      const inset = 14;
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.45)';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      // Top-left
      ctx.moveTo(inset, inset + bracketLen);
      ctx.lineTo(inset, inset);
      ctx.lineTo(inset + bracketLen, inset);
      // Top-right
      ctx.moveTo(w - inset - bracketLen, inset);
      ctx.lineTo(w - inset, inset);
      ctx.lineTo(w - inset, inset + bracketLen);
      // Bottom-left
      ctx.moveTo(inset, h - inset - bracketLen);
      ctx.lineTo(inset, h - inset);
      ctx.lineTo(inset + bracketLen, h - inset);
      // Bottom-right
      ctx.moveTo(w - inset - bracketLen, h - inset);
      ctx.lineTo(w - inset, h - inset);
      ctx.lineTo(w - inset, h - inset - bracketLen);
      ctx.stroke();

      // 21-point hand skeleton
      const pts = telemetry.handPoints;
      if (pts.length === 21) {
        ctx.strokeStyle = 'rgba(0, 230, 118, 0.85)';
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        for (const [a, b] of telemetry.handConnections) {
          if (pts[a] && pts[b]) {
            ctx.moveTo(mapX(pts[a].x), mapY(pts[a].y));
            ctx.lineTo(mapX(pts[b].x), mapY(pts[b].y));
          }
        }
        ctx.stroke();

        pts.forEach((pt, idx) => {
          const cx = mapX(pt.x);
          const cy = mapY(pt.y);
          const isIndexTip = idx === 8;
          const isTip = idx === 4 || isIndexTip || idx === 12 || idx === 16 || idx === 20;
          const isWandTipHighlight =
            isIndexTip && (telemetry.isWandActive || telemetry.isOnlyIndexPose);
          const jointColor =
            idx === 0
              ? '#FFB300'
              : isWandTipHighlight
                ? telemetry.isWandDragging
                  ? '#FFB300'
                  : telemetry.isWandClickLocked
                    ? '#00E676'
                    : '#00E5FF'
                : isTip
                  ? '#00E5FF'
                  : '#00E676';

          if (isWandTipHighlight) {
            ctx.strokeStyle = telemetry.isWandDragging
              ? '#FFB300'
              : telemetry.isWandClickLocked
                ? '#00E676'
                : '#00E5FF';
            ctx.lineWidth = telemetry.isWandDragging ? 2.6 : 2;
            ctx.beginPath();
            ctx.arc(cx, cy, telemetry.isWandDragging ? 13 : 11, 0, Math.PI * 2);
            ctx.stroke();

            if (!telemetry.isWandActive && telemetry.wandEntryProgress > 0.04) {
              ctx.strokeStyle = '#00E676';
              ctx.lineWidth = 3;
              ctx.beginPath();
              ctx.arc(
                cx,
                cy,
                14,
                -Math.PI / 2,
                -Math.PI / 2 + Math.PI * 2 * telemetry.wandEntryProgress,
              );
              ctx.stroke();
            }
          }

          ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
          ctx.beginPath();
          ctx.arc(cx, cy, isWandTipHighlight ? 6 : isTip ? 4.6 : 3.4, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = jointColor;
          ctx.beginPath();
          ctx.arc(cx, cy, isWandTipHighlight ? 4.4 : isTip ? 3.2 : 2.2, 0, Math.PI * 2);
          ctx.fill();
        });
      }

      // Open palm hold progress ring
      if (telemetry.holdProgress > 0.05) {
        const radius = 42;
        const startAngle = -Math.PI / 2;
        const endAngle = startAngle + Math.PI * 2 * telemetry.holdProgress;
        ctx.strokeStyle = '#00E676';
        ctx.lineWidth = 5;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(w / 2, h / 2, radius, startAngle, endAngle);
        ctx.stroke();
      }
    }

    ctx.restore();
  }, [
    hasCameraPermission,
    isDetectorActive,
    isCameraYielded,
    cameraError,
    telemetry,
    canvasTick,
  ]);

  const statusDotColor = !isDetectorActive
    ? '#6B7785'
    : telemetry.isUserSoftPaused
      ? '#FFB300'
      : telemetry.pipelineStage === PipelineStage.REFRACTORY
        ? '#00E5FF'
        : '#00E676';

  const stageLabel = !isDetectorActive
    ? 'APAGADO'
    : telemetry.isUserSoftPaused
      ? 'EN PAUSA'
      : isBackgroundRunning
        ? 'FUERA DE APP'
        : 'LISTO';

  const isAiWaiting =
    isDetectorActive && !telemetry.isUserSoftPaused && !telemetry.isMediaPipeActive;

  const handStatusLabel = telemetry.isUserSoftPaused
    ? 'Pausado'
    : isAiWaiting
      ? handModelState?.status === 'downloading'
        ? `IA ${Math.round(handModelState.progress * 100)}%`
        : handModelState?.status === 'ready'
          ? 'Iniciando IA…'
          : 'Falta modelo IA'
      : telemetry.egoMotionSuppressed
        ? 'Estabilizando'
        : telemetry.isWandActive
          ? telemetry.isWandDragging
            ? 'Arrastrando (V)…'
            : telemetry.isWandClickLocked
              ? 'Clic / V…'
              : 'Varita activa'
          : telemetry.isOnlyIndexPose && telemetry.wandEntryProgress > 0.04
            ? 'Activando varita…'
            : telemetry.activeStaticHandPose
              ? telemetry.activeStaticHandPose
              : telemetry.handPoints.length > 0
                ? 'Mano visible'
                : 'Buscando mano';

  const pillTint =
    telemetry.egoMotionSuppressed || telemetry.isUserSoftPaused || isAiWaiting
      ? '#FFB300'
      : telemetry.isWandDragging
        ? '#FFB300'
        : telemetry.isWandActive
          ? '#00E676'
          : '#00E5FF';

  const showLiveFeed =
    hasCameraPermission && isDetectorActive && (!cameraError || isCameraYielded);

  return (
    <div
      data-testid="camera_hud_view"
      className={`relative w-full ${aspectClassName} rounded-[24px] p-[1.5px] overflow-hidden ${
        isDetectorActive
          ? 'bg-gradient-to-br from-[#00E5FF]/70 to-[#00E676]/45'
          : 'bg-gradient-to-br from-[#2A3B4F] to-[#2A3B4F]/50'
      }`}
    >
      <div className="relative w-full h-full rounded-[22.5px] bg-[#060A0F] overflow-hidden">
        {showLiveFeed ? (
          <>
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className={`absolute inset-0 w-full h-full object-cover ${
                mirrorHorizontal ? '-scale-x-100' : ''
              }`}
            />
            <canvas
              ref={canvasRef}
              className="absolute inset-0 w-full h-full pointer-events-none"
            />
            {isCameraYielded && cameraError && (
              <div className="absolute inset-0 bg-[#060A0F]/85 flex flex-col items-center justify-center p-6 text-center">
                <div className="w-[58px] h-[58px] rounded-full bg-[#182330] flex items-center justify-center">
                  <CameraSwitchIcon className="w-7 h-7 text-[#FFB300]" aria-hidden="true" />
                </div>
                <p className="mt-3 text-[16px] font-semibold text-[#F0F6FC]">{cameraError}</p>
              </div>
            )}
          </>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center">
            <div className="w-16 h-16 rounded-full bg-[#182330] flex items-center justify-center">
              {hasCameraPermission ? (
                <CameraSwitchIcon className="w-8 h-8 text-[#00E5FF]" aria-hidden="true" />
              ) : (
                <VideocamOffIcon className="w-8 h-8 text-[#00E5FF]" aria-hidden="true" />
              )}
            </div>
            <p className="mt-3.5 text-[16px] font-semibold leading-[22px] text-[#F0F6FC]">
              {cameraError ??
                (!hasCameraPermission
                  ? 'Necesitamos acceso a la cámara'
                  : 'Cámara apagada')}
            </p>
            <p className="mt-1.5 text-[13px] leading-[19px] text-[#9FB0C3] max-w-[320px]">
              {!hasCameraPermission
                ? 'Permite el uso de la cámara frontal para reconocer tu mano.'
                : 'Pulsa «Empezar» y levanta la mano frente a la cámara.'}
            </p>
          </div>
        )}

        {/* Minimalist Top Status Bar (only 2 clean pills) */}
        <div className="absolute top-0 inset-x-0 p-3.5 flex items-center justify-between pointer-events-none">
          <div
            data-testid="hud_status_pill"
            className="flex items-center gap-1.5 px-2.5 py-[5px] rounded-full bg-[#0B1118]/80 border border-white/15"
          >
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: statusDotColor }}
            />
            <span className="font-mono-hud text-[10px] leading-[14px] font-medium text-white tracking-wide">
              {stageLabel}
            </span>
          </div>

          {isDetectorActive && (
            <div
              data-testid="hud_hand_pill"
              className="flex items-center gap-1.5 px-2.5 py-[5px] rounded-full bg-[#0B1118]/80 border border-white/15"
            >
              <SensorsIcon
                className="w-3.5 h-3.5 shrink-0"
                style={{ color: pillTint }}
                aria-hidden="true"
              />
              <span
                className="font-mono-hud text-[10px] leading-[14px] font-medium"
                style={{ color: pillTint }}
              >
                {handStatusLabel}
              </span>
            </div>
          )}
        </div>

        {/* Center-Bottom Animated Trigger Banner */}
        {bannerState.visible && bannerState.label && (
          <div
            data-testid="gesture_trigger_banner"
            className="absolute bottom-4 left-1/2 -translate-x-1/2 px-4 py-2 rounded-full bg-[#00E676]/92 text-[#002110] shadow-lg flex items-center gap-2 transition-all duration-150"
          >
            {bannerState.gesture && (
              <GestureIcon gesture={bannerState.gesture} className="w-[18px] h-[18px]" />
            )}
            <span className="text-[14px] leading-[20px] font-bold whitespace-nowrap">
              {bannerState.label}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
