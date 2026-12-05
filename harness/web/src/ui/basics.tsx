import { useLayoutEffect, useRef, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { Icon, type IconName } from "./icons.tsx";

export type Tone = "neutral" | "accent" | "guard" | "up" | "down" | "warn" | "info";
const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export type PanelProps = {
  title?: ReactNode;
  /** Right side of the 36px header: tabs, buttons, status. */
  actions?: ReactNode;
  /** Shows "stale 4.2s" in warn in the header. */
  stale?: string | null;
  /** "down" draws a red border for a real alarm; the other values draw nothing. */
  glow?: "guard" | "accent" | "down";
  /** Content padding (12px) on by default; set false for flush tables and charts. */
  pad?: boolean;
  footer?: ReactNode;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
};
export function Panel({ title, actions, stale, glow, pad = true, footer, className, style, children }: PanelProps) {
  return (
    <section className={cx("panel", glow && `glow-${glow}`, className)} style={style}>
      {(title || actions || stale) && (
        <header className="panel-head">
          <div className="panel-title">{typeof title === "string" ? <span className="panel-title-text">{title}</span> : title}</div>
          {stale && <span className="stale num">stale {stale}</span>}
          <div className="panel-actions">{actions}</div>
        </header>
      )}
      <div className={cx("panel-body", pad && "pad")}>{children}</div>
      {footer && <footer className="panel-foot">{footer}</footer>}
    </section>
  );
}

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "up" | "down" | "ghost" | "guard" | "danger";
  size?: "sm" | "md" | "lg";
  icon?: IconName;
  loading?: boolean;
  /** Keyboard hint shown on the right, e.g. "⌘↵". */
  kbd?: string;
  block?: boolean;
};
export function Button({ variant = "default", size = "md", icon, loading, kbd, block, className, children, disabled, type = "button", ...rest }: ButtonProps) {
  return (
    <button type={type} className={cx("btn", `btn-${variant}`, `btn-${size}`, block && "btn-block", className)} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <span className="spinner" aria-hidden="true" /> : icon && <Icon name={icon} size={size === "sm" ? 13 : 15} />}
      {children !== undefined && <span className="btn-label">{children}</span>}
      {kbd && <kbd className="kbd">{kbd}</kbd>}
    </button>
  );
}

export type PillProps = { tone?: Tone; variant?: "soft" | "outline" | "solid"; dot?: boolean | "pulse"; icon?: IconName; title?: string; className?: string; children?: ReactNode };
export function Pill({ tone = "neutral", variant = "soft", dot, icon, title, className, children }: PillProps) {
  return (
    <span className={cx("pill", `pill-${variant}`, `tone-${tone}`, className)} title={title}>
      {dot && <span className="dot" data-pulse={dot === "pulse" || undefined} />}
      {icon && <Icon name={icon} size={12} />}
      {children}
    </span>
  );
}

export const Kbd = ({ children }: { children: ReactNode }) => <kbd className="kbd">{children}</kbd>;

/**
 * Restarts a 600 ms flash whenever `value` changes, by alternating two keyframe names through data-flash
 * (no React state per flash). `dir` picks up/down colours; by default it compares numbers.
 */
export function Flash({ value, dir, className, children }: { value: string | number | null | undefined; dir?: "up" | "down"; className?: string; children?: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef(value);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || prev.current === value) return;
    const d = dir ?? (Number(value) >= Number(prev.current) ? "up" : "down");
    prev.current = value;
    el.dataset.dir = d;
    el.dataset.flash = el.dataset.flash === "a" ? "b" : "a";
  }, [value, dir]);
  return (
    <span ref={ref} className={cx("flash", className)}>
      {children ?? value}
    </span>
  );
}

export type StatProps = {
  label: ReactNode;
  value: ReactNode;
  /** Secondary line (e.g. "+2.1% · 24h"). */
  sub?: ReactNode;
  tone?: Tone;
  size?: "sm" | "md" | "lg" | "hero";
  /** When set, the value flashes on change. */
  flashOn?: string | number | null;
  hint?: string;
  className?: string;
};
export function Stat({ label, value, sub, tone, size = "md", flashOn, hint, className }: StatProps) {
  const v = <span className={cx("stat-value", "num", tone && tone !== "neutral" && tone)}>{value}</span>;
  return (
    <div className={cx("stat", `stat-${size}`, className)} title={hint}>
      <div className="label">{label}</div>
      {flashOn !== undefined ? <Flash value={flashOn}>{v}</Flash> : v}
      {sub !== undefined && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export type TabItem<T extends string> = { id: T; label: ReactNode; count?: number; disabled?: boolean; /** Segmented only: the selected tab takes the buy or sell colour. */ tone?: "up" | "down" };
export type TabsProps<T extends string> = {
  tabs: readonly TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  /** underline: panel headers; segmented: venue/side switches. */
  variant?: "underline" | "segmented";
  size?: "sm" | "md";
  "aria-label"?: string;
  className?: string;
};
export function Tabs<T extends string>({ tabs, value, onChange, variant = "underline", size = "md", className, ...aria }: TabsProps<T>) {
  return (
    <div role="tablist" aria-label={aria["aria-label"]} className={cx("tabs", `tabs-${variant}`, `tabs-${size}`, className)}>
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={t.id === value}
          disabled={t.disabled}
          data-tone={t.tone}
          className="tab"
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
            const live = tabs.filter((x) => !x.disabled);
            const i = live.findIndex((x) => x.id === value);
            const next = live[(i + (e.key === "ArrowRight" ? 1 : live.length - 1)) % live.length];
            if (next) onChange(next.id);
          }}
        >
          {t.label}
          {t.count !== undefined && <span className="tab-count num">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Field({ label, hint, error, children, className }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={cx("field", className)}>
      <span className="label">{label}</span>
      {children}
      {error ? <span className="field-msg down">{error}</span> : hint ? <span className="field-msg dim">{hint}</span> : null}
    </label>
  );
}

export type InputProps = InputHTMLAttributes<HTMLInputElement> & { prefix?: ReactNode; suffix?: ReactNode; mono?: boolean; invalid?: boolean };
export function Input({ prefix, suffix, mono, invalid, className, ...rest }: InputProps) {
  return (
    <span className={cx("input", mono && "num", invalid && "invalid", className)}>
      {prefix && <span className="input-affix">{prefix}</span>}
      <input {...rest} aria-invalid={invalid || undefined} />
      {suffix && <span className="input-affix">{suffix}</span>}
    </span>
  );
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={cx("input", "select", className)}>
      <select {...rest}>{children}</select>
      <Icon name="chevron" size={12} className="select-caret" />
    </span>
  );
}

export function Switch({ checked, onChange, label, disabled, tone = "accent" }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean; tone?: Tone }) {
  return (
    <label className={cx("switch", `tone-${tone}`, disabled && "disabled")}>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
      {label && <span>{label}</span>}
    </label>
  );
}

/** Fixed-height placeholder rows, so nothing shifts when data lands. */
export function Skeleton({ rows = 3, height = 16 }: { rows?: number; height?: number }) {
  return (
    <div className="skeleton-wrap" aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton" style={{ height, width: `${92 - ((i * 17) % 35)}%` }} />
      ))}
    </div>
  );
}

/** One muted line: title, then the next action inline. `icon` is accepted and not drawn. */
export function Empty({ title, children }: { icon?: IconName; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-title">{title}</span>
      {children && <span className="empty-body">{children}</span>}
    </div>
  );
}
