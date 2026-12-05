import { useEffect, useState, type RefObject } from 'react';
import type { DeviceControlState } from '../control/webActionExecutor';
import {
  DEVICE_ACTION_METADATA,
  DeviceAction,
  defaultActionFor,
  GESTURE_METADATA,
  type GestureType,
  type HandModelState,
  type MainUiState,
  MINIMALIST_ACTIVE_GESTURES,
  WAND_POINTER_MODE_META,
  WandPointerMode,
} from '../model/gestureModels';
import { CameraHudView } from '../components/CameraHudView';
import { AccessibilityDialog, NotificationDeniedDialog } from '../components/Dialogs';
import { InteractiveControlDeck } from '../components/InteractiveControlDeck';
import {
  AccessibilityIcon,
  AutoAwesomeIcon,
  CloseIcon,
  GestureIcon,
  LayersIcon,
  PauseIcon,
  PlayIcon,
  PointerWandIcon,
  PowerIcon,
  VideocamIcon,
} from '../components/GestureIcon';

interface DetectorScreenProps {
  uiState: MainUiState;
  hasCameraPermission: boolean;
  hasNotificationPermission: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  controlState: DeviceControlState;
  onStartDetector: () => void;
  onStopDetector: () => void;
  onToggleSoftPause: () => void;
  onToggleBackground: (enable: boolean) => void;
  onEnableAccessibility: () => void;
  onRequestNotificationPermission: () => Promise<boolean>;
  onDownloadHandModel: () => void;
  onCancelDownloadHandModel: () => void;
  onExecuteControlAction: (action: DeviceAction, gesture?: GestureType | null) => void;
  onSelectControlPage: (index: number) => void;
  onChangeWandMode?: (mode: WandPointerMode) => void;
}

