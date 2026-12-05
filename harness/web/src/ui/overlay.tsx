import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api, isAuthError } from "../api/client.ts";
import { refreshAppState } from "../api/hooks.ts";
import { getAdminToken, setAdminToken } from "../api/token.ts";
import { isRepeatActivation } from "../lib/keys.ts";
import { Button, Input, type Tone } from "./basics.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { syncModal } from "./modal.ts";

// ---------- Dialog ----------
export type DialogProps = {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
  /** "danger" gives the red border used when pausing. */
  tone?: "default" | "danger";
  /** Accepted and not drawn. */
  icon?: IconName;
};
/** Native <dialog> (top layer, focus trap, Esc). Content mounts only while open; focus goes to `[data-autofocus]`, else the first field. */
export function Dialog({ open, onClose, title, children, footer, width = 460, tone = "default" }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => (ref.current ? syncModal(ref.current, open) : undefined), [open]);
  return (
    <dialog
      ref={ref}
      className={`dialog dialog-${tone}`}
      style={{ width }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === ref.current && onClose()}
      onKeyDown={(e) => isRepeatActivation(e) && e.preventDefault()}
    >
      {open && (
        <div className="dialog-inner">
          <header className="dialog-head">
            <h2>{title}</h2>
            <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
              <Icon name="x" size={14} />
            </button>
          </header>
          <div className="dialog-body">{children}</div>
          {footer && <footer className="dialog-foot">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
}

// ---------- Toast ----------
export type ToastInput = { title: ReactNode; body?: ReactNode; tone?: Tone; ttlMs?: number };
type ToastItem = ToastInput & { id: number };
let toasts: ToastItem[] = [];
let toastSeq = 0;
const toastListeners = new Set<() => void>();
const emitToasts = () => toastListeners.forEach((l) => l());

/** toast({ title: "Paused", tone: "down" }) → id. Default 5 s; ttlMs 0 keeps it until dismissed. */
export function toast(t: ToastInput): number {
  const id = ++toastSeq;
  toasts = [...toasts.slice(-4), { ...t, id }];
  emitToasts();
  const ttl = t.ttlMs ?? 5000;
  if (ttl > 0) setTimeout(() => dismissToast(id), ttl);
  return id;
}
export function dismissToast(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emitToasts();
}

/** Mounted once by the shell. */
export function ToastHost() {
  const list = useSyncExternalStore(
    (l) => {
      toastListeners.add(l);
      return () => toastListeners.delete(l);
    },
    () => toasts,
  );
  return (
    <div className="toasts" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`toast tone-${t.tone ?? "neutral"}`} role="status">
          <div className="toast-title">{t.title}</div>
          {t.body && <div className="toast-body">{t.body}</div>}
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
            <Icon name="x" size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

// ---------- HoldToArm ----------
export type HoldToArmProps = {
  onArm: () => void;
  label: ReactNode;
  /** Default 800 ms (spec). */
  holdMs?: number;
  /** "neutral" looks like a default button with a grey fill: for hold actions that are not dangerous. */
  tone?: "down" | "warn" | "accent" | "neutral";
  /** Accepted and not drawn. */
  icon?: IconName;
  disabled?: boolean;
  size?: "sm" | "md" | "lg";
  title?: string;
};
/** Press and hold (pointer, Space or Enter) to arm; releasing early cancels. The button fills left to right, no state per frame. */
export function HoldToArm({ onArm, label, holdMs = 800, tone = "down", disabled, size = "md", title }: HoldToArmProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const raf = useRef(0);
  const start = () => {
    if (disabled || raf.current) return;
    const t0 = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / holdMs);
      ref.current?.style.setProperty("--p", String(p));
      if (p >= 1) {
        stop();
        onArm();
      } else raf.current = requestAnimationFrame(step);
    };
    ref.current?.setAttribute("data-holding", "true");
    raf.current = requestAnimationFrame(step);
  };
  const stop = () => {
    cancelAnimationFrame(raf.current);
    raf.current = 0;
    ref.current?.style.setProperty("--p", "0");
    ref.current?.removeAttribute("data-holding");
  };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  return (
    <button
      ref={ref}
      type="button"
      className={`hold hold-${tone} hold-${size}`}
      disabled={disabled}
      title={title ?? `Hold ${holdMs} ms`}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        start();
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onKeyDown={(e) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) {
          e.preventDefault();
          start();
        }
      }}
      onKeyUp={(e) => (e.key === " " || e.key === "Enter") && stop()}
      onBlur={stop}
    >
      <span className="hold-label">{label}</span>
    </button>
  );
}

