import {
  DEVICE_ACTION_METADATA,
  DeviceAction,
  GestureType,
} from '../model/gestureModels';

export interface ControlledPageItem {
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  content: string;
}

export const CONTROLLED_PAGES: readonly ControlledPageItem[] = [
  {
    id: 'home',
    title: 'Menú principal',
    subtitle: 'Vista general del dispositivo',
    badge: 'Inicio',
    content: 'Usa la mano frente a la cámara para pasar páginas, volver atrás, abrir apps o pausar vídeo.',
  },
  {
    id: 'reader',
    title: 'Lectura sin manos',
    subtitle: 'Página 2 · Artículo / Receta',
    badge: 'Lectura',
    content: 'Mueve la mano a tu derecha para avanzar de página o a tu izquierda para retroceder sin tocar la pantalla.',
  },
  {
    id: 'reels',
    title: 'Vídeos y Reels',
    subtitle: 'Página 3 · Contenido multimedia',
    badge: 'Media',
    content: 'Mantén la palma abierta de frente un instante para pausar o reanudar la reproducción en curso.',
  },
  {
    id: 'slides',
    title: 'Presentación',
    subtitle: 'Página 4 · Diapositivas en vivo',
    badge: 'Slides',
    content: 'Empuja la palma hacia la pantalla para abrir la galería de vistas activas y cambiar rápido.',
  },
  {
    id: 'music',
    title: 'Control multimedia',
    subtitle: 'Página 5 · Sesión activa',
    badge: 'Audio',
    content: 'Haz un pellizco rápido con pulgar e índice para volver directo al menú principal.',
  },
];

export interface DeviceControlState {
  currentPageIndex: number;
  historyStack: number[];
  isRecentsOpen: boolean;
  isMediaPlaying: boolean;
  lastAction: DeviceAction | null;
  lastActionLabel: string | null;
  lastActionEffect: string | null;
  lastGesture: GestureType | null;
  actionCount: number;
  lastUpdatedAtMs: number;
}

export function createInitialDeviceControlState(): DeviceControlState {
  return {
    currentPageIndex: 0,
    historyStack: [],
    isRecentsOpen: false,
    isMediaPlaying: true,
    lastAction: null,
    lastActionLabel: null,
    lastActionEffect: null,
    lastGesture: null,
    actionCount: 0,
    lastUpdatedAtMs: 0,
  };
}

