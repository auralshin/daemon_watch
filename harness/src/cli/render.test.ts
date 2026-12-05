import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerSecrets } from "../security/secrets.ts";
import { box, clip, colors, termSafe, width } from "./render.ts";

describe("render", () => {
  it("keeps every box line within the width, colours or not", () => {
    for (const c of [colors(false), colors(true)]) {
      const lines = box("approval needed", [c.bold("x".repeat(200)), "short"], c, "yellow", 40).split("\n");
      for (const l of lines) assert.ok(width(l) <= 40, `${width(l)} > 40`);
      assert.ok(lines[1].includes("…"));
    }
  });

  it("clips by visible characters and closes colour codes", () => {
    const c = colors(true);
    const s = clip(c.red("abcdefghij"), 5);
    assert.equal(width(s), 5);
    assert.ok(s.endsWith("\x1b[0m"));
    assert.equal(clip("abc", 5), "abc");
  });

  it("termSafe drops cursor, title and hyperlink sequences but keeps newlines", () => {
    assert.equal(termSafe("a\x1b[2J\x1b[1;1Hb\x1b]0;title\x07c\x1b]8;;http://x\x1b\\d\ne\x00"), "abcd\ne");
  });

  it("redacts registered secrets in anything printed, even split by an escape sequence", () => {
    registerSecrets(["venue-secret-0123456789"]);
    assert.equal(termSafe("error: key venue-secret-\x1b[31m0123456789 rejected"), "error: key [redacted] rejected");
  });
});