// ---------- Admin token prompt ----------
type Prompt = { reason: string; resolve: (t: string | null) => void } | null;
let prompt: Prompt = null;
const promptListeners = new Set<() => void>();
const emitPrompt = () => promptListeners.forEach((l) => l());

/** Resolves with the held admin token, or asks for one. null when the operator cancels. */
export function ensureAdminToken(reason = "This action needs the admin token."): Promise<string | null> {
  const held = getAdminToken();
  if (held) return Promise.resolve(held);
  return new Promise((resolve) => {
    prompt?.resolve(null);
    prompt = { reason, resolve };
    emitPrompt();
  });
}

/** Runs an admin call; asks for the token first if needed and once more if the server rejects it. null if cancelled. */
export async function withAdmin<T>(fn: () => Promise<T>, reason?: string): Promise<T | null> {
  if (!(await ensureAdminToken(reason))) return null;
  try {
    return await fn();
  } catch (e) {
    if (!isAuthError(e)) throw e;
    if (!(await ensureAdminToken("The server rejected that token. Enter it again."))) return null;
    return fn();
  }
}

/** Mounted once by the shell. */
export function AdminPromptHost() {
  const p = useSyncExternalStore(
    (l) => {
      promptListeners.add(l);
      return () => promptListeners.delete(l);
    },
    () => prompt,
  );
  const [value, setValue] = useState("");
  const close = (t: string | null) => {
    if (t) setAdminToken(t);
    p?.resolve(t);
    prompt = null;
    setValue("");
    emitPrompt();
  };
  return (
    <Dialog
      open={!!p}
      onClose={() => close(null)}
      title="Admin token"
      width={420}
      footer={
        <>
          <Button variant="ghost" onClick={() => close(null)}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!value.trim()} onClick={() => close(value.trim())}>
            Unlock
          </Button>
        </>
      }
    >
      <form
        className="col"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) close(value.trim());
        }}
      >
        <p className="muted">{p?.reason}</p>
        <Input type="password" data-autofocus autoComplete="off" placeholder="Admin token" value={value} onChange={(e) => setValue(e.target.value)} mono />
        <p className="dim t-12">Kept in this tab's session storage and sent as a bearer header. Never stored in the bundle.</p>
      </form>
    </Dialog>
  );
}

// ---------- Kill switch ----------
/** Confirm dialog for pausing or resuming the agent (registry pause + AgentAccount pause). */
export function KillSwitchDialog({ open, onClose, paused }: { open: boolean; onClose: () => void; paused: boolean }) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      const r = await withAdmin(() => api.adminPause(!paused), paused ? "Resuming the agent needs the admin token." : "Pausing the agent needs the admin token.");
      if (r !== null) {
        toast({ title: paused ? "Agent resumed" : "Agent paused", body: paused ? "Actions run through the checks again." : "Risk-increasing actions are blocked off-chain and on-chain.", tone: paused ? "guard" : "down" });
        void refreshAppState();
        onClose();
      }
    } catch (e) {
      toast({ title: paused ? "Could not resume the agent" : "Could not pause the agent", body: e instanceof Error ? e.message : String(e), tone: "down" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      tone={paused ? "default" : "danger"}
      title={paused ? "Resume the agent?" : "Pause the agent?"}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} data-autofocus>
            Cancel
          </Button>
          <Button variant={paused ? "guard" : "danger"} loading={busy} onClick={go}>
            {paused ? "Resume agent" : "Pause agent"}
          </Button>
        </>
      }
    >
      {paused ? (
        <p className="muted">Actions are allowed again, still bounded by every check and the on-chain hook.</p>
      ) : (
        <ul className="effects">
          <li>Every risk-increasing action is blocked by the Policy check and by the on-chain hook.</li>
          <li>Repaying debt and reduce-only orders stay open, so positions can still be closed.</li>
          <li>The on-chain registry and the agent account are paused.</li>
          <li>
            The ENS record <span className="mono">harness.status</span> changes to <b>paused</b>.
          </li>
        </ul>
      )}
    </Dialog>
  );
}