export function reduceDeviceControlState(
  prev: DeviceControlState,
  action: DeviceAction,
  gesture: GestureType | null = null,
  nowMs = Date.now(),
): DeviceControlState {
  if (action === DeviceAction.NONE) {
    return prev;
  }

  const label = DEVICE_ACTION_METADATA[action].displayName;
  const totalPages = CONTROLLED_PAGES.length;

  switch (action) {
    case DeviceAction.TOUCH_SWIPE_LEFT: {
      // "Pasar página" -> advance to next page (wraps or advances smoothly)
      const nextIndex = (prev.currentPageIndex + 1) % totalPages;
      const nextHistory = [...prev.historyStack, prev.currentPageIndex].slice(-12);
      return {
        ...prev,
        currentPageIndex: nextIndex,
        historyStack: nextHistory,
        isRecentsOpen: false,
        lastAction: action,
        lastActionLabel: label,
        lastActionEffect: `${CONTROLLED_PAGES[nextIndex].title} (${nextIndex + 1}/${totalPages})`,
        lastGesture: gesture,
        actionCount: prev.actionCount + 1,
        lastUpdatedAtMs: nowMs,
      };
    }

    case DeviceAction.TOUCH_SWIPE_RIGHT: {
      const targetIndex = (prev.currentPageIndex - 1 + totalPages) % totalPages;
      return {
        ...prev,
        currentPageIndex: targetIndex,
        isRecentsOpen: false,
        lastAction: action,
        lastActionLabel: label,
        lastActionEffect: `${CONTROLLED_PAGES[targetIndex].title} (${targetIndex + 1}/${totalPages})`,
        lastGesture: gesture,
        actionCount: prev.actionCount + 1,
        lastUpdatedAtMs: nowMs,
      };
    }

    case DeviceAction.GLOBAL_BACK: {
      if (prev.isRecentsOpen) {
        return {
          ...prev,
          isRecentsOpen: false,
          lastAction: action,
          lastActionLabel: label,
          lastActionEffect: 'Galería cerrada',
          lastGesture: gesture,
          actionCount: prev.actionCount + 1,
          lastUpdatedAtMs: nowMs,
        };
      }
      if (prev.historyStack.length > 0) {
        const nextHistory = prev.historyStack.slice(0, -1);
        const prevIndex = prev.historyStack[prev.historyStack.length - 1];
        return {
          ...prev,
          currentPageIndex: prevIndex,
          historyStack: nextHistory,
          lastAction: action,
          lastActionLabel: label,
          lastActionEffect: `Atrás → ${CONTROLLED_PAGES[prevIndex].title}`,
          lastGesture: gesture,
          actionCount: prev.actionCount + 1,
          lastUpdatedAtMs: nowMs,
        };
      }
      const fallbackIndex = Math.max(0, prev.currentPageIndex - 1);
      return {
        ...prev,
        currentPageIndex: fallbackIndex,
        lastAction: action,
        lastActionLabel: label,
        lastActionEffect:
          prev.currentPageIndex === 0
            ? 'Ya estás en el inicio'
            : `Atrás → ${CONTROLLED_PAGES[fallbackIndex].title}`,
        lastGesture: gesture,
        actionCount: prev.actionCount + 1,
        lastUpdatedAtMs: nowMs,
      };
    }

    case DeviceAction.GLOBAL_HOME: {
      const nextHistory =
        prev.currentPageIndex !== 0
          ? [...prev.historyStack, prev.currentPageIndex].slice(-12)
          : prev.historyStack;
      return {
        ...prev,
        currentPageIndex: 0,
        historyStack: nextHistory,
        isRecentsOpen: false,
        lastAction: action,
        lastActionLabel: label,
        lastActionEffect: 'Inicio (página 1)',
        lastGesture: gesture,
        actionCount: prev.actionCount + 1,
        lastUpdatedAtMs: nowMs,
      };
    }

    case DeviceAction.GLOBAL_RECENTS: {
      const nextOpen = !prev.isRecentsOpen;
      return {
        ...prev,
        isRecentsOpen: nextOpen,
        lastAction: action,
        lastActionLabel: label,
        lastActionEffect: nextOpen ? 'Galería de apps abierta' : 'Galería cerrada',
        lastGesture: gesture,
        actionCount: prev.actionCount + 1,
        lastUpdatedAtMs: nowMs,
      };
    }

    case DeviceAction.MEDIA_PLAY_PAUSE: {
      const nextPlaying = !prev.isMediaPlaying;
      return {
        ...prev,
        isMediaPlaying: nextPlaying,
        lastAction: action,
        lastActionLabel: label,
        lastActionEffect: nextPlaying ? 'Vídeo reanudado' : 'Vídeo pausado',
        lastGesture: gesture,
        actionCount: prev.actionCount + 1,
        lastUpdatedAtMs: nowMs,
      };
    }

    default:
      return {
        ...prev,
        lastAction: action,
        lastActionLabel: label,
        lastActionEffect: label,
        lastGesture: gesture,
        actionCount: prev.actionCount + 1,
        lastUpdatedAtMs: nowMs,
      };
  }
}

/**
 * Pure helper ensuring camera skeleton X aligns identically with <video> CSS mirroring.
 * WebHandLandmarker already transforms lm.x by `mirrorHorizontal ? 1 - lm.x : lm.x`,
 * so HUD rendering must map nx directly without a second inversion.
 */
export function mapNormalizedXToCanvas(
  normalizedX: number,
  offsetX: number,
  drawnWidth: number,
): number {
  return offsetX + normalizedX * drawnWidth;
}

interface AndroidGestoCamBridge {
  executeAction?: (actionName: string, gestureName: string) => boolean;
}

let sharedAudioCtx: AudioContext | null = null;
let sharedBroadcast: BroadcastChannel | null = null;

function getBroadcastChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!sharedBroadcast) {
    try {
      sharedBroadcast = new BroadcastChannel('gestocam-actions');
    } catch {
      return null;
    }
  }
  return sharedBroadcast;
}

