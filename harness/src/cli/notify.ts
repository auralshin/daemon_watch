// mandate notify: out-of-band channels (webhook, Telegram, Slack). Targets go in config.json, every secret in auth.json.
import { randomBytes } from "node:crypto";
import { createNotifier, NotifyConfigSchema, type ChannelResult, type NotifyConfig } from "../notify/notify.ts";
import { readAuth, readConfig, writeAuth, writeConfig, type Paths } from "../host/home.ts";
import type { InitIo } from "./init.ts";

const USAGE = "usage: mandate notify add webhook <url> | telegram <chat id> | slack [--public-url URL]";

export async function notifyAdd(p: Paths, channel: string | undefined, target: string | undefined, o: { publicUrl?: string; io: InitIo }): Promise<string> {
  const config = readConfig(p);
  const auth = readAuth(p);
  const notify: NotifyConfig = { ...config.notify };
  const secrets = { ...auth.notify };
  const ask = async (q: string) => {
    const v = await o.io.secret(q);
    if (!v) throw new Error("no secret entered; nothing saved");
    return v;
  };
  if (channel === "webhook" && target) {
    notify.webhook = { url: target };
    secrets.webhookSecret = await ask("webhook signing secret (your receiver checks x-mandate-signature with it): ");
  } else if (channel === "telegram" && target) {
    notify.telegram = { chatId: target };
    secrets.telegramBotToken = await ask("Telegram bot token: ");
  } else if (channel === "slack") {
    notify.slack = {};
    secrets.slackWebhookUrl = await ask("Slack incoming webhook URL: ");
  } else throw new Error(USAGE);
  if (o.publicUrl) notify.publicBaseUrl = o.publicUrl;
  // The server that serves /approve signs and checks the links with it; it never leaves auth.json.
  if (notify.publicBaseUrl && !secrets.linkSecret) secrets.linkSecret = randomBytes(32).toString("hex");
  const parsed = NotifyConfigSchema.safeParse(notify);
  if (!parsed.success) throw new Error(`not saved: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  createNotifier(parsed.data, secrets);
  writeAuth(p, { ...auth, notify: secrets });
  writeConfig(p, { ...config, notify: parsed.data });
  return `saved ${channel} notices${notify.publicBaseUrl ? ` with approve/reject links to ${notify.publicBaseUrl}/approve` : ""}; try them with mandate notify test`;
}

/** Rows of [channel, target, secret]; secrets are only said to be set. */
export function notifyList(p: Paths): string[][] {
  const n = readConfig(p).notify ?? {};
  const s = readAuth(p).notify;
  const set = (v: string | undefined, what: string) => (v ? `${what} set` : `${what} missing`);
  return [
    ...(n.publicBaseUrl ? [["links", n.publicBaseUrl, set(s.linkSecret, "link secret")]] : []),
    ...(n.webhook ? [["webhook", n.webhook.url, set(s.webhookSecret, "secret")]] : []),
    ...(n.telegram ? [["telegram", `chat ${n.telegram.chatId}`, set(s.telegramBotToken, "bot token")]] : []),
    ...(n.slack ? [["slack", "incoming webhook", set(s.slackWebhookUrl, "webhook URL")]] : []),
  ];
}

export async function notifyTest(p: Paths): Promise<ChannelResult[]> {
  const n = readConfig(p).notify;
  if (!n) throw new Error(`no channels: ${USAGE}`);
  return createNotifier(n, readAuth(p).notify).send({ type: "trigger-fired", triggers: [{ id: "test", kind: "test", detail: "test notice from mandate notify test" }], run: "skipped", note: "nothing was traded" });
}
