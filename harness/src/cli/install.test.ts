import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { npmSpec } from "./install.ts";

describe("npmSpec", () => {
  it("passes package names through and refuses one npm would read as a flag", () => {
    assert.equal(npmSpec("npm:mandate-venue-x"), "mandate-venue-x");
    assert.equal(npmSpec("npm:@acme/venue@1.2.0"), "@acme/venue@1.2.0");
    for (const bad of ["npm:-g", "npm:--registry=http://evil.example"]) assert.throws(() => npmSpec(bad), /is not an npm package name/, bad);
  });
});
