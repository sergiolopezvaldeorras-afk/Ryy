import { useEffect, useRef, useState } from 'react';
import type { NormalizedPoint } from '../model/gestureModels';

export interface WandCursorFrame {
  visible: boolean;
  x: number;
  y: number;
  isClickLocked: boolean;
  isDragging: boolean;
  curlProgress: number;
  lastClickTimestamp: number;
}

type WandCursorListener = (frame: WandCursorFrame) => void;

class WandCursorBus {
  private readonly listeners = new Set<WandCursorListener>();
  private latest: WandCursorFrame = {
    visible: false,
    x: 0.5,
    y: 0.5,
    isClickLocked: false,
    isDragging: false,
    curlProgress: 0,
    lastClickTimestamp: 0,
  };

  publish(frame: WandCursorFrame): void {
    this.latest = frame;
    for (const listener of this.listeners) {
      listener(frame);
    }
  }

  subscribe(listener: WandCursorListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getLatest(): WandCursorFrame {
    return this.latest;
  }
}

export const wandCursorBus = new WandCursorBus();

interface WandCursorOverlayProps {
  visible: boolean;
  cursorPosition: NormalizedPoint | null;
  isClickLocked: boolean;
  isDragging?: boolean;
  curlProgress: number;
  lastClickTimestamp: number;
}

const RADIUS = 17;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function WandCursorOverlay({
  visible,
  cursorPosition,
  isClickLocked,
  isDragging = false,
  curlProgress,
  lastClickTimestamp,
}: WandCursorOverlayProps) {
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const curlArcRef = useRef<SVGCircleElement | null>(null);
  const curlProgressRef = useRef(curlProgress);
  const isDraggingRef = useRef(isDragging);
  const targetRef = useRef<{ x: number; y: number }>({
    x: cursorPosition?.x ?? 0.5,
    y: cursorPosition?.y ?? 0.5,
  });
  const renderRef = useRef<{ x: number; y: number; initialized: boolean }>({
    x: cursorPosition?.x ?? 0.5,
    y: cursorPosition?.y ?? 0.5,
    initialized: Boolean(cursorPosition),
  });

  const [liveState, setLiveState] = useState<{
    visible: boolean;
    isClickLocked: boolean;
    isDragging: boolean;
    lastClickTimestamp: number;
  }>({
    visible: visible && cursorPosition !== null,
    isClickLocked,
    isDragging,
    lastClickTimestamp,
  });

  const [rippleKey, setRippleKey] = useState(0);
  const [showRipple, setShowRipple] = useState(false);

  const syncCurlArcDom = (nextProgress: number, nextDragging: boolean) => {
    const arcEl = curlArcRef.current;
    if (!arcEl) return;
    const clamped = Math.min(1, Math.max(0, nextProgress));
    const showArc = !nextDragging && clamped > 0.04;
    arcEl.style.opacity = showArc ? '1' : '0';
    if (showArc) {
      arcEl.setAttribute('stroke-dashoffset', (CIRCUMFERENCE * (1 - clamped)).toFixed(2));
    }
  };

  // Keep React fallback props synced when parent toggles visibility/mode/props
  useEffect(() => {
    if (cursorPosition) {
      targetRef.current.x = cursorPosition.x;
      targetRef.current.y = cursorPosition.y;
      if (!renderRef.current.initialized) {
        renderRef.current.x = cursorPosition.x;
        renderRef.current.y = cursorPosition.y;
        renderRef.current.initialized = true;
      }
    }
    curlProgressRef.current = curlProgress;
    isDraggingRef.current = isDragging;
    syncCurlArcDom(curlProgress, isDragging);

    setLiveState((prev) => {
      const nextVis = visible && cursorPosition !== null;
      if (
        prev.visible === nextVis &&
        prev.isClickLocked === isClickLocked &&
        prev.isDragging === isDragging &&
        prev.lastClickTimestamp === lastClickTimestamp
      ) {
        return prev;
      }
      return {
        visible: nextVis,
        isClickLocked,
        isDragging,
        lastClickTimestamp,
      };
    });
  }, [visible, cursorPosition, isClickLocked, isDragging, curlProgress, lastClickTimestamp]);

  // High-frequency target subscription: updates coordinates & curl ring without React re-renders
  useEffect(() => {
    return wandCursorBus.subscribe((frame) => {
      targetRef.current.x = frame.x;
      targetRef.current.y = frame.y;
      curlProgressRef.current = frame.curlProgress;
      isDraggingRef.current = frame.isDragging;
      syncCurlArcDom(frame.curlProgress, frame.isDragging);

      if (!frame.visible) {
        renderRef.current.initialized = false;
      } else if (!renderRef.current.initialized) {
        renderRef.current.x = frame.x;
        renderRef.current.y = frame.y;
        renderRef.current.initialized = true;
      }

      setLiveState((prev) => {
        if (
          prev.visible === frame.visible &&
          prev.isClickLocked === frame.isClickLocked &&
          prev.isDragging === frame.isDragging &&
          prev.lastClickTimestamp === frame.lastClickTimestamp
        ) {
          return prev;
        }
        return {
          visible: frame.visible,
          isClickLocked: frame.isClickLocked,
          isDragging: frame.isDragging,
          lastClickTimestamp: frame.lastClickTimestamp,
        };
      });
    });
  }, []);

  // Dedicated 60/120fps rAF compositor-layer interpolation loop
  useEffect(() => {
    if (!liveState.visible) return;

    let rafId = 0;
    let lastTs = performance.now();

    const applyDomTransform = (nx: number, ny: number) => {
      const el = cursorRef.current;
      if (!el) return;
      const px = nx * window.innerWidth;
      const py = ny * window.innerHeight;
      el.style.transform = `translate3d(${px.toFixed(2)}px, ${py.toFixed(2)}px, 0) translate(-50%, -50%)`;
    };

    applyDomTransform(renderRef.current.x, renderRef.current.y);
    syncCurlArcDom(curlProgressRef.current, isDraggingRef.current);

    const tick = (now: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;

      const alpha = 1 - Math.exp(-dtSec * 36);
      const tx = targetRef.current.x;
      const ty = targetRef.current.y;

      const dx = tx - renderRef.current.x;
      const dy = ty - renderRef.current.y;

      if (Math.hypot(dx, dy) < 0.0002) {
        renderRef.current.x = tx;
        renderRef.current.y = ty;
      } else {
        renderRef.current.x += dx * alpha;
        renderRef.current.y += dy * alpha;
      }

      applyDomTransform(renderRef.current.x, renderRef.current.y);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [liveState.visible]);

  useEffect(() => {
    if (liveState.lastClickTimestamp <= 0) return;
    setRippleKey((k) => k + 1);
    setShowRipple(true);
    const timer = window.setTimeout(() => setShowRipple(false), 360);
    return () => window.clearTimeout(timer);
  }, [liveState.lastClickTimestamp]);

  if (!liveState.visible) {
    return null;
  }

  const dragging = liveState.isDragging;
  const lockedOrCurling = liveState.isClickLocked;
  const accentColor = dragging ? '#FFB300' : lockedOrCurling ? '#00E676' : '#00E5FF';
  const initialCurl = Math.min(1, Math.max(0, curlProgressRef.current));
  const initialShowCurl = !dragging && initialCurl > 0.04;
  const initialDashOffset = CIRCUMFERENCE * (1 - initialCurl);

  return (
    <div
      data-testid="wand_cursor_overlay"
      data-dragging={dragging ? 'true' : 'false'}
      aria-hidden="true"
      className="fixed inset-0 pointer-events-none z-50 overflow-hidden"
    >
      <div
        ref={cursorRef}
        className="absolute left-0 top-0 will-change-transform"
        style={{
          transform: `translate3d(${renderRef.current.x * (typeof window !== 'undefined' ? window.innerWidth : 1000)}px, ${renderRef.current.y * (typeof window !== 'undefined' ? window.innerHeight : 1000)}px, 0) translate(-50%, -50%)`,
        }}
      >
        {showRipple && (
          <span
            key={rippleKey}
            className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-14 h-14 rounded-full border-2 border-[#00E676] animate-ping opacity-75"
          />
        )}

        <svg width="52" height="52" viewBox="0 0 52 52" className="drop-shadow-[0_2px_8px_rgba(0,0,0,0.65)]">
          {dragging && (
            <circle
              cx="26"
              cy="26"
              r={22}
              fill="rgba(255, 179, 0, 0.14)"
              stroke="#FFB300"
              strokeOpacity="0.65"
              strokeWidth="1.6"
              strokeDasharray="4 3"
            />
          )}
          {/* Outer contrast ring */}
          <circle
            cx="26"
            cy="26"
            r={RADIUS}
            fill={dragging ? 'rgba(255, 179, 0, 0.22)' : 'rgba(6, 10, 15, 0.35)'}
            stroke="rgba(6, 10, 15, 0.9)"
            strokeWidth="4.5"
          />
          {/* Base targeting ring */}
          <circle
            cx="26"
            cy="26"
            r={RADIUS}
            fill="none"
            stroke={accentColor}
            strokeOpacity={dragging || lockedOrCurling ? 0.55 : 0.9}
            strokeWidth={dragging ? 2.8 : 2.4}
          />
          {/* Live inward curl arc mutated directly at camera framerate without React commits */}
          <circle
            ref={curlArcRef}
            cx="26"
            cy="26"
            r={RADIUS}
            fill="none"
            stroke="#00E676"
            strokeWidth="3.4"
            strokeLinecap="round"
            strokeDasharray={CIRCUMFERENCE}
            strokeDashoffset={initialDashOffset}
            style={{ opacity: initialShowCurl ? 1 : 0 }}
            transform="rotate(-90 26 26)"
          />
          {/* Center dot */}
          <circle cx="26" cy="26" r={dragging ? 6.4 : liveState.isClickLocked ? 5.2 : 4.2} fill="#060A0F" />
          <circle cx="26" cy="26" r={dragging ? 4.8 : liveState.isClickLocked ? 3.8 : 2.8} fill={accentColor} />
        </svg>
      </div>
    </div>
  );
}
