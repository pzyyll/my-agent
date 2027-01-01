import { Dialog, Switch, AlertDialog } from "@base-ui/react";
import {
  Activity,
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock,
  Copy,
  Info,
  Pause,
  RotateCw,
  X,
  XCircle,
} from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { errorMessage } from "../../lib/api.ts";

export { Select, type SelectOption, type SelectProps } from "./select.tsx";

// ---- Toast ----

type ToastItem = { id: number; message: string; tone: "success" | "error" | "warning" | "info" };
const ToastCtx = createContext<{ push: (message: string, tone?: ToastItem["tone"]) => void }>({
  push: () => {},
});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((message: string, tone: ToastItem["tone"] = "success") => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setItems((prev) => [...prev, { id, message, tone }]);
    setTimeout(() => setItems((prev) => prev.filter((x) => x.id !== id)), 3200);
  }, []);

  return (
    <ToastCtx.Provider value={{ push }}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="fixed right-4 bottom-4 z-50 flex flex-col gap-2 max-w-[min(92vw,24rem)] pointer-events-none"
      >
        {items.map((t) => {
          const badgeCls =
            t.tone === "error"
              ? "ec-badge-error"
              : t.tone === "warning"
                ? "ec-badge-warning"
                : t.tone === "info"
                  ? "ec-badge-info"
                  : "ec-badge-success";
          const Icon =
            t.tone === "error" ? XCircle : t.tone === "warning" ? AlertTriangle : t.tone === "info" ? Info : CheckCircle2;
          return (
            <div
              key={t.id}
              className="pointer-events-auto flex items-start gap-2.5 p-3 ec-card text-xs !border-[var(--color-border-strong)]"
            >
              <span className={`ec-badge ${badgeCls} !min-h-0 !p-1`}>
                <Icon className="w-3.5 h-3.5" aria-hidden="true" />
              </span>
              <span className="leading-snug flex-1">{t.message}</span>
            </div>
          );
        })}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  return useContext(ToastCtx);
}

// ---- Status Badge (icon + text + color) ----

export function StatusBadge({ status }: { status: string }) {
  const map: Record<string, { cls: string; Icon: typeof CheckCircle2 }> = {
    active: { cls: "ec-badge-success", Icon: CheckCircle2 },
    paused: { cls: "ec-badge-warning", Icon: Pause },
    archived: { cls: "ec-badge-soft", Icon: Archive },
    disabled: { cls: "ec-badge-soft", Icon: Pause },
    revoked: { cls: "ec-badge-error", Icon: XCircle },
    expired: { cls: "ec-badge-soft", Icon: Clock },
    acknowledged: { cls: "ec-badge-success", Icon: CheckCircle2 },
    pending: { cls: "ec-badge-warning", Icon: Clock },
    leased: { cls: "ec-badge-info", Icon: Activity },
    retry: { cls: "ec-badge-secondary", Icon: RotateCw },
    dead_letter: { cls: "ec-badge-error", Icon: XCircle },
  };
  const cfg = map[status] ?? { cls: "ec-badge-soft", Icon: Info };
  const Icon = cfg.Icon;
  return (
    <span className={`ec-badge ${cfg.cls}`}>
      <Icon className="w-3 h-3" aria-hidden="true" />
      <span>{status}</span>
    </span>
  );
}

// ---- Toggle Switch (Base UI) ----

export function ToggleSwitch({
  checked,
  onCheckedChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <Switch.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className="ec-switch"
    >
      <Switch.Thumb className="ec-switch-thumb" />
    </Switch.Root>
  );
}

// ---- Problem Alert ----

