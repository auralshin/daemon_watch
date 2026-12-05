import { test } from "node:test";
import assert from "node:assert/strict";
import { isRepeatActivation, isTypingTarget, matches } from "./keys.ts";
import { searchCommands, type Command } from "./commands.ts";

const key = (k: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "shiftKey" | "altKey", boolean>> = {}) =>
  ({ key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods }) as KeyboardEvent;

test("mod matches Cmd or Ctrl, and a plain key never fires with a modifier", () => {
  assert.ok(matches(key("k", { metaKey: true }), "mod+k"));
  assert.ok(matches(key("k", { ctrlKey: true }), "mod+k"));
  assert.ok(!matches(key("k"), "mod+k"));
  assert.ok(!matches(key("1", { metaKey: true }), "1"));
  assert.ok(matches(key("P", { shiftKey: true }), "shift+p"));
  assert.ok(!matches(key("p"), "shift+p"));
  assert.ok(matches(key("Escape"), "esc"));
  assert.ok(matches(key("?", { shiftKey: true }), "?"));
});

test("fields and editable content are typing targets", () => {
  assert.ok(isTypingTarget({ tagName: "INPUT", isContentEditable: false } as unknown as EventTarget));
  assert.ok(isTypingTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget));
  assert.ok(!isTypingTarget({ tagName: "BUTTON", isContentEditable: false } as unknown as EventTarget));
  assert.ok(!isTypingTarget(null));
});

test("a held Enter or Space repeating onto a button is not an activation; held keys in fields still type", () => {
  const button = { tagName: "BUTTON", isContentEditable: false } as unknown as EventTarget;
  const input = { tagName: "INPUT", isContentEditable: false } as unknown as EventTarget;
  assert.ok(isRepeatActivation({ repeat: true, key: "Enter", target: button }));
  assert.ok(isRepeatActivation({ repeat: true, key: " ", target: button }));
  assert.ok(!isRepeatActivation({ repeat: false, key: "Enter", target: button }));
  assert.ok(!isRepeatActivation({ repeat: true, key: "Escape", target: button }));
  assert.ok(!isRepeatActivation({ repeat: true, key: "Enter", target: input }));
});

test("palette search: free-text matches first, then words in any order", () => {
  const run = () => {};
  const cmds: Command[] = [
    { id: "a", title: "Go to Audit", group: "Navigate", run },
    { id: "k", title: "Pause agent (kill switch)", keywords: "stop halt", run },
    { id: "buy", title: "Buy", match: (q) => (/^buy \d/.test(q) ? `Ticket: ${q}` : null), run },
  ];
  assert.deepEqual(searchCommands(cmds, "buy 0.5 ETH").map((r) => r.title), ["Ticket: buy 0.5 ETH"]);
  assert.deepEqual(searchCommands(cmds, "halt").map((r) => r.cmd.id), ["k"]);
  assert.deepEqual(searchCommands(cmds, "audit go").map((r) => r.cmd.id), ["a"]);
  assert.deepEqual(searchCommands(cmds, "").map((r) => r.cmd.id), ["a", "k", "buy"]);
});