export function DetectorScreen({
  uiState,
  hasCameraPermission,
  hasNotificationPermission,
  videoRef,
  controlState,
  onStartDetector,
  onStopDetector,
  onToggleSoftPause,
  onToggleBackground,
  onEnableAccessibility,
  onRequestNotificationPermission,
  onDownloadHandModel,
  onCancelDownloadHandModel,
  onExecuteControlAction,
  onSelectControlPage,
  onChangeWandMode = () => {},
}: DetectorScreenProps) {
  const [showAccessibilityDialog, setShowAccessibilityDialog] = useState(false);
  const [showNotificationDeniedDialog, setShowNotificationDeniedDialog] = useState(false);
  const [isWideLayout, setIsWideLayout] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 720px)').matches : false,
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 720px)');
    const onChange = (e: MediaQueryListEvent) => setIsWideLayout(e.matches);
    setIsWideLayout(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const isPortraitFeed =
    uiState.telemetry.frameWidth > 0 &&
    uiState.telemetry.frameHeight > 0 &&
    uiState.telemetry.frameHeight > uiState.telemetry.frameWidth;
  const adaptiveAspectClass = isPortraitFeed
    ? 'aspect-[3/4] max-w-[360px] mx-auto'
    : isWideLayout
      ? 'aspect-[4/3]'
      : 'aspect-[16/9]';

  const needsSetup =
    !uiState.isAccessibilityEnabled || uiState.handModelState.status !== 'ready';

  const handleToggleBackground = async (enable: boolean) => {
    if (!enable) {
      onToggleBackground(false);
      return;
    }

    if (hasNotificationPermission) {
      onToggleBackground(true);
      return;
    }

    // Request real browser notification permission first when state is 'default'
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      const granted = await onRequestNotificationPermission();
      if (granted) {
        onToggleBackground(true);
        return;
      }
    }

    setShowNotificationDeniedDialog(true);
  };

  const actionButtons = (
    <CameraActionButtonsRow
      uiState={uiState}
      hasCameraPermission={hasCameraPermission}
      onStartOrAllow={onStartDetector}
      onStopDetector={onStopDetector}
      onToggleSoftPause={onToggleSoftPause}
    />
  );

  const backgroundCard = (
    <BackgroundControlCard
      uiState={uiState}
      hasNotificationPermission={hasNotificationPermission}
      onToggleBackground={(enable) => {
        void handleToggleBackground(enable);
      }}
    />
  );

  const setupCard = needsSetup ? (
    <SetupChecklistCard
      isAccessibilityEnabled={uiState.isAccessibilityEnabled}
      handModelState={uiState.handModelState}
      onOpenAccessibility={() => setShowAccessibilityDialog(true)}
      onDownloadHandModel={onDownloadHandModel}
      onCancelDownloadHandModel={onCancelDownloadHandModel}
    />
  ) : null;

  const wandModeCard = (
    <WandPointerModeCard
      wandMode={uiState.wandPointerMode}
      isWandActive={uiState.isDetectorActive && uiState.telemetry.isWandActive}
      isWandDragging={uiState.isDetectorActive && uiState.telemetry.isWandDragging}
      onChangeWandMode={onChangeWandMode}
    />
  );

  const controlDeck = (
    <InteractiveControlDeck
      controlState={controlState}
      onExecuteAction={onExecuteControlAction}
      onSelectPage={onSelectControlPage}
    />
  );

  return (
    <div className="w-full h-full">
      {isWideLayout ? (
        <div className="flex w-full max-w-[1200px] mx-auto px-5 py-2.5 gap-5 items-start">
          <div className="flex-[1.05] min-w-0 flex flex-col gap-3">
            <CameraHudView
              isDetectorActive={uiState.isDetectorActive}
              hasCameraPermission={hasCameraPermission}
              isBackgroundRunning={uiState.isBackgroundRunning}
              isCameraYielded={uiState.isCameraYielded}
              telemetry={uiState.telemetry}
              handModelState={uiState.handModelState}
              cameraError={uiState.cameraError}
              videoRef={videoRef}
              mirrorHorizontal
              aspectClassName={adaptiveAspectClass}
            />
            {actionButtons}
            {backgroundCard}
            {wandModeCard}
          </div>
          <div className="flex-[0.95] min-w-0 flex flex-col gap-3">
            {setupCard}
            {controlDeck}
            <GestureReferenceCard lastGesture={controlState.lastGesture} />
          </div>
        </div>
      ) : (
        <div className="w-full flex justify-center">
          <div className="w-full max-w-[600px] px-4 py-2.5 flex flex-col gap-3">
            <CameraHudView
              isDetectorActive={uiState.isDetectorActive}
              hasCameraPermission={hasCameraPermission}
              isBackgroundRunning={uiState.isBackgroundRunning}
              isCameraYielded={uiState.isCameraYielded}
              telemetry={uiState.telemetry}
              handModelState={uiState.handModelState}
              cameraError={uiState.cameraError}
              videoRef={videoRef}
              mirrorHorizontal
              aspectClassName={adaptiveAspectClass}
            />
            {actionButtons}
            {setupCard}
            {backgroundCard}
            {wandModeCard}
            {controlDeck}
            <GestureReferenceCard lastGesture={controlState.lastGesture} />
            <div className="h-1" />
          </div>
        </div>
      )}

      <AccessibilityDialog
        open={showAccessibilityDialog}
        onDismiss={() => setShowAccessibilityDialog(false)}
        onConfirm={() => {
          setShowAccessibilityDialog(false);
          onEnableAccessibility();
        }}
      />

      <NotificationDeniedDialog
        open={showNotificationDeniedDialog}
        onCancel={() => setShowNotificationDeniedDialog(false)}
        onContinueAnyway={() => {
          setShowNotificationDeniedDialog(false);
          onToggleBackground(true);
        }}
        onOpenSettings={() => {
          setShowNotificationDeniedDialog(false);
          void onRequestNotificationPermission().finally(() => {
            onToggleBackground(true);
          });
        }}
      />
    </div>
  );
}

