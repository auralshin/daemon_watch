// Out-of-band notices: an HMAC-signed webhook, Telegram and Slack. Text is built here from fixed phrases, numbers
// and checked ids, never plugin text; secrets and the agent's own notes never go out. Approve/reject URLs ride only in buttons
// and the webhook body, never in message text, so link previewers do not fetch them.
import { createHmac } from "node:crypto";
import { z } from "zod";
import { VENUE_ID, wallClock, type Clock } from "../core/types.ts";
import { approvalLinkToken, type LinkDecision } from "../security/approvals.ts";
import { capText, oneLine } from "../security/sanitize.ts";
import { registerSecrets, safeText } from "../security/secrets.ts";

const httpUrl = z.url({ protocol: /^https?$/ });
export const NotifyConfigSchema = z.strictObject({
  /** Where the approve/reject link route is served, e.g. https://mandate.example.com. No links without it. */
  publicBaseUrl: httpUrl.optional(),
  webhook: z.strictObject({ url: httpUrl }).optional(),
  telegram: z.strictObject({ chatId: z.union([z.string().min(1), z.number().int()]), apiBase: httpUrl.optional() }).optional(),
  /** The incoming-webhook URL is a secret: it comes from NotifySecrets.slackWebhookUrl. */
  slack: z.strictObject({}).optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
});
export type NotifyConfig = z.input<typeof NotifyConfigSchema>;
/** linkSecret signs approve/reject links (security's approvalLinkToken); the server verifies them with the same secret. */
export type NotifySecrets = { webhookSecret?: string; telegramBotToken?: string; slackWebhookUrl?: string; linkSecret?: string };

/** An `Approval` from the store fits as is. Only the bound action's type and venue are shown: its summary can be plugin text, and its reason is the agent's note. */
export type ApprovalNotice = { id: string; action: unknown; usdNotional: number; expiresAt: number };
export type NotifyEvent =
  | { type: "needs-approval"; approval: ApprovalNotice }
  | { type: "trigger-fired"; triggers: { id: string; kind: string; detail: string }[]; run: "started" | "skipped"; note?: string }
  | { type: "trigger-error" | "trigger-recovered"; triggers: { id: string; kind: string }[] }
  | { type: "kill-switch"; paused: boolean; by?: string }
  | { type: "breaker-tripped"; drawdownPct: number; maxPct?: number };
export type Channel = "webhook" | "telegram" | "slack";
export type ChannelResult = { channel: Channel; ok: boolean; status?: number; error?: string };
export type Notifier = { channels: Channel[]; send(event: NotifyEvent): Promise<ChannelResult[]> };

