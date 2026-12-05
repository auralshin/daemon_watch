// Pure terminal rendering: colours (off under NO_COLOR or without a TTY), the eight-gate strip, boxes and tables.
// Every string that came from a model, a venue or a file goes through termSafe before it reaches the terminal.
import type { Action, PipelineResult, Portfolio } from "../core/types.ts";
import { redactSecrets } from "../security/secrets.ts";

export type Colors = ReturnType<typeof colors>;
export function colors(on: boolean) {
  const w = (open: number, close: number) => (s: string) => (on ? `\x1b[${open}m${s}\x1b[${close}m` : s);
  return { on, bold: w(1, 22), dim: w(2, 22), red: w(31, 39), green: w(32, 39), yellow: w(33, 39), blue: w(34, 39), magenta: w(35, 39), cyan: w(36, 39), gray: w(90, 39) };
}
export const colorOn = (stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv = process.env) => !env.NO_COLOR && (!!env.FORCE_COLOR || !!stream.isTTY);

/** Removes escape sequences and control characters (keeps newline and tab), so text cannot move the cursor or recolour the screen.
 * Secrets are redacted after the control characters go, so an escape inside a key cannot hide it. */
export const termSafe = (s: string) => redactSecrets(s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
const ANSI = /\x1b\[[0-9;]*m/g;
export const width = (s: string) => [...s.replace(ANSI, "")].length;
const pad = (s: string, n: number, right = false) => (right ? " ".repeat(Math.max(0, n - width(s))) + s : s + " ".repeat(Math.max(0, n - width(s))));
export const short = (h: string) => (h.length > 14 ? `${h.slice(0, 6)}…${h.slice(-4)}` : h);

const usdFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
export const usd = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? "—" : usdFmt.format(n));

// ---------- gates ----------
/** Eight cells for gates 1-8: ● passed, ✕ failed, ◐ held for a human, ○ not reached. */
export function gateStrip(r: PipelineResult | undefined, c: Colors): string {
  let out = "";
  for (let n = 1; n <= 8; n++) {
    const gs = r?.gates.filter((g) => g.n === n) ?? [];
    if (!gs.length) out += c.gray("○");
    else if (gs.every((g) => g.pass)) out += c.green("●");
    else if (r?.status === "needs-approval" && gs.some((g) => g.name === "approval" && !g.pass)) out += c.yellow("◐");
    else out += c.red("✕");
  }
  return out;
}

const STATUS: Record<string, [string, keyof Colors]> = {
  previewed: ["previewed", "cyan"],
  executed: ["filled", "green"],
  "dry-run": ["dry-run", "cyan"],
  rejected: ["rejected", "red"],
  "needs-approval": ["held", "yellow"],
  reverted: ["reverted", "red"],
  error: ["error", "red"],
};
export function statusLabel(status: string, c: Colors): string {
  const [label, color] = STATUS[status] ?? [status, "gray"];
  return (c[color] as (s: string) => string)(label);
}

export function actionText(a: Partial<Action> | undefined): string {
  if (!a) return "";
  const x = a as Record<string, unknown>;
  const parts =
    a.type === "swap" ? [x.amountIn, x.tokenIn, "→", x.tokenOut]
    : a.type === "order" ? [x.side, x.size, x.market, x.orderType, x.price ? `@ ${x.price}` : "", x.reduceOnly ? "reduce-only" : ""]
    : a.type === "cancel" ? [x.market, x.cloid]
    : a.type === "leverage" ? [x.market, `${x.leverage}x`]
    : a.type === "lp-add" || a.type === "lp-remove" ? [Array.isArray(x.pair) ? x.pair.join("/") : "", x.amountUsd ? `$${x.amountUsd}` : ""]
    : a.type === "collateral" ? [x.asset, x.enabled ? "on" : "off"]
    : [x.amount, x.asset];
  return termSafe([a.venue, a.type, ...parts].filter((p) => p !== undefined && p !== "").join(" "));
}

/** Why a result stopped, or what it did. */
export function resultDetail(r: PipelineResult): string {
  const failed = r.gates.find((g) => !g.pass);
  if (r.status === "executed" && r.fill) return Object.entries(r.fill).map(([k, v]) => `${k} ${v}`).join(" · ");
  if (failed) return `gate ${failed.n} ${failed.name}: ${failed.detail}`;
  return r.reason ?? r.gates.at(-1)?.detail ?? "";
}

/** One tool call: the gate strip and outcome for actions, a tick or the error for reads. */
export function toolLines(e: { name: string; isError: boolean; output: string; result?: PipelineResult }, c: Colors): string[] {
  const name = termSafe(e.name).padEnd(16);
  const r = e.result;
  if (r) {
    const head = `  ${c.gray("▸")} ${name} ${gateStrip(r, c)}  ${pad(statusLabel(r.status, c), 9)}  ${actionText(r.action)}`;
    const detail = r.status === "previewed" && !r.reason ? "" : termSafe(resultDetail(r)).slice(0, 160);
    return detail ? [head, `    ${" ".repeat(16)} ${c.gray(detail)}`] : [head];
  }
  if (!e.isError) return [`  ${c.gray("▸")} ${name} ${c.green("✓")}`];
  return [`  ${c.gray("▸")} ${name} ${c.red("✕")} ${c.gray(termSafe(e.output).replace(/\s+/g, " ").slice(0, 140))}`];
}

// ---------- layout ----------
/** Cuts to n visible characters, keeping colour codes intact and closing them. */
export function clip(s: string, n: number): string {
  if (width(s) <= n) return s;
  let out = "";
  let seen = 0;
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) out += part;
    else for (const ch of part) if (seen < n - 1) (out += ch), seen++;
  }
  return `${out}…${s.includes("\x1b[") ? "\x1b[0m" : ""}`;
}

