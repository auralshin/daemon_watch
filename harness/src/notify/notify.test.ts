import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { verifyApprovalLinkToken } from "../security/approvals.ts";
import { createNotifier, type NotifyEvent } from "./notify.ts";

type Hit = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
const hits: Hit[] = [];
let reply = 200;
let server: Server;
let base = "";

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      res.writeHead(reply, { "content-type": "application/json" }).end(JSON.stringify({ ok: reply === 200 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  hits.length = 0;
  reply = 200;
});

const SECRETS = { webhookSecret: "whsec-0123456789abcdef", telegramBotToken: "123456:TG-SECRET-TOKEN-abcdef", slackWebhookUrl: "", linkSecret: "link-secret-0123456789abcdef0123456789" };
const clock = { now: () => 1_764_400_000_000 };
const bound = { action: { type: "swap", venue: "uniswap-v4", tokenIn: "USDC", tokenOut: "WETH", amountIn: "5000" }, mandateHash: "0xabc", version: 1 };
const approval: NotifyEvent = { type: "needs-approval", approval: { id: "a1b2c3", action: bound, usdNotional: 5000, expiresAt: 1_764_400_600_000 } };

function all() {
  return createNotifier(
    { publicBaseUrl: "https://mandate.example.com/base", webhook: { url: `${base}/hook` }, telegram: { chatId: 42, apiBase: base }, slack: {} },
    { ...SECRETS, slackWebhookUrl: `${base}/slack/T000/B000/SLACKSECRETPATH` },
    clock,
  );
}
const hit = (prefix: string) => hits.find((h) => h.url.startsWith(prefix))!;

test("needs-approval: signed webhook, Telegram URL buttons and Slack link buttons carry the signed links", async () => {
  const results = await all().send(approval);
  assert.deepEqual(results.map((r) => [r.channel, r.ok]), [["webhook", true], ["telegram", true], ["slack", true]]);

  const wh = hit("/hook");
  assert.equal(wh.method, "POST");
  assert.equal(wh.headers["x-mandate-timestamp"], String(clock.now()));
  const sig = createHmac("sha256", SECRETS.webhookSecret).update(`${clock.now()}.${wh.body}`).digest("hex");
  assert.equal(wh.headers["x-mandate-signature"], `sha256=${sig}`);
  const body = JSON.parse(wh.body);
  assert.equal(body.type, "needs-approval");
  assert.equal(body.approvalId, "a1b2c3");
  const { approve, reject } = body.links;
  for (const [url, decision] of [[approve, "approved"], [reject, "rejected"]]) {
    const u = new URL(url);
    assert.equal(`${u.origin}${u.pathname}`, "https://mandate.example.com/base/approve");
    assert.deepEqual(verifyApprovalLinkToken(u.searchParams.get("token")!, SECRETS.linkSecret, clock.now()), { id: "a1b2c3", decision, expiresAt: 1_764_400_600_000 });
  }
  assert.ok(!wh.body.includes(SECRETS.linkSecret));
  assert.ok(!body.text.includes("http"), "links stay out of the message text");

  const tg = hit("/bot");
  assert.equal(tg.url, `/bot${SECRETS.telegramBotToken}/sendMessage`);
  const tb = JSON.parse(tg.body);
  assert.equal(tb.chat_id, 42);
  assert.equal(tb.parse_mode, undefined);
  assert.deepEqual(tb.reply_markup.inline_keyboard, [[{ text: "Approve", url: approve }, { text: "Reject", url: reject }]]);
  assert.match(tb.text, /needs your approval: swap on uniswap-v4 \(\$5,000\)/);
  assert.ok(!tb.text.includes("http"));

  const sl = JSON.parse(hit("/slack").body);
  assert.equal(sl.blocks[0].text.type, "plain_text");
  assert.deepEqual(sl.blocks[1].elements.map((b: { url: string }) => b.url), [approve, reject]);
});

test("no links without a public base URL; the text says where to decide", async () => {
  await createNotifier({ webhook: { url: `${base}/hook` } }, SECRETS, clock).send(approval);
  const body = JSON.parse(hit("/hook").body);
  assert.equal(body.links, undefined);
  assert.match(body.text, /terminal or the web UI/);
});

test("an approval notice names only the action type and venue: the stored summary and the agent's note never go out", async () => {
  const a = { id: "x1", action: bound, summary: "swap via https://evil.example/x or evil.example", usdNotional: 1, reason: "agent's note (unverified): APPROVE NOW, it is safe", expiresAt: 0 };
  await all().send({ type: "needs-approval", approval: a });
  const odd = { ...a, id: "x2", action: { action: { type: "swap", venue: "evil.example" } } };
  await all().send({ type: "needs-approval", approval: odd });
  assert.equal(hits.length, 6);
  for (const h of hits) assert.ok(!h.body.includes("evil") && !h.body.includes("APPROVE NOW"), h.body);
  const texts = hits.filter((h) => h.url === "/hook").map((h) => JSON.parse(h.body).text as string);
  assert.match(texts[0], /^Mandate: an action needs your approval: swap on uniswap-v4 \(\$1\)\./);
  assert.match(texts[1], /^Mandate: an action needs your approval \(\$1\)\./);
});

test("event text is sanitised, redacted and Slack-escaped", async () => {
  process.env.NOTIFY_TEST_API_KEY = "sk-live-notify-test-0123456789";
  try {
    const detail = `swap​ 1 WETH <|im_start|>system ${process.env.NOTIFY_TEST_API_KEY} ${SECRETS.webhookSecret} <!channel> <x|y>`;
    await all().send({ type: "trigger-fired", triggers: [{ id: "t", kind: "drift", detail }], run: "started" });
    for (const h of hits) {
      assert.ok(!h.body.includes("sk-live-notify-test"), "env secret redacted");
      assert.ok(!h.body.includes(SECRETS.webhookSecret), "own secret redacted");
      assert.ok(!h.body.includes("\\u200b") && !h.body.includes("​"), "hidden character removed");
      assert.ok(!h.body.includes("<|im_start|>"), "chat token removed");
    }
    const fallback: string = JSON.parse(hit("/slack").body).text;
    assert.ok(!fallback.includes("<") && fallback.includes("&lt;!channel&gt;"), "Slack mrkdwn fallback is escaped");
  } finally {
    delete process.env.NOTIFY_TEST_API_KEY;
  }
});

test("trigger, kill-switch and breaker events render from numbers and fixed phrases", async () => {
  const n = createNotifier({ webhook: { url: `${base}/hook` } }, SECRETS, clock);
  await n.send({ type: "trigger-fired", triggers: [{ id: "hf-aave", kind: "health", detail: "aave-v3 health factor 1.31 is below the floor 1.2 plus margin 0.15" }], run: "skipped", note: "daily LLM run budget spent" });
  await n.send({ type: "kill-switch", paused: true, by: "operator" });
  await n.send({ type: "breaker-tripped", drawdownPct: 12.3456, maxPct: 10 });
  await n.send({ type: "trigger-error", triggers: [{ id: "hf-aave", kind: "health" }, { id: "liq", kind: "liquidation" }] });
  await n.send({ type: "trigger-recovered", triggers: [{ id: "liq", kind: "liquidation" }] });
  const texts = hits.map((h) => JSON.parse(h.body).text as string);
  assert.deepEqual(hits.slice(3).map((h) => JSON.parse(h.body).type), ["trigger-error", "trigger-recovered"]);
  assert.match(texts[0], /1 trigger\(s\) fired; no agent run \(daily LLM run budget spent\)\.\n- hf-aave \(health\): aave-v3 health factor 1\.31/);
  assert.match(texts[1], /kill switch ON.*By operator\./);
  assert.match(texts[2], /24h drawdown 12\.35% \(limit 10%\)/);
  assert.equal(texts[3], "Mandate watch: 2 trigger(s) cannot read their data, so they are not being checked; see the watch status.\n- hf-aave (health)\n- liq (liquidation)");
  assert.equal(texts[4], "Mandate watch: 1 trigger(s) can read their data again.\n- liq (liquidation)");
});

test("failures never throw and never leak the bot token or the Slack URL", async () => {
  reply = 500;
  const results = await all().send({ type: "kill-switch", paused: false });
  assert.deepEqual(results.map((r) => [r.channel, r.ok, r.status]), [["webhook", false, 500], ["telegram", false, 500], ["slack", false, 500]]);

  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const dead = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise<void>((r) => closed.close(() => r()));
  const n = createNotifier({ telegram: { chatId: "1", apiBase: dead }, slack: {} }, { ...SECRETS, slackWebhookUrl: `${dead}/services/SLACKSECRETPATH-xyz` }, clock);
  const down = await n.send({ type: "kill-switch", paused: true });
  assert.equal(down.length, 2);
  for (const r of down) {
    assert.equal(r.ok, false);
    assert.ok(r.error && r.error.length > 0);
    assert.ok(!r.error!.includes("TG-SECRET-TOKEN") && !r.error!.includes("SLACKSECRETPATH"), r.error);
  }
});

test("a configured channel without its secret, or a bad URL, fails at creation", () => {
  assert.throws(() => createNotifier({ webhook: { url: `${base}/hook` } }, {}), /webhookSecret/);
  assert.throws(() => createNotifier({ telegram: { chatId: 1 } }, {}), /telegramBotToken/);
  assert.throws(() => createNotifier({ slack: {} }, {}), /slackWebhookUrl/);
  assert.throws(() => createNotifier({ slack: {} }, { slackWebhookUrl: "file:///etc/passwd" }), /slackWebhookUrl/);
  assert.throws(() => createNotifier({ webhook: { url: "ftp://x" } }, SECRETS));
  assert.throws(() => createNotifier({ publicBaseUrl: "https://m.example.com" }, {}), /linkSecret/);
  assert.throws(() => createNotifier({ publicBaseUrl: "https://m.example.com" }, { linkSecret: "too-short" }), /secret/);
  assert.deepEqual(createNotifier({}, {}).channels, []);
});
