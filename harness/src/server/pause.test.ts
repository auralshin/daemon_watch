import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPauseFlag } from "./pause.ts";

describe("createPauseFlag", () => {
  it("adopts a pause set on-chain outside the harness, and fails closed when the read fails", async () => {
    let onchain: boolean | Error = false;
    const f = createPauseFlag(async () => {
      if (onchain instanceof Error) throw onchain;
      return onchain;
    });
    await f.sync();
    assert.equal(f.isPaused(), false);
    onchain = true;
    await f.sync();
    assert.equal(f.isPaused(), true);
    onchain = false;
    await f.sync();
    onchain = new Error("rpc down");
    await assert.rejects(f.sync());
    assert.equal(f.isPaused(), true);
  });

  it("never lets a sync clear the flag while a pause is still landing", async () => {
    let land!: () => void;
    const f = createPauseFlag(async () => false);
    const pausing = f.set(true, () => new Promise<void>((r) => (land = r)));
    assert.equal(f.isPaused(), true);
    await f.sync();
    assert.equal(f.isPaused(), true);
    land();
    await pausing;
    assert.equal(f.isPaused(), true);
  });

  it("ignores a read that started before a pause and answered after it", async () => {
    let answer!: (v: boolean) => void;
    const f = createPauseFlag(() => new Promise<boolean>((r) => (answer = r)));
    const stale = f.sync();
    await f.set(true, async () => undefined);
    answer(false);
    await stale;
    assert.equal(f.isPaused(), true);
  });
});