/** At most `max` columns wide: longer lines are clipped so the border never wraps. */
export function box(title: string, lines: string[], c: Colors, color: keyof Colors = "gray", max = 100): string {
  const paint = c[color] as (s: string) => string;
  title = clip(title, max - 6);
  lines = lines.map((l) => clip(l, max - 4));
  const inner = Math.max(width(title) + 2, ...lines.map(width));
  const top = paint(`╭─ `) + c.bold(title) + paint(` ${"─".repeat(Math.max(0, inner - width(title) - 1))}╮`);
  const body = lines.map((l) => `${paint("│")} ${pad(l, inner)} ${paint("│")}`);
  return [top, ...body, paint(`╰${"─".repeat(inner + 2)}╯`)].join("\n");
}

/** Columns aligned by visible width; columns listed in `right` are right-aligned (numbers). */
export function table(header: string[], rows: string[][], c: Colors, right: number[] = []): string {
  const widths = header.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ""))));
  const line = (cells: string[]) => cells.map((cell, i) => pad(cell, widths[i], right.includes(i))).join("  ").trimEnd();
  return [c.dim(line(header)), c.gray(widths.map((w) => "─".repeat(w)).join("  ")), ...rows.map(line)].join("\n");
}

export type FooterInfo = { provider: string; model: string; env: string; status: string; mandateHash: string; nav?: number; venues: string[]; paused: boolean };
export function footer(f: FooterInfo, c: Colors): string {
  const status = f.paused ? c.red("killed") : f.status === "active" ? c.green("active") : c.yellow(f.status);
  const env = f.env === "live" ? c.red(f.env) : f.env === "fork" ? c.yellow(f.env) : c.cyan(f.env);
  const sep = c.gray(" · ");
  return [c.bold(termSafe(`${f.provider}/${f.model || "(no model)"}`)), env, `mandate ${status} ${c.gray(short(f.mandateHash))}`, `NAV ${usd(f.nav)}`, termSafe(f.venues.join(", ") || "no venues")].join(sep);
}

export function portfolioLines(pf: Portfolio, c: Colors): string[] {
  const r = pf.risk;
  const breaker = r.breaker === "ok" ? c.green("ok") : r.breaker === "warn" ? c.yellow("warn") : c.red("tripped");
  const lines = [
    `NAV ${c.bold(usd(pf.navUsd))}   gross exposure ${usd(pf.grossExposureUsd)}   24h drawdown ${r.drawdown24hPct.toFixed(2)}%   breaker ${breaker}`,
    `min health factor ${r.minHealthFactor === null ? "—" : r.minHealthFactor.toFixed(2)}   nearest liquidation ${r.nearestLiquidationPct === null ? "—" : `${r.nearestLiquidationPct.toFixed(1)}%`}`,
  ];
  for (const v of pf.venues) lines.push(`${termSafe(v.venue).padEnd(14)} ${v.error ? c.red(termSafe(v.error).slice(0, 90)) : `${usd(v.equityUsd)}  ${c.gray(termSafe(v.label))}`}`);
  return lines;
}

export function positionRows(pf: Portfolio): string[][] {
  return pf.venues.flatMap((v) => v.positions.map((p) => [termSafe(p.venue), p.kind, termSafe(p.label), termSafe(p.asset), usd(p.usd)]));
}
