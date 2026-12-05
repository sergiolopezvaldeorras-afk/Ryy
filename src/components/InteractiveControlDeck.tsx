import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Home, LayoutGrid, Pause, Play } from 'lucide-react';
import {
  CONTROLLED_PAGES,
  type DeviceControlState,
} from '../control/webActionExecutor';
import { DeviceAction, GestureType } from '../model/gestureModels';

interface InteractiveControlDeckProps {
  controlState: DeviceControlState;
  onExecuteAction: (action: DeviceAction, gesture?: GestureType | null) => void;
  onSelectPage: (index: number) => void;
}

export function InteractiveControlDeck({
  controlState,
  onExecuteAction,
  onSelectPage,
}: InteractiveControlDeckProps) {
  const mediaVideoRef = useRef<HTMLVideoElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const isPlayingRef = useRef(controlState.isMediaPlaying);
  isPlayingRef.current = controlState.isMediaPlaying;
  const [mediaActualPlaying, setMediaActualPlaying] = useState(controlState.isMediaPlaying);
  const [mediaProgress, setMediaProgress] = useState(32);
  const [isScrubbing, setIsScrubbing] = useState(false);

  // Back a real <video data-gestocam-media="true"> element with a lightweight procedural canvas stream
  // so FIST_GRAB genuinely pauses and resumes an active HTMLMediaElement in any browser without external files.
  useEffect(() => {
    const videoEl = mediaVideoRef.current;
    if (!videoEl) return;

    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext('2d');
    let phase = 0;
    let rafId = 0;
    let drawnOnce = false;

    const renderFrame = () => {
      if (ctx && (isPlayingRef.current || !drawnOnce)) {
        drawnOnce = true;
        phase += 0.06;
        ctx.fillStyle = '#09121B';
        ctx.fillRect(0, 0, 160, 90);
        for (let i = 0; i < 12; i++) {
          const barH = 14 + Math.abs(Math.sin(phase + i * 0.5)) * 46;
          ctx.fillStyle = i % 2 === 0 ? '#00E5FF' : '#00E676';
          ctx.fillRect(14 + i * 11, (90 - barH) * 0.5, 6, barH);
        }
      }
      rafId = requestAnimationFrame(renderFrame);
    };
    rafId = requestAnimationFrame(renderFrame);

    if (typeof canvas.captureStream === 'function') {
      try {
        videoEl.srcObject = canvas.captureStream(15);
        if (controlState.isMediaPlaying) {
          void videoEl.play().catch(() => {});
        }
      } catch {
        // Fallback silently if captureStream unsupported
      }
    }

    return () => {
      cancelAnimationFrame(rafId);
      if (videoEl.srcObject instanceof MediaStream) {
        videoEl.srcObject.getTracks().forEach((t) => t.stop());
        videoEl.srcObject = null;
      }
    };
    // Only create stream once on mount; play/pause synced below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const videoEl = mediaVideoRef.current;
    if (!videoEl) return;
    if (controlState.isMediaPlaying) {
      void videoEl.play().catch(() => {});
    } else {
      videoEl.pause();
    }
    setMediaActualPlaying(controlState.isMediaPlaying);
  }, [controlState.isMediaPlaying]);

  useEffect(() => {
    if (!mediaActualPlaying || isScrubbing) return;
    const timer = window.setInterval(() => {
      setMediaProgress((prev) => (prev >= 100 ? 0 : Number((prev + 0.5).toFixed(1))));
    }, 300);
    return () => window.clearInterval(timer);
  }, [mediaActualPlaying, isScrubbing]);

  const updateProgressFromClientX = (clientX: number) => {
    const track = scrubberRef.current;
    if (!track || clientX <= 0) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100));
    setMediaProgress(Math.round(pct));
  };

  useEffect(() => {
    if (!isScrubbing) return;
    const onMove = (ev: PointerEvent) => {
      updateProgressFromClientX(ev.clientX);
    };
    const onUp = (ev: PointerEvent) => {
      updateProgressFromClientX(ev.clientX);
      setIsScrubbing(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [isScrubbing]);

  const currentPage = CONTROLLED_PAGES[controlState.currentPageIndex] ?? CONTROLLED_PAGES[0];

  return (
    <section
      data-testid="interactive_control_deck"
      aria-label="Control activo en vivo"
      className="rounded-[18px] bg-[#101822] border border-[#2A3B4F] p-3.5 flex flex-col gap-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[14px] leading-[20px] font-semibold text-[#F0F6FC]">
            Control en vivo
          </h2>
          <p
            data-testid="control_last_effect"
            className="text-[12px] leading-[16px] text-[#9FB0C3] truncate"
          >
            {controlState.lastActionEffect ?? 'Los gestos controlan esta vista y tu multimedia'}
          </p>
        </div>
        <span
          data-testid="control_action_count"
          className="px-2.5 py-1 rounded-full bg-[#182330] border border-[#2A3B4F] font-mono-hud text-[10px] font-medium text-[#00E5FF] shrink-0"
        >
          {controlState.currentPageIndex + 1}/{CONTROLLED_PAGES.length}
        </span>
      </div>

      {/* Recents Switcher Overlay when AIR_PUSH triggers GLOBAL_RECENTS */}
      {controlState.isRecentsOpen ? (
        <div
          data-testid="recents_gallery_panel"
          className="rounded-[14px] bg-[#0B1118] border border-[#00E5FF]/40 p-2.5 flex flex-col gap-2"
        >
          <div className="flex items-center justify-between">
            <span className="font-mono-hud text-[11px] font-medium text-[#00E5FF] flex items-center gap-1.5">
              <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />
              Apps y vistas recientes
            </span>
            <button
              type="button"
              onClick={() => onExecuteAction(DeviceAction.GLOBAL_RECENTS, GestureType.THREE_FINGERS)}
              className="text-[11px] text-[#9FB0C3] hover:text-[#F0F6FC] cursor-pointer px-2 py-0.5 rounded"
            >
              Cerrar
            </button>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {CONTROLLED_PAGES.map((page, idx) => {
              const selected = idx === controlState.currentPageIndex;
              return (
                <button
                  key={page.id}
                  type="button"
                  data-testid={`recents_card_${page.id}`}
                  onClick={() => onSelectPage(idx)}
                  className={`text-left rounded-[10px] p-2 border transition-colors cursor-pointer ${
                    selected
                      ? 'bg-[#003640]/80 border-[#00E5FF] text-[#F0F6FC]'
                      : 'bg-[#182330] border-[#2A3B4F] text-[#9FB0C3] hover:border-[#00E5FF]/50'
                  }`}
                >
                  <p className="text-[11px] font-semibold text-[#F0F6FC] truncate">{page.title}</p>
                  <p className="text-[10px] text-[#9FB0C3] truncate">{page.badge}</p>
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div
          data-testid="controlled_page_card"
          className="rounded-[14px] bg-[#182330] border border-[#2A3B4F]/80 p-3 flex flex-col gap-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="px-2 py-0.5 rounded-full bg-[#003640] text-[#00E5FF] font-mono-hud text-[10px] font-medium">
              {currentPage.badge}
            </span>
            <span className="text-[11px] text-[#9FB0C3]">{currentPage.subtitle}</span>
          </div>
          <p data-testid="controlled_page_title" className="text-[14px] font-semibold text-[#F0F6FC]">
            {currentPage.title}
          </p>
          <p className="text-[12px] leading-[17px] text-[#9FB0C3]">{currentPage.content}</p>
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <button
              type="button"
              data-testid="control_back_button"
              onClick={() => onExecuteAction(DeviceAction.GLOBAL_BACK, GestureType.SWIPE_LEFT)}
              className="px-2.5 py-1.5 rounded-[10px] bg-[#101822] border border-[#2A3B4F] text-[12px] font-medium text-[#F0F6FC] hover:border-[#00E5FF]/60 flex items-center gap-1 cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
              Atrás
            </button>
            <button
              type="button"
              data-testid="control_home_button"
              onClick={() => onExecuteAction(DeviceAction.GLOBAL_HOME, GestureType.PEACE_V)}
              className="px-2.5 py-1.5 rounded-[10px] bg-[#101822] border border-[#2A3B4F] text-[12px] font-medium text-[#F0F6FC] hover:border-[#00E5FF]/60 flex items-center gap-1 cursor-pointer"
            >
              <Home className="w-3.5 h-3.5" aria-hidden="true" />
              Inicio
            </button>
            <button
              type="button"
              data-testid="control_recents_button"
              onClick={() => onExecuteAction(DeviceAction.GLOBAL_RECENTS, GestureType.THREE_FINGERS)}
              className="px-2.5 py-1.5 rounded-[10px] bg-[#101822] border border-[#2A3B4F] text-[12px] font-medium text-[#F0F6FC] hover:border-[#00E5FF]/60 flex items-center gap-1 cursor-pointer"
            >
              <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />
              Apps
            </button>
            <button
              type="button"
              data-testid="control_next_button"
              onClick={() =>
                onExecuteAction(DeviceAction.TOUCH_SWIPE_LEFT, GestureType.SWIPE_RIGHT)
              }
              className="ml-auto px-2.5 py-1.5 rounded-[10px] bg-[#003640] text-[12px] font-semibold text-[#00E5FF] hover:brightness-110 flex items-center gap-1 cursor-pointer"
            >
              Pasar página
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Real HTML5 Media Element controlled by FIST_GRAB + draggable timeline scrubber */}
      <div className="rounded-[14px] bg-[#182330] border border-[#2A3B4F]/80 px-3 py-2.5 flex flex-col gap-2">
        <div className="flex items-center gap-3">
          <video
            ref={mediaVideoRef}
            data-gestocam-media="true"
            data-testid="controlled_media_video"
            muted
            playsInline
            loop
            onPlay={() => setMediaActualPlaying(true)}
            onPause={() => setMediaActualPlaying(false)}
            className="w-14 h-9 rounded-[8px] bg-[#09121B] object-cover shrink-0 border border-[#2A3B4F]"
          />
          <div className="flex-1 min-w-0">
            <p className="text-[12px] font-semibold text-[#F0F6FC] truncate">
              Reproductor multimedia
            </p>
            <p
              data-testid="controlled_media_status"
              className={`text-[11px] ${mediaActualPlaying ? 'text-[#00E676]' : 'text-[#FFB300]'}`}
            >
              {mediaActualPlaying ? 'Reproduciendo · Puño para pausar' : 'Pausado · Puño para reanudar'}
            </p>
          </div>
          <button
            type="button"
            data-testid="control_media_toggle_button"
            aria-label={mediaActualPlaying ? 'Pausar vídeo' : 'Reanudar vídeo'}
            onClick={() => onExecuteAction(DeviceAction.MEDIA_PLAY_PAUSE, GestureType.FIST_GRAB)}
            className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer transition-colors ${
              mediaActualPlaying
                ? 'bg-[#00391D] text-[#00E676]'
                : 'bg-[#3E2800] text-[#FFB300]'
            }`}
          >
            {mediaActualPlaying ? (
              <Pause className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Play className="w-4 h-4" aria-hidden="true" />
            )}
          </button>
        </div>

        <div className="flex items-center gap-2.5">
          <div
            ref={scrubberRef}
            role="slider"
            tabIndex={0}
            data-testid="control_media_scrubber"
            aria-label="Posición de reproducción"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(mediaProgress)}
            onPointerDown={(e) => {
              e.preventDefault();
              setIsScrubbing(true);
              updateProgressFromClientX(e.clientX);
            }}
            onClick={(e) => {
              updateProgressFromClientX(e.clientX);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight') {
                setMediaProgress((p) => Math.min(100, p + 5));
              } else if (e.key === 'ArrowLeft') {
                setMediaProgress((p) => Math.max(0, p - 5));
              }
            }}
            className="relative flex-1 h-5 flex items-center cursor-pointer touch-none select-none"
          >
            <div className="w-full h-1.5 rounded-full bg-[#0B1118] overflow-hidden">
              <div
                className={`h-full rounded-full transition-[width] duration-75 ${
                  isScrubbing ? 'bg-[#FFB300]' : 'bg-[#00E5FF]'
                }`}
                style={{ width: `${mediaProgress}%` }}
              />
            </div>
            <span
              className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full border-2 border-[#090E14] shadow ${
                isScrubbing ? 'bg-[#FFB300] scale-110' : 'bg-[#00E5FF]'
              }`}
              style={{ left: `${mediaProgress}%` }}
            />
          </div>
          <span
            data-testid="control_media_progress_label"
            className="font-mono-hud text-[10px] text-[#9FB0C3] w-8 text-right tabular-nums shrink-0"
          >
            {Math.round(mediaProgress)}%
          </span>
        </div>
      </div>
    </section>
  );
}
