import "./resolve.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor } from "./doctor.ts";
import { ConfigSchema, ensureHome, paths, writeConfig } from "../host/home.ts";
import { mandateTemplate } from "./init.ts";
import { scaffoldVenue } from "./venues.ts";

describe("doctor", () => {
  it("flags a venue named like an Object.prototype key as having no mandate block", async () => {
    const p = paths(join(mkdtempSync(join(tmpdir(), "mandate-doctor-")), "home"));
    ensureHome(p);
    scaffoldVenue({ id: "constructor", kind: "lending", dest: join(p.extensions, "constructor") });
    writeConfig(p, ConfigSchema.parse({ enabled: ["constructor"] }));
    writeFileSync(p.mandate, JSON.stringify(mandateTemplate(Date.now())));
    const checks = await doctor(p, { env: {}, fetch: (async () => new Response("{}")) as typeof fetch });
    assert.ok(checks.some((c) => c.status === "warn" && c.detail === "constructor cannot act: no block in the mandate"), JSON.stringify(checks));
  });

  it("names a readable auth.json once", async () => {
    const p = paths(join(mkdtempSync(join(tmpdir(), "mandate-doctor-")), "home"));
    ensureHome(p);
    writeConfig(p, ConfigSchema.parse({ enabled: [] }));
    writeFileSync(p.mandate, JSON.stringify(mandateTemplate(Date.now())));
    writeFileSync(p.auth, "{}\n", { mode: 0o644 });
    const checks = await doctor(p, { env: {}, fetch: (async () => new Response("{}")) as typeof fetch });
    assert.equal(checks.filter((c) => c.detail.includes("auth.json") || c.name === "auth.json").length, 1, JSON.stringify(checks));
  });
});