export function playActionFeedbackTone(action: DeviceAction): void {
  if (typeof window === 'undefined') return;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;

  try {
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      void sharedAudioCtx.resume().catch(() => {});
    }
    if (sharedAudioCtx.state !== 'running') return;

    const now = sharedAudioCtx.currentTime;
    const osc = sharedAudioCtx.createOscillator();
    const gain = sharedAudioCtx.createGain();
    const freq =
      action === DeviceAction.MEDIA_PLAY_PAUSE
        ? 520
        : action === DeviceAction.GLOBAL_HOME
          ? 660
          : action === DeviceAction.GLOBAL_RECENTS
            ? 580
            : action === DeviceAction.GLOBAL_BACK
              ? 420
              : 740;

    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, now);
    osc.frequency.exponentialRampToValueAtTime(freq * 1.18, now + 0.06);
    gain.gain.setValueAtTime(0.05, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
    osc.connect(gain);
    gain.connect(sharedAudioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.085);
  } catch {
    // Ignore Web Audio restriction errors
  }
}

export function syncHtmlMediaPlayback(shouldPlay: boolean): void {
  if (typeof document === 'undefined') return;
  const mediaEls = document.querySelectorAll<HTMLMediaElement>(
    'video[data-gestocam-media="true"], audio',
  );
  mediaEls.forEach((el) => {
    try {
      if (shouldPlay) {
        void el.play().catch(() => {});
      } else {
        el.pause();
      }
    } catch {
      // Ignore media playback restrictions
    }
  });

  if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
    try {
      navigator.mediaSession.playbackState = shouldPlay ? 'playing' : 'paused';
    } catch {
      // MediaSession optional
    }
  }
}

export function executeBrowserAndBridgeEffects(params: {
  action: DeviceAction;
  gesture: GestureType | null;
  nextState: DeviceControlState;
  hapticFeedback: boolean;
}): { handledByNativeBridge: boolean } {
  const { action, gesture, nextState, hapticFeedback } = params;

  if (hapticFeedback && typeof navigator !== 'undefined' && 'vibrate' in navigator) {
    try {
      navigator.vibrate(45);
    } catch {
      // Desktop browsers ignore vibration
    }
  }

  playActionFeedbackTone(action);

  // Native Android bridge if running inside Android WebView / wrapper
  let handledByNativeBridge = false;
  if (typeof window !== 'undefined') {
    const bridge = (window as unknown as { AndroidGestoCam?: AndroidGestoCamBridge })
      .AndroidGestoCam;
    if (bridge?.executeAction) {
      try {
        handledByNativeBridge = bridge.executeAction(action, gesture ?? '');
      } catch {
        handledByNativeBridge = false;
      }
    }
  }

  // Real browser DOM / Media / Scroll / Broadcast effects
  if (action === DeviceAction.MEDIA_PLAY_PAUSE) {
    syncHtmlMediaPlayback(nextState.isMediaPlaying);
  } else if (action === DeviceAction.GLOBAL_HOME && typeof window !== 'undefined') {
    try {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch {
      window.scrollTo(0, 0);
    }
  } else if (action === DeviceAction.TOUCH_SCROLL_DOWN && typeof window !== 'undefined') {
    window.scrollBy({ top: 280, behavior: 'smooth' });
  } else if (action === DeviceAction.TOUCH_SCROLL_UP && typeof window !== 'undefined') {
    window.scrollBy({ top: -280, behavior: 'smooth' });
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('gestocam:action', {
        detail: {
          action,
          gesture,
          state: nextState,
          timestamp: Date.now(),
        },
      }),
    );
  }

  const bc = getBroadcastChannel();
  if (bc) {
    try {
      bc.postMessage({
        type: 'gestocam_action',
        action,
        gesture,
        currentPageIndex: nextState.currentPageIndex,
        isMediaPlaying: nextState.isMediaPlaying,
        isRecentsOpen: nextState.isRecentsOpen,
        timestamp: Date.now(),
      });
    } catch {
      // Ignore closed channel
    }
  }

  return { handledByNativeBridge };
}

export async function tryEnterPictureInPicture(
  videoEl: HTMLVideoElement | null,
): Promise<boolean> {
  if (!videoEl || typeof document === 'undefined') return false;
  try {
    if (
      'pictureInPictureEnabled' in document &&
      document.pictureInPictureEnabled &&
      !document.pictureInPictureElement &&
      typeof videoEl.requestPictureInPicture === 'function' &&
      videoEl.readyState >= 1
    ) {
      await videoEl.requestPictureInPicture();
      return true;
    }
  } catch {
    // PiP requires user gesture or supported codec in some browsers
  }
  return false;
}

