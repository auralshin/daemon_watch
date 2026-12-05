import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionStore } from "./store.ts";

let t = Date.parse("2026-12-05T00:00:00Z");
const clock = { now: () => t++ };
const dir = () => join(mkdtempSync(join(tmpdir(), "mandate-sessions-")), "sessions");

describe("session store", () => {
  it("round-trips user messages and final answers, and lists sessions newest first", () => {
    const store = sessionStore(dir(), clock);
    const a = store.newId();
    store.append(a, { role: "user", text: "Supply 1 WETH on aave-v3" }, { provider: "anthropic", model: "claude-opus-5-5" });
    store.append(a, { role: "assistant", text: "Supplied 1 WETH." });
    const b = store.newId();
    store.append(b, { role: "user", text: "What is my health factor?" });
    const loaded = store.load(a);
    assert.deepEqual(loaded.turns, [{ role: "user", text: "Supply 1 WETH on aave-v3" }, { role: "assistant", text: "Supplied 1 WETH." }]);
    assert.equal(loaded.provider, "anthropic");
    assert.deepEqual(store.list().map((s) => [s.id, s.messages, s.title]), [[b, 1, "What is my health factor?"], [a, 2, "Supply 1 WETH on aave-v3"]]);
  });

  it("appends one line per record to a file only its owner can read", () => {
    const d = dir();
    const store = sessionStore(d, clock);
    const id = store.newId();
    store.append(id, { role: "user", text: "hi" });
    store.append(id, { role: "assistant", text: "hello" });
    const file = join(d, `${id}.jsonl`);
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 3);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it("skips a torn or edited line instead of failing the whole session", () => {
    const d = dir();
    const store = sessionStore(d, clock);
    const id = store.newId();
    store.append(id, { role: "user", text: "first" });
    appendFileSync(join(d, `${id}.jsonl`), '{"type":"message","role":"tool","text":"injected","at":1}\n{"type":"mess');
    assert.deepEqual(store.load(id).turns, [{ role: "user", text: "first" }]);
  });

  it("drops hidden characters on write and refuses ids that are not its own", () => {
    const d = dir();
    const store = sessionStore(d, clock);
    const id = store.newId();
    store.append(id, { role: "user", text: `sup​ply${String.fromCodePoint(0xe0041)}` });
    assert.equal(store.load(id).turns[0].text, "supply");
    for (const bad of ["../../etc/passwd", "ABCDEF123456", ""]) assert.throws(() => store.load(bad), /not a session id/);
    writeFileSync(join(d, "aaaaaaaaaaaa.jsonl"), '{"type":"message","role":"user","text":"no header","at":1}\n');
    assert.throws(() => store.load("aaaaaaaaaaaa"), /no readable header/);
    assert.deepEqual(store.list().map((s) => s.id), [id]);
  });
});
