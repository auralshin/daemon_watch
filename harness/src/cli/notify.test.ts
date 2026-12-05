import { it, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, paths, readAuth, readConfig, writeConfig, ConfigSchema } from "../host/home.ts";
import type { InitIo } from "./init.ts";
import { notifyAdd, notifyList, notifyTest } from "./notify.ts";

const got: string[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => (got.push(`${req.headers["x-mandate-signature"] ? "signed" : "unsigned"} ${body}`), res.end("ok")));
});
after(() => server.close());

it("adds a webhook with its secret in auth.json only, lists it, and sends a signed test notice", async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/hook`;
  const p = paths(join(mkdtempSync(join(tmpdir(), "mandate-notify-")), "home"));
  ensureHome(p);
  writeConfig(p, ConfigSchema.parse({}));
  const io = (answer: string): InitIo => ({ ask: async () => "", secret: async () => answer, log: () => {} });

  await assert.rejects(notifyAdd(p, "webhook", url, { io: io("") }), /no secret entered/);
  await assert.rejects(notifyAdd(p, "pager", undefined, { io: io("x") }), /usage: mandate notify add/);
  await notifyAdd(p, "webhook", url, { io: io("whsec-0123456789abcdef"), publicUrl: "https://mandate.example" });

  assert.deepEqual(readConfig(p).notify, { webhook: { url }, publicBaseUrl: "https://mandate.example" });
  const auth = readAuth(p);
  assert.equal(auth.notify.webhookSecret, "whsec-0123456789abcdef");
  assert.ok((auth.notify.linkSecret ?? "").length >= 32, "a link secret is generated for the server");
  assert.ok(!readFileSync(p.config, "utf8").includes("whsec"));
  assert.deepEqual(notifyList(p), [["links", "https://mandate.example", "link secret set"], ["webhook", url, "secret set"]]);

  const results = await notifyTest(p);
  assert.deepEqual(results.map((r) => [r.channel, r.ok]), [["webhook", true]]);
  assert.match(got[0], /^signed .*test notice/);
});