function CameraActionButtonsRow({
  uiState,
  hasCameraPermission,
  onStartOrAllow,
  onStopDetector,
  onToggleSoftPause,
}: {
  uiState: MainUiState;
  hasCameraPermission: boolean;
  onStartOrAllow: () => void;
  onStopDetector: () => void;
  onToggleSoftPause: () => void;
}) {
  if (!uiState.isDetectorActive) {
    const label = uiState.isCameraTransitioning
      ? 'Preparando cámara…'
      : !hasCameraPermission
        ? 'Permitir cámara'
        : 'Empezar';

    return (
      <div className="w-full flex gap-2.5">
        <button
          type="button"
          data-testid="toggle_detector_button"
          disabled={uiState.isCameraTransitioning}
          onClick={onStartOrAllow}
          className="flex-1 h-[50px] rounded-[16px] bg-[#00E5FF] text-[#002026] font-semibold text-[14px] leading-[20px] flex items-center justify-center gap-2 hover:brightness-110 active:scale-[0.99] transition-all disabled:opacity-60 cursor-pointer"
        >
          {!hasCameraPermission ? (
            <VideocamIcon className="w-5 h-5" aria-hidden="true" />
          ) : (
            <PlayIcon className="w-5 h-5" aria-hidden="true" />
          )}
          <span>{label}</span>
        </button>
      </div>
    );
  }

  const isSoftPaused = uiState.telemetry.isUserSoftPaused;

  return (
    <div className="w-full flex gap-2.5">
      <button
        type="button"
        data-testid="soft_pause_button"
        onClick={onToggleSoftPause}
        className={`flex-1 h-[50px] rounded-[16px] font-semibold text-[14px] leading-[20px] flex items-center justify-center gap-2 transition-all active:scale-[0.99] cursor-pointer ${
          isSoftPaused
            ? 'bg-[#00E676] text-[#002110]'
            : 'bg-[#003640] text-[#00E5FF]'
        }`}
      >
        {isSoftPaused ? (
          <PlayIcon className="w-5 h-5" aria-hidden="true" />
        ) : (
          <PauseIcon className="w-5 h-5" aria-hidden="true" />
        )}
        <span>{isSoftPaused ? 'Reanudar' : 'Pausar'}</span>
      </button>

      <button
        type="button"
        data-testid="stop_detector_button"
        disabled={uiState.isCameraTransitioning}
        onClick={onStopDetector}
        className="h-[50px] px-5 rounded-[16px] bg-[#450B0E] text-white font-semibold text-[14px] leading-[20px] flex items-center justify-center gap-1.5 hover:brightness-110 active:scale-[0.99] transition-all disabled:opacity-60 cursor-pointer"
      >
        <PowerIcon className="w-[18px] h-[18px]" aria-hidden="true" />
        <span>Apagar</span>
      </button>
    </div>
  );
}

