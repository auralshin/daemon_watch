import "./resolve.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ensureHome, paths, readConfig } from "../host/home.ts";
import { loadSet } from "../host/host.ts";
import { TEMPLATES, labelFor, scaffoldVenue, setEnabled } from "./venues.ts";

const run = promisify(execFile);
const HOOK = fileURLToPath(new URL("./resolve.ts", import.meta.url));
const dir = () => mkdtempSync(join(tmpdir(), "mandate-venue-"));
// A nested node --test reports to its parent runner when this is set; the child here is a standalone run.
const { NODE_TEST_CONTEXT: _ctx, ...childEnv } = process.env;

describe("mandate venue new", () => {
  for (const kind of ["spot", "lending", "perp"]) {
    it(`scaffolds a ${kind} plugin whose conformance test passes`, async () => {
      const dest = join(dir(), `my-${kind}`);
      const files = scaffoldVenue({ id: `my-${kind}`, kind, dest });
      assert.ok(files.some((f) => f.endsWith("index.test.ts")));
      for (const f of files) assert.ok(!readFileSync(f, "utf8").includes("__VENUE_"), `${f} still has a placeholder`);
      assert.match(readFileSync(join(dest, "index.ts"), "utf8"), new RegExp(`id: "my-${kind}"`));
      // The scaffold imports mandate-harness/sdk; the hook resolves it to this checkout, as the CLI does at run time.
      const r = await run(process.execPath, ["--import", HOOK, "--test", join(dest, "index.test.ts")], { cwd: dest, env: childEnv }).catch((e) => e);
      assert.equal(r.code ?? 0, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /(ℹ|#) pass [1-9]/);
      assert.match(r.stdout, /(ℹ|#) fail 0/);
    });
  }

  it("loads from the extensions folder as a venue", async () => {
    const p = paths(join(dir(), "home"));
    ensureHome(p);
    scaffoldVenue({ id: "my-lend", kind: "lending", dest: join(p.extensions, "my-lend") });
    const { set, extensions } = await loadSet(p);
    assert.deepEqual(extensions, [join(p.extensions, "my-lend", "index.ts")]);
    const v = set.venues.find((x) => x.id === "my-lend");
    assert.deepEqual([v?.kind, v?.label], ["lending", "My Lend"]);
    assert.ok(set.limitsFor("my-lend"), "the mandate can hold a block for it");
  });

  it("refuses bad ids, unknown kinds and existing folders", () => {
    const base = dir();
    assert.throws(() => scaffoldVenue({ id: "My_Dex", kind: "spot", dest: join(base, "a") }), /venue id must match/);
    assert.throws(() => scaffoldVenue({ id: "my-dex", kind: "options", dest: join(base, "b") }), /--kind must be one of spot, lending, perp/);
    mkdirSync(join(base, "c"));
    assert.throws(() => scaffoldVenue({ id: "my-dex", kind: "spot", dest: join(base, "c") }), /already exists/);
    assert.ok(existsSync(TEMPLATES));
  });

  it("labels from the id", () => assert.equal(labelFor("compound-v3"), "Compound V3"));
});

describe("mandate venue enable / disable", () => {
  it("edits the enabled list in config.json", () => {
    const p = paths(join(dir(), "home"));
    ensureHome(p);
    assert.match(setEnabled(p, "aave-v3", true), /enabled/);
    assert.deepEqual(readConfig(p).enabled, ["hyperliquid", "aave-v3"]);
    assert.match(setEnabled(p, "aave-v3", true), /already enabled/);
    setEnabled(p, "hyperliquid", false);
    assert.deepEqual(readConfig(p).enabled, ["aave-v3"]);
    assert.throws(() => setEnabled(p, "__proto__", true), /not a venue id/);
  });
});