const APPROVAL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ACTION_TYPE = /^[a-z][a-z-]{1,19}$/;
const word = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : undefined);
const num = (n: number) => (Number.isFinite(n) ? String(Number(n.toPrecision(4))) : "n/a");
const usd = (n: number) => (Number.isFinite(n) ? `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : "an unknown amount");
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function createNotifier(config: NotifyConfig, secrets: NotifySecrets, clock: Clock = wallClock): Notifier {
  const c = NotifyConfigSchema.parse(config);
  if (c.webhook && !secrets.webhookSecret) throw new Error("notify: the webhook needs webhookSecret (it signs every body)");
  if (c.telegram && !secrets.telegramBotToken) throw new Error("notify: telegram needs telegramBotToken");
  if (c.slack && !secrets.slackWebhookUrl) throw new Error("notify: slack needs slackWebhookUrl");
  if (c.slack && !httpUrl.safeParse(secrets.slackWebhookUrl).success) throw new Error("notify: slackWebhookUrl is not an http(s) URL");
  if (c.publicBaseUrl && !secrets.linkSecret) throw new Error("notify: publicBaseUrl needs linkSecret to sign approve/reject links");
  // A short secret fails here, not silently at the first held action.
  if (c.publicBaseUrl) approvalLinkToken("check", "approved", 0, secrets.linkSecret!);
  const timeoutMs = c.timeoutMs ?? 5000;
  registerSecrets(secrets);
  const clean = (s: unknown, max: number) => safeText(oneLine(String(s)), max);
  const channels: Channel[] = [...(c.webhook ? ["webhook" as const] : []), ...(c.telegram ? ["telegram" as const] : []), ...(c.slack ? ["slack" as const] : [])];

  function links(a: ApprovalNotice): { approve: string; reject: string } | undefined {
    if (!c.publicBaseUrl || !APPROVAL_ID.test(a.id) || !Number.isSafeInteger(a.expiresAt)) return undefined;
    const base = c.publicBaseUrl.endsWith("/") ? c.publicBaseUrl : `${c.publicBaseUrl}/`;
    const url = (d: LinkDecision) => {
      const u = new URL("approve", base);
      u.searchParams.set("token", approvalLinkToken(a.id, d, a.expiresAt, secrets.linkSecret!));
      return u.toString();
    };
    return { approve: url("approved"), reject: url("rejected") };
  }

  function render(e: NotifyEvent, linked: boolean): string {
    switch (e.type) {
      case "needs-approval": {
        const a = e.approval;
        const act = (a.action as { action?: { type?: unknown; venue?: unknown } } | null | undefined)?.action;
        const type = word(act?.type, ACTION_TYPE);
        const venue = word(act?.venue, VENUE_ID);
        const what = type && venue ? `: ${type} on ${venue}` : "";
        const exp = Number.isFinite(a.expiresAt) ? ` It expires at ${new Date(a.expiresAt).toISOString()}.` : "";
        const how = linked ? " Use the buttons to approve or reject; the action runs through every gate again." : " Approve or reject it in the terminal or the web UI.";
        return `Mandate: an action needs your approval${what} (${usd(a.usdNotional)}).${exp}${how}`;
      }
      case "trigger-fired": {
        const head = `Mandate watch: ${e.triggers.length} trigger(s) fired; ${e.run === "started" ? "the agent is checking" : "no agent run"}${e.note ? ` (${clean(e.note, 160)})` : ""}.`;
        return [head, ...e.triggers.slice(0, 10).map((t) => `- ${clean(t.id, 40)} (${clean(t.kind, 20)}): ${clean(t.detail, 200)}`)].join("\n");
      }
      case "trigger-error":
      case "trigger-recovered": {
        const head = `Mandate watch: ${e.triggers.length} trigger(s) ${e.type === "trigger-recovered" ? "can read their data again." : "cannot read their data, so they are not being checked; see the watch status."}`;
        return [head, ...e.triggers.slice(0, 10).map((t) => `- ${clean(t.id, 40)} (${clean(t.kind, 20)})`)].join("\n");
      }
      case "kill-switch":
        return `${e.paused ? "Mandate: kill switch ON. New risk is paused; repay and reduce-only stay open." : "Mandate: kill switch off. Trading resumed."}${e.by ? ` By ${clean(e.by, 40)}.` : ""}`;
      case "breaker-tripped":
        return `Mandate: drawdown breaker tripped: 24h drawdown ${num(e.drawdownPct)}%${e.maxPct !== undefined ? ` (limit ${num(e.maxPct)}%)` : ""}. New risk is blocked.`;
    }
  }

  async function post(channel: Channel, url: string, body: string, headers: Record<string, string> = {}): Promise<ChannelResult> {
    try {
      // A redirect would carry the signed body somewhere else.
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      await res.body?.cancel();
      return res.ok ? { channel, ok: true, status: res.status } : { channel, ok: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (err) {
      const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : "";
      return { channel, ok: false, error: clean(`${err instanceof Error ? err.message : String(err)}${cause}`, 200) };
    }
  }

  async function send(e: NotifyEvent): Promise<ChannelResult[]> {
    let l: ReturnType<typeof links>;
    let text: string;
    try {
      l = e.type === "needs-approval" ? links(e.approval) : undefined;
      text = capText(render(e, !!l), 2900);
    } catch (err) {
      return channels.map((channel) => ({ channel, ok: false, error: clean(`could not build the notice: ${err instanceof Error ? err.message : String(err)}`, 200) }));
    }
    const at = clock.now();
    const jobs: Promise<ChannelResult>[] = [];
    if (c.webhook) {
      const body = JSON.stringify({ type: e.type, at, text, ...(e.type === "needs-approval" ? { approvalId: e.approval.id } : {}), ...(l ? { links: l } : {}) });
      const sig = createHmac("sha256", secrets.webhookSecret!).update(`${at}.${body}`).digest("hex");
      jobs.push(post("webhook", c.webhook.url, body, { "x-mandate-timestamp": String(at), "x-mandate-signature": `sha256=${sig}` }));
    }
    if (c.telegram) {
      const keyboard = l ? { reply_markup: { inline_keyboard: [[{ text: "Approve", url: l.approve }, { text: "Reject", url: l.reject }]] } } : {};
      const api = (c.telegram.apiBase ?? "https://api.telegram.org").replace(/\/$/, "");
      jobs.push(post("telegram", `${api}/bot${secrets.telegramBotToken}/sendMessage`, JSON.stringify({ chat_id: c.telegram.chatId, text, disable_web_page_preview: true, ...keyboard })));
    }
    if (c.slack) {
      const button = (label: string, url: string, style: string) => ({ type: "button", text: { type: "plain_text", text: label }, style, url });
      const actions = l ? [{ type: "actions", elements: [button("Approve", l.approve, "primary"), button("Reject", l.reject, "danger")] }] : [];
      jobs.push(post("slack", secrets.slackWebhookUrl!, JSON.stringify({ text: slackEscape(text), blocks: [{ type: "section", text: { type: "plain_text", text } }, ...actions] })));
    }
    return Promise.all(jobs);
  }

  return { channels, send };
}