export async function tryExitPictureInPicture(): Promise<void> {
  if (typeof document === 'undefined') return;
  try {
    if (document.pictureInPictureElement && typeof document.exitPictureInPicture === 'function') {
      await document.exitPictureInPicture();
    }
  } catch {
    // Ignore exit errors
  }
}

export function dispatchWebWandClickAt(
  normX: number,
  normY: number,
  hapticFeedback: boolean,
): { clickedLabel: string | null } {
  if (hapticFeedback && typeof navigator !== 'undefined' && 'vibrate' in navigator) {
    try {
      navigator.vibrate(35);
    } catch {
      // Desktop browsers ignore vibration
    }
  }

  playActionFeedbackTone(DeviceAction.TOUCH_CENTER_TAP);

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { clickedLabel: null };
  }

  const clientX = Math.min(window.innerWidth - 1, Math.max(0, normX * window.innerWidth));
  const clientY = Math.min(window.innerHeight - 1, Math.max(0, normY * window.innerHeight));

  const hitEl = document.elementFromPoint(clientX, clientY);
  const interactiveEl =
    (hitEl?.closest(
      'button, a[href], [role="button"], [role="switch"], [role="slider"], input, select, [tabindex]',
    ) as HTMLElement | null) ?? (hitEl as HTMLElement | null);

  const isDisabled =
    !interactiveEl ||
    interactiveEl.hasAttribute('disabled') ||
    interactiveEl.getAttribute('aria-disabled') === 'true' ||
    (typeof interactiveEl.matches === 'function' && interactiveEl.matches(':disabled'));

  let clickedLabel: string | null = null;
  if (interactiveEl && !isDisabled) {
    clickedLabel =
      interactiveEl.getAttribute('aria-label')?.trim() ||
      interactiveEl.textContent?.trim()?.slice(0, 40) ||
      null;
    try {
      interactiveEl.focus({ preventScroll: true });
    } catch {
      // Ignore unfocusable nodes
    }
    if (interactiveEl.getAttribute('role') === 'slider') {
      interactiveEl.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX,
          clientY,
        }),
      );
    } else {
      interactiveEl.click();
    }
  }

  window.dispatchEvent(
    new CustomEvent('gestocam:wandclick', {
      detail: {
        x: normX,
        y: normY,
        clientX,
        clientY,
        clickedLabel,
        timestamp: Date.now(),
      },
    }),
  );

  return { clickedLabel };
}

interface ActiveWebDragState {
  targetEl: Element | null;
  scrollEl: HTMLElement | null;
  suppressScroll: boolean;
  lastClientX: number;
  lastClientY: number;
  scrollRemainderX: number;
  scrollRemainderY: number;
}

let activeWebDrag: ActiveWebDragState | null = null;

