import { BellRing } from 'lucide-react';
import { AccessibilityIcon } from './GestureIcon';

interface AccessibilityDialogProps {
  open: boolean;
  onDismiss: () => void;
  onConfirm: () => void;
}

export function AccessibilityDialog({ open, onDismiss, onConfirm }: AccessibilityDialogProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="accessibility-dialog-title"
    >
      <div className="w-full max-w-[380px] rounded-[28px] bg-[#182330] border border-[#2A3B4F] p-6 shadow-2xl">
        <div className="flex justify-center mb-3">
          <AccessibilityIcon className="w-7 h-7 text-[#00E5FF]" aria-hidden="true" />
        </div>
        <h2
          id="accessibility-dialog-title"
          className="font-display text-[20px] leading-[26px] font-semibold text-[#F0F6FC] text-center"
        >
          Activar control en otras apps
        </h2>
        <p className="mt-3 text-[13px] leading-[19px] text-[#9FB0C3] whitespace-pre-line">
          {
            'GestoCam necesita el permiso de Accesibilidad de Android solo para poder pulsar Atrás, Menú principal, Apps abiertas o pasar página cuando hagas un gesto con la mano.\n\nNo leemos contraseñas, mensajes ni qué app tienes abierta. En Ajustes, busca «GestoCam — Control por Gestos» y actívalo.'
          }
        </p>
        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onDismiss}
            className="px-4 py-2.5 rounded-full text-[14px] font-semibold text-[#00E5FF] hover:bg-[#00E5FF]/10 transition-colors cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="button"
            data-testid="open_accessibility_settings_button"
            onClick={onConfirm}
            className="px-5 py-2.5 rounded-full bg-[#00E5FF] text-[#002026] text-[14px] font-semibold hover:brightness-110 transition-all cursor-pointer"
          >
            Ir a Ajustes
          </button>
        </div>
      </div>
    </div>
  );
}

interface NotificationDeniedDialogProps {
  open: boolean;
  onCancel: () => void;
  onContinueAnyway: () => void;
  onOpenSettings: () => void;
}

export function NotificationDeniedDialog({
  open,
  onCancel,
  onContinueAnyway,
  onOpenSettings,
}: NotificationDeniedDialogProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="notification-dialog-title"
    >
      <div className="w-full max-w-[400px] rounded-[28px] bg-[#182330] border border-[#2A3B4F] p-6 shadow-2xl">
        <div className="flex justify-center mb-3">
          <BellRing className="w-7 h-7 text-[#FFB300]" aria-hidden="true" />
        </div>
        <h2
          id="notification-dialog-title"
          className="font-display text-[20px] leading-[26px] font-semibold text-[#F0F6FC] text-center"
        >
          Notificación oculta
        </h2>
        <p className="mt-3 text-[13px] leading-[19px] text-[#9FB0C3] whitespace-pre-line">
          {
            'Sin permiso de notificaciones no verás el aviso ni el botón rápido para parar la cámara desde la barra superior.\n\nPuedes activarlo en Ajustes o seguir sin aviso.'
          }
        </p>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            data-testid="cancel_background_notif_button"
            onClick={onCancel}
            className="px-3.5 py-2 rounded-full text-[13px] font-semibold text-[#9FB0C3] hover:bg-white/5 transition-colors cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="button"
            data-testid="continue_background_without_notif_button"
            onClick={onContinueAnyway}
            className="px-3.5 py-2 rounded-full text-[13px] font-semibold text-[#00E5FF] hover:bg-[#00E5FF]/10 transition-colors cursor-pointer"
          >
            Continuar igual
          </button>
          <button
            type="button"
            data-testid="open_notification_settings_button"
            onClick={onOpenSettings}
            className="px-4 py-2 rounded-full bg-[#00E5FF] text-[#002026] text-[13px] font-semibold hover:brightness-110 transition-all cursor-pointer"
          >
            Abrir Ajustes
          </button>
        </div>
      </div>
    </div>
  );
}
