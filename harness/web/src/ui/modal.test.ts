import assert from "node:assert/strict";
import test from "node:test";
import { syncModal } from "./modal.ts";

const dialog = () => {
  const d = { open: false, showModal: () => void (d.open = true), close: () => void (d.open = false), querySelector: () => null };
  return d as typeof d & HTMLDialogElement;
};

test("syncModal's cleanup closes the modal, so a screen hidden with it open never leaves the page inert", () => {
  const d = dialog();
  const cleanup = syncModal(d, true);
  assert.equal(d.open, true);
  cleanup();
  assert.equal(d.open, false);
  syncModal(d, true);
  assert.equal(d.open, true, "reopens when the screen shows again with the state still open");
  syncModal(d, false);
  assert.equal(d.open, false);
});
