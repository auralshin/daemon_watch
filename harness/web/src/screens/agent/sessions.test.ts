import assert from "node:assert/strict";
import test from "node:test";
import { sessionsAfter, sessionsPoll, sessionsTab, type SessionsState } from "./sessions.ts";

test("a 404 from GET /api/sessions is final: no tab and no further requests", () => {
  const s = sessionsAfter("unknown", { status: 404 });
  assert.equal(s, "missing");
  assert.equal(sessionsTab(s), false);
  assert.equal(sessionsPoll(s, false), false);
  assert.equal(sessionsPoll(s, true), false, "not even while the tab was open");
  assert.equal(sessionsAfter(s, "ok"), "missing");
  assert.equal(sessionsAfter("available", { status: 404 }), "missing", "a server restarted without a home directory");
});

test("the server is asked once at load, then only while the tab is open", () => {
  assert.equal(sessionsTab("unknown"), false, "no tab that may vanish a moment later");
  assert.equal(sessionsPoll("unknown", false), true);
  const s = sessionsAfter("unknown", "ok");
  assert.equal(s, "available");
  assert.equal(sessionsTab(s), true);
  assert.equal(sessionsPoll(s, false), false);
  assert.equal(sessionsPoll(s, true), true);
});

test("any other failure keeps the tab, so its error can be read there", () => {
  const states: SessionsState[] = [sessionsAfter("unknown", { status: 401 }), sessionsAfter("unknown", {})];
  assert.deepEqual(states, ["failing", "failing"]);
  assert.equal(sessionsTab("failing"), true);
  assert.equal(sessionsPoll("failing", false), false);
  assert.equal(sessionsPoll("failing", true), true);
  assert.equal(sessionsAfter("available", { status: 500 }), "available", "the list already shown stays");
  assert.equal(sessionsAfter("failing", "ok"), "available");
});
