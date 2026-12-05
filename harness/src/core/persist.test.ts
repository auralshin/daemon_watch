import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendJsonl, loadJsonl, readJsonlTail } from "./persist.ts";

type Rec = { n: number };
const isRec = (x: unknown): x is Rec => !!x && typeof x === "object" && Number.isFinite((x as Rec).n);
const all = (xs: Rec[]) => xs;
const fresh = () => join(mkdtempSync(join(tmpdir(), "core-persist-")), "state", "log.jsonl");

describe("jsonl log", () => {
  it("starts empty, creates its folder 0700 and its file 0600, and reads back what it appended", () => {
    const file = fresh();
    assert.deepEqual(loadJsonl(file, isRec, all), []);
    appendJsonl(file, { n: 1 });
    appendJsonl(file, { n: 2 });
    assert.deepEqual(loadJsonl(file, isRec, all), [{ n: 1 }, { n: 2 }]);
    assert.equal(statSync(join(file, "..")).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it("drops a torn final line and rewrites the file, so the next append starts on its own line", () => {
    const file = fresh();
    loadJsonl(file, isRec, all);
    writeFileSync(file, '{"n":1}\n{"n":');
    assert.deepEqual(loadJsonl(file, isRec, all), [{ n: 1 }]);
    appendJsonl(file, { n: 3 });
    assert.deepEqual(loadJsonl(file, isRec, all), [{ n: 1 }, { n: 3 }]);
  });

  it("refuses a bad line anywhere but the end", () => {
    const file = fresh();
    loadJsonl(file, isRec, all);
    for (const [bad, line] of [['{"n":1}\n{"n":\n{"n":2}\n', 2], ['{"n":"1"}\n', 1]] as const) {
      writeFileSync(file, bad);
      assert.throws(() => loadJsonl(file, isRec, all), new RegExp(`log\\.jsonl line ${line} is not a valid record`));
    }
  });

  it("reads only complete new lines, read-only, and starts over when another start replaced the file", () => {
    const file = fresh();
    assert.deepEqual(readJsonlTail(file, isRec, undefined).records, [], "a missing file reads as nothing new");
    loadJsonl(file, isRec, all);
    appendJsonl(file, { n: 1 });
    const one = readJsonlTail(file, isRec, undefined);
    assert.deepEqual([one.records, one.reset], [[{ n: 1 }], true]);
    writeFileSync(file, '{"n":1}\n{"n":2}\n{"n":');
    const two = readJsonlTail(file, isRec, one.tail);
    assert.deepEqual([two.records, two.reset], [[{ n: 2 }], false], "a line still being written waits");
    loadJsonl(file, isRec, all);
    const three = readJsonlTail(file, isRec, two.tail);
    assert.deepEqual([three.records, three.reset], [[{ n: 1 }, { n: 2 }], true]);
    appendJsonl(file, { n: Number.NaN });
    assert.throws(() => readJsonlTail(file, isRec, three.tail), /not a valid record/);
  });

  it("rewrites the file with only what prune keeps, and leaves it alone otherwise", () => {
    const file = fresh();
    loadJsonl(file, isRec, all);
    for (const n of [1, 2, 3]) appendJsonl(file, { n });
    assert.deepEqual(loadJsonl(file, isRec, (xs) => xs.filter((x) => x.n > 1)), [{ n: 2 }, { n: 3 }]);
    assert.equal(readFileSync(file, "utf8"), '{"n":2}\n{"n":3}\n');
  });
});