function findScrollableAncestor(startEl: Element | null): HTMLElement | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  let el: HTMLElement | null = startEl instanceof HTMLElement ? startEl : null;
  while (el && el !== document.body && el !== document.documentElement) {
    const style = window.getComputedStyle(el);
    const overflowY = style.overflowY;
    const overflowX = style.overflowX;
    const canScrollY =
      (overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 2;
    const canScrollX =
      (overflowX === 'auto' || overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 2;
    if (canScrollY || canScrollX) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

export function computeTouchDragScrollDelta(dx: number, dy: number): { scrollX: number; scrollY: number } {
  return {
    scrollX: -dx,
    scrollY: -dy,
  };
}

export function accumulateDragScrollStep(
  dx: number,
  dy: number,
  remainderX: number,
  remainderY: number,
): {
  scrollStepX: number;
  scrollStepY: number;
  nextRemainderX: number;
  nextRemainderY: number;
} {
  const raw = computeTouchDragScrollDelta(dx, dy);
  const totalX = remainderX + raw.scrollX;
  const totalY = remainderY + raw.scrollY;
  const scrollStepX = Math.trunc(totalX);
  const scrollStepY = Math.trunc(totalY);
  return {
    scrollStepX,
    scrollStepY,
    nextRemainderX: totalX - scrollStepX,
    nextRemainderY: totalY - scrollStepY,
  };
}

function isInteractiveRangeTarget(el: Element | null): boolean {
  return Boolean(el?.closest('[role="slider"], input[type="range"]'));
}

function dispatchSyntheticPointerAndMouse(
  target: EventTarget | null,
  pointerTypeName: 'pointerdown' | 'pointermove' | 'pointerup',
  mouseTypeName: 'mousedown' | 'mousemove' | 'mouseup',
  clientX: number,
  clientY: number,
  buttons: number,
): void {
  if (!target || typeof window === 'undefined') return;
  try {
    if (typeof PointerEvent !== 'undefined') {
      target.dispatchEvent(
        new PointerEvent(pointerTypeName, {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX,
          clientY,
          buttons,
        }),
      );
    }
    if (typeof MouseEvent !== 'undefined') {
      target.dispatchEvent(
        new MouseEvent(mouseTypeName, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX,
          clientY,
          buttons,
        }),
      );
    }
  } catch {
    // Ignore restricted DOM event dispatch errors
  }
}

export function dispatchWebWandDragPhase(
  phase: 'start' | 'move' | 'end',
  normX: number,
  normY: number,
  hapticFeedback: boolean,
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const clientX = Math.min(window.innerWidth - 1, Math.max(0, normX * window.innerWidth));
  const clientY = Math.min(window.innerHeight - 1, Math.max(0, normY * window.innerHeight));

  if (phase === 'start') {
    if (hapticFeedback && typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate(20);
      } catch {
        // Ignore unsupported vibrate
      }
    }
    const targetEl = document.elementFromPoint(clientX, clientY);
    const scrollEl = findScrollableAncestor(targetEl);
    activeWebDrag = {
      targetEl,
      scrollEl,
      suppressScroll: isInteractiveRangeTarget(targetEl),
      lastClientX: clientX,
      lastClientY: clientY,
      scrollRemainderX: 0,
      scrollRemainderY: 0,
    };
    dispatchSyntheticPointerAndMouse(targetEl, 'pointerdown', 'mousedown', clientX, clientY, 1);
  } else if (phase === 'move') {
    const prev = activeWebDrag;
    const dx = prev ? clientX - prev.lastClientX : 0;
    const dy = prev ? clientY - prev.lastClientY : 0;
    const target = prev?.targetEl ?? document.elementFromPoint(clientX, clientY);
    const suppressScroll = prev?.suppressScroll ?? isInteractiveRangeTarget(target);

    dispatchSyntheticPointerAndMouse(target, 'pointermove', 'mousemove', clientX, clientY, 1);

    const accumulated = accumulateDragScrollStep(
      dx,
      dy,
      prev?.scrollRemainderX ?? 0,
      prev?.scrollRemainderY ?? 0,
    );

    if (!suppressScroll && (accumulated.scrollStepX !== 0 || accumulated.scrollStepY !== 0)) {
      if (prev?.scrollEl) {
        prev.scrollEl.scrollBy({
          left: accumulated.scrollStepX,
          top: accumulated.scrollStepY,
          behavior: 'auto',
        });
      } else {
        window.scrollBy({
          left: accumulated.scrollStepX,
          top: accumulated.scrollStepY,
          behavior: 'auto',
        });
      }
    }

    if (prev) {
      prev.lastClientX = clientX;
      prev.lastClientY = clientY;
      prev.scrollRemainderX = suppressScroll ? 0 : accumulated.nextRemainderX;
      prev.scrollRemainderY = suppressScroll ? 0 : accumulated.nextRemainderY;
    } else {
      activeWebDrag = {
        targetEl: target,
        scrollEl: findScrollableAncestor(target),
        suppressScroll,
        lastClientX: clientX,
        lastClientY: clientY,
        scrollRemainderX: 0,
        scrollRemainderY: 0,
      };
    }
  } else {
    const target = activeWebDrag?.targetEl ?? document.elementFromPoint(clientX, clientY);
    dispatchSyntheticPointerAndMouse(target, 'pointerup', 'mouseup', clientX, clientY, 0);
    activeWebDrag = null;
  }

  window.dispatchEvent(
    new CustomEvent('gestocam:wanddrag', {
      detail: {
        phase,
        x: normX,
        y: normY,
        clientX,
        clientY,
        timestamp: Date.now(),
      },
    }),
  );
}