function SetupChecklistCard({
  isAccessibilityEnabled,
  handModelState,
  onOpenAccessibility,
  onDownloadHandModel,
  onCancelDownloadHandModel,
}: {
  isAccessibilityEnabled: boolean;
  handModelState: HandModelState;
  onOpenAccessibility: () => void;
  onDownloadHandModel: () => void;
  onCancelDownloadHandModel: () => void;
}) {
  const hasModelError = handModelState.status === 'error';
  const showModelRow = handModelState.status !== 'ready';

  return (
    <div
      data-testid="setup_checklist_card"
      className="rounded-[18px] bg-[#101822] px-3.5 py-3 flex flex-col gap-2.5"
      style={{
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: hasModelError
          ? 'rgba(255, 82, 82, 0.65)'
          : 'rgba(255, 179, 0, 0.5)',
      }}
    >
      {!isAccessibilityEnabled && (
        <div className="flex items-center gap-2.5">
          <AccessibilityIcon
            className="w-5 h-5 text-[#FFB300] shrink-0"
            aria-hidden="true"
          />
          <div className="flex-1 min-w-0">
            <p className="text-[14px] leading-[20px] font-semibold text-[#F0F6FC]">
              Permiso para controlar otras apps
            </p>
            <p className="text-[12px] leading-[16px] text-[#9FB0C3]">
              Necesario para pasar página, volver atrás y abrir menús con la mano.
            </p>
          </div>
          <button
            type="button"
            data-testid="setup_accessibility_button"
            onClick={onOpenAccessibility}
            className="min-h-[48px] px-3 py-1.5 rounded-full bg-[#003640] text-[#00E5FF] font-mono-hud text-[12px] font-medium hover:brightness-110 transition-all shrink-0 cursor-pointer"
          >
            Activar
          </button>
        </div>
      )}

      {!isAccessibilityEnabled && showModelRow && (
        <div className="h-[1px] bg-[#2A3B4F]/40 w-full" />
      )}

      {showModelRow && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2.5">
            <AutoAwesomeIcon
              className={`w-5 h-5 shrink-0 ${
                hasModelError ? 'text-[#FF5252]' : 'text-[#00E5FF]'
              }`}
              aria-hidden="true"
            />
            <div className="flex-1 min-w-0">
              <p className="text-[14px] leading-[20px] font-semibold text-[#F0F6FC]">
                IA de gestos de mano (Google)
              </p>
              <p
                className={`text-[12px] leading-[16px] ${
                  hasModelError ? 'text-[#FF5252]' : 'text-[#9FB0C3]'
                }`}
              >
                {handModelState.status === 'downloading'
                  ? `Descargando (${Math.round(handModelState.progress * 100)}%)…`
                  : handModelState.status === 'error'
                    ? handModelState.message
                    : 'Necesaria para reconocer tu mano (7,8 MB).'}
              </p>
            </div>
            {handModelState.status === 'downloading' ? (
              <button
                type="button"
                data-testid="cancel_download_21p_button"
                onClick={onCancelDownloadHandModel}
                className="min-h-[48px] px-2.5 py-1 rounded-full text-[#00E5FF] hover:bg-[#00E5FF]/10 font-mono-hud text-[10px] font-medium flex items-center gap-1 shrink-0 cursor-pointer"
              >
                <CloseIcon className="w-4 h-4" aria-hidden="true" />
                <span>Cancelar</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="quick_install_21p_button"
                onClick={onDownloadHandModel}
                className="min-h-[48px] px-3 py-1.5 rounded-full bg-[#00E5FF] text-[#002026] font-mono-hud text-[12px] font-medium hover:brightness-110 transition-all shrink-0 cursor-pointer"
              >
                {hasModelError ? 'Reintentar' : 'Descargar'}
              </button>
            )}
          </div>

          {handModelState.status === 'downloading' && (
            <div className="w-full h-[5px] rounded-full bg-[#182330] overflow-hidden">
              <div
                className="h-full bg-[#00E5FF] transition-all duration-150"
                style={{
                  width: `${Math.min(100, Math.max(0, handModelState.progress * 100))}%`,
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function BackgroundControlCard({
  uiState,
  hasNotificationPermission,
  onToggleBackground,
}: {
  uiState: MainUiState;
  hasNotificationPermission: boolean;
  onToggleBackground: (enable: boolean) => void;
}) {
  const active = uiState.isBackgroundRunning;
  const subtitle = active
    ? 'Activo en otras apps'
    : uiState.isAccessibilityEnabled
      ? 'Sigue funcionando al abrir otras apps'
      : 'Activa el permiso arriba para usar en otras apps';

  return (
    <div
      className="rounded-[18px] bg-[#182330] px-3.5 py-2.5 flex items-center gap-3"
      style={{
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: active
          ? 'rgba(0, 230, 118, 0.5)'
          : 'rgba(42, 59, 79, 0.6)',
      }}
    >
      <div
        className={`w-[38px] h-[38px] rounded-full flex items-center justify-center shrink-0 ${
          active ? 'bg-[#00391D]' : 'bg-[#101822]'
        }`}
      >
        <LayersIcon
          className={`w-5 h-5 ${active ? 'text-[#00E676]' : 'text-[#00E5FF]'}`}
          aria-hidden="true"
        />
      </div>

      <div className="flex-1 min-w-0">
        <p className="text-[14px] leading-[20px] font-semibold text-[#F0F6FC]">
          Usar fuera de la app
        </p>
        <p
          className={`text-[12px] leading-[16px] ${
            active && !hasNotificationPermission ? 'text-[#FFB300]' : 'text-[#9FB0C3]'
          }`}
        >
          {subtitle}
        </p>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={active}
        aria-label="Usar fuera de la app"
        data-testid="background_service_switch"
        onClick={() => onToggleBackground(!active)}
        className={`relative w-[52px] h-[32px] rounded-full transition-colors shrink-0 cursor-pointer border ${
          active
            ? 'bg-[#00E5FF] border-[#00E5FF]'
            : 'bg-[#212F40] border-[#2A3B4F]'
        }`}
      >
        <span
          className={`absolute top-1/2 -translate-y-1/2 rounded-full transition-all ${
            active
              ? 'right-1 w-6 h-6 bg-[#002026]'
              : 'left-1.5 w-4 h-4 bg-[#9FB0C3]'
          }`}
        />
      </button>
    </div>
  );
}

const WAND_MODES_ORDER: readonly WandPointerMode[] = [
  WandPointerMode.AUTO_WAND,
  WandPointerMode.ALWAYS_ON,
  WandPointerMode.OFF,
];

function WandPointerModeCard({
  wandMode,
  isWandActive,
  isWandDragging,
  onChangeWandMode,
}: {
  wandMode: WandPointerMode;
  isWandActive: boolean;
  isWandDragging: boolean;
  onChangeWandMode: (mode: WandPointerMode) => void;
}) {
  const activeMeta = WAND_POINTER_MODE_META[wandMode];

  return (
    <div
      data-testid="wand_pointer_card"
      className="rounded-[18px] bg-[#182330] px-3.5 py-3 flex flex-col gap-2.5"
      style={{
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: isWandDragging
          ? 'rgba(255, 179, 0, 0.7)'
          : isWandActive
            ? 'rgba(0, 230, 118, 0.55)'
            : 'rgba(42, 59, 79, 0.6)',
      }}
    >
      <div className="flex items-center gap-2.5">
        <div
          className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 ${
            isWandDragging ? 'bg-[#3E2800]' : isWandActive ? 'bg-[#00391D]' : 'bg-[#101822]'
          }`}
        >
          <PointerWandIcon
            className={`w-[18px] h-[18px] ${
              isWandDragging ? 'text-[#FFB300]' : isWandActive ? 'text-[#00E676]' : 'text-[#00E5FF]'
            }`}
          />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[14px] leading-[20px] font-semibold text-[#F0F6FC]">
              Puntero varita con el índice
            </h2>
            {isWandActive && (
              <span
                className={`px-2 py-0.5 rounded-full font-mono-hud text-[10px] font-medium shrink-0 ${
                  isWandDragging
                    ? 'bg-[#3E2800] text-[#FFB300]'
                    : 'bg-[#00391D] text-[#00E676]'
                }`}
              >
                {isWandDragging ? 'Arrastrando' : 'Varita activa'}
              </span>
            )}
          </div>
          <p className="text-[12px] leading-[16px] text-[#9FB0C3]">
            Levanta el corazón pegado al índice para clicar rápido, o ábrelo en V y mueve para arrastrar.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="Modo de puntero varita">
        {WAND_MODES_ORDER.map((mode) => {
          const meta = WAND_POINTER_MODE_META[mode];
          const selected = wandMode === mode;
          return (
            <button
              key={mode}
              type="button"
              data-testid={`wand_mode_${mode.toLowerCase()}`}
              aria-pressed={selected}
              onClick={() => onChangeWandMode(mode)}
              className={`min-h-[40px] px-2 py-1.5 rounded-[12px] border text-[12px] leading-[16px] font-semibold transition-all cursor-pointer truncate ${
                selected
                  ? 'bg-[#003640] border-[#00E5FF]/70 text-[#00E5FF]'
                  : 'bg-[#101822] border-[#2A3B4F] text-[#9FB0C3] hover:text-[#F0F6FC] hover:border-[#3A4F68]'
              }`}
            >
              {meta.shortLabel}
            </button>
          );
        })}
      </div>

      <p
        data-testid="wand_mode_description"
        className="text-[12px] leading-[16px] text-[#9FB0C3]"
      >
        {activeMeta.description}
      </p>
    </div>
  );
}

function GestureReferenceCard({ lastGesture }: { lastGesture: GestureType | null }) {
  return (
    <div
      data-testid="gesture_guide_card"
      className="rounded-[18px] bg-[#101822] border border-[#2A3B4F] p-3.5 flex flex-col gap-2.5"
    >
      <div className="flex flex-col gap-0.5">
        <h2 className="text-[14px] leading-[20px] font-semibold text-[#F0F6FC]">
          Gestos disponibles
        </h2>
        <p className="text-[12px] leading-[16px] text-[#9FB0C3]">
          Mantén la palma abierta como reposo seguro. Solo los 5 gestos definidos activan acciones.
        </p>
      </div>

      {MINIMALIST_ACTIVE_GESTURES.map((gesture, index) => {
        const meta = GESTURE_METADATA[gesture];
        const action = DEVICE_ACTION_METADATA[defaultActionFor(gesture)];
        const isLast = lastGesture === gesture;
        return (
          <div key={gesture} className="flex flex-col gap-2.5">
            <div
              data-testid={`gesture_guide_row_${gesture.toLowerCase()}`}
              className={`flex items-center gap-3 py-0.5 rounded-[12px] transition-colors ${
                isLast ? 'bg-[#003640]/35 px-2 -mx-2' : ''
              }`}
            >
              <div
                className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 ${
                  isLast ? 'bg-[#00E676]/20' : 'bg-[#003640]/55'
                }`}
              >
                <GestureIcon
                  gesture={gesture}
                  className={`w-[18px] h-[18px] ${isLast ? 'text-[#00E676]' : 'text-[#00E5FF]'}`}
                />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[14px] leading-[20px] font-semibold text-[#F0F6FC]">
                  {action.displayName}
                </p>
                <p className="text-[12px] leading-[16px] text-[#9FB0C3]">
                  {meta.description}
                </p>
              </div>
              {isLast && (
                <span className="px-2 py-0.5 rounded-full bg-[#00391D] text-[#00E676] font-mono-hud text-[10px] font-medium shrink-0">
                  Activo
                </span>
              )}
            </div>
            {index < MINIMALIST_ACTIVE_GESTURES.length - 1 && (
              <div className="h-[1px] bg-[#2A3B4F]/35 w-full" />
            )}
          </div>
        );
      })}
    </div>
  );
}