export function ProblemAlert({
  error,
  className = "",
  onDismiss,
}: {
  error: unknown;
  className?: string;
  onDismiss?: () => void;
}) {
  const [hidden, setHidden] = useState(false);
  useEffect(() => setHidden(false), [error]);
  if (!error || hidden) return null;
  return (
    <div className={`ec-alert ec-alert-error-soft ${className}`} role="alert">
      <XCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <span className="text-xs leading-relaxed break-words flex-1 min-w-0">{errorMessage(error)}</span>
      <button
        type="button"
        className="ec-btn ec-btn-ghost ec-btn-sm !min-h-0 !h-6 !w-6 !p-0 shrink-0"
        aria-label="关闭错误提示"
        onClick={() => {
          setHidden(true);
          onDismiss?.();
        }}
      >
        <X className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

// ---- Dismissible inline notice ----

const INLINE_NOTICE_PREFIX = "ec-inline-notice:";

function inlineNoticeDismissed(id: string): boolean {
  try {
    return localStorage.getItem(INLINE_NOTICE_PREFIX + id) === "dismissed";
  } catch {
    return false;
  }
}

export function InlineNotice({
  id,
  children,
  className = "",
  tone = "warning",
  persist = true,
  icon,
}: {
  id?: string;
  children: ReactNode;
  className?: string;
  tone?: "warning" | "info";
  persist?: boolean;
  icon?: ReactNode;
}) {
  const storageKey = id && persist ? id : null;
  const [open, setOpen] = useState(() => (storageKey ? !inlineNoticeDismissed(storageKey) : true));
  if (!open) return null;
  const toneClass = tone === "info" ? "ec-alert-info-solid" : "ec-alert-warning-dashed";
  return (
    <div className={`ec-alert ${toneClass} ${className}`} role="note">
      {icon ?? (tone === "info"
        ? <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
        : <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />)}
      <div className="min-w-0 flex-1 text-xs leading-relaxed">{children}</div>
      <button
        type="button"
        className="ec-btn ec-btn-ghost ec-btn-sm !min-h-0 !h-6 !w-6 !p-0 shrink-0"
        aria-label="关闭提示"
        onClick={() => {
          setOpen(false);
          if (!storageKey) return;
          try {
            localStorage.setItem(INLINE_NOTICE_PREFIX + storageKey, "dismissed");
          } catch {
            // Closing still applies for this view when storage is unavailable.
          }
        }}
      >
        <X className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

// ---- Modal (Base UI Dialog) ----

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  wide,
  flushBody,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  wide?: boolean;
  flushBody?: boolean;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="ec-dialog-backdrop" />
        <Dialog.Popup className={`ec-dialog-popup ${wide ? "ec-dialog-popup-wide" : ""}`}>
          <div className="p-5 border-b border-[var(--color-border)] flex items-start justify-between gap-3 shrink-0">
            <div>
              <Dialog.Title className="text-base font-bold">{title}</Dialog.Title>
              {description && (
                <Dialog.Description className="text-xs text-[var(--color-muted)] mt-1">
                  {description}
                </Dialog.Description>
              )}
            </div>
            <Dialog.Close className="ec-btn ec-btn-ghost ec-btn-sm !px-1.5" aria-label="关闭">
              <X className="w-4 h-4" aria-hidden="true" />
            </Dialog.Close>
          </div>
          {flushBody ? (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">{children}</div>
          ) : (
            <div className="p-5 overflow-y-auto flex-1">{children}</div>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ---- Confirm Dialog (Base UI AlertDialog) ----

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  message,
  confirmLabel = "确认",
  destructive,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  message: string;
  confirmLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="ec-dialog-backdrop" />
        <AlertDialog.Popup className="ec-dialog-popup">
          <div className="p-5 border-b border-[var(--color-border)]">
            <AlertDialog.Title className="text-base font-bold">{title}</AlertDialog.Title>
          </div>
          <div className="p-5 text-xs text-[var(--color-muted)] leading-relaxed">
            <AlertDialog.Description>{message}</AlertDialog.Description>
          </div>
          <div className="p-4 border-t border-[var(--color-border)] flex justify-end gap-2 bg-[var(--color-base-200)]">
            <AlertDialog.Close className="ec-btn">取消</AlertDialog.Close>
            <button
              type="button"
              className={`ec-btn ${destructive ? "ec-btn-error" : "ec-btn-primary"}`}
              onClick={() => {
                onConfirm();
                onOpenChange(false);
              }}
            >
              {confirmLabel}
            </button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

// ---- One-time Secret Reveal Modal (clears plaintext on close) ----

export function SecretRevealModal({
  secret,
  title,
  warning,
  label = "一次性凭据",
  onClose,
}: {
  secret: string | null;
  title: string;
  warning: string;
  label?: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const handleCopy = () => {
    if (!secret) return;
    navigator.clipboard?.writeText(secret).then(
      () => toast.push("已复制到剪贴板", "success"),
      () => toast.push("复制失败，请手动选中复制", "warning"),
    );
  };
  return (
    <Modal
      open={secret !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={title}
      description="关闭弹窗后明文将从浏览器内存中立即清除，服务端不会再次返回。"
    >
      <div className="space-y-4">
        <div className="ec-alert ec-alert-warning-dashed">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="text-xs leading-relaxed">{warning}</span>
        </div>
        <div>
          <div className="text-xs font-semibold text-[var(--color-muted)] mb-1.5">{label}</div>
          <div className="ec-code-block p-3.5 flex items-start justify-between gap-3">
            <pre className="font-mono-code text-xs break-all whitespace-pre-wrap select-all m-0">
              {secret ?? ""}
            </pre>
            <button type="button" className="ec-btn ec-btn-primary ec-btn-sm shrink-0" onClick={handleCopy}>
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              复制
            </button>
          </div>
        </div>
        <div className="flex justify-end pt-2">
          <button type="button" className="ec-btn ec-btn-accent" onClick={onClose}>
            我已安全保存，关闭
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---- Copy Inline Button ----

export function CopyButton({ value, label = "复制" }: { value: string; label?: string }) {
  const toast = useToast();
  return (
    <button
      type="button"
      className="ec-btn ec-btn-sm shrink-0"
      onClick={() => {
        navigator.clipboard?.writeText(value).then(
          () => toast.push("已复制到剪贴板", "success"),
          () => toast.push("复制失败，请手动选中复制", "warning"),
        );
      }}
    >
      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
      {label}
    </button>
  );
}
