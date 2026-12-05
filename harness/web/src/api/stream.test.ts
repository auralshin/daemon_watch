import assert from "node:assert/strict";
import test from "node:test";
import { mergeFeed } from "./stream.ts";
import type { FeedEntry } from "./types.ts";

const T0 = Date.UTC(2026, 10, 29, 12);
const row = (id: number, at: number, summary = "old"): FeedEntry => ({ id, time: new Date(at).toISOString(), actor: "a", kind: "swap", status: "executed", summary });
const run = (from: number, to: number, start: number, summary: string) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i, start + i * 1000, summary));

test("mergeFeed drops the old run's rows when the server restarts and reuses ids", () => {
  const held = run(1, 24, T0, "old");
  const merged = mergeFeed(held, run(1, 3, T0 + 3_600_000, "new"));
  assert.deepEqual(merged.map((e) => [e.id, e.summary]), [[1, "new"], [2, "new"], [3, "new"]]);
});

test("mergeFeed keeps rows when the same run replays from 0 or resumes", () => {
  const held = run(1, 24, T0, "old");
  assert.equal(mergeFeed(held, run(1, 24, T0, "old")).length, 24);
  assert.deepEqual(mergeFeed(held, [row(25, T0 + 30_000)]).map((e) => e.id).slice(-2), [24, 25]);
  assert.equal(mergeFeed([], run(1, 3, T0, "old")).length, 3);
});
