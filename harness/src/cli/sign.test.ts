import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { loadSignedMandate, mandateSigPath } from "../core/mandate.ts";
import { redactSecrets } from "../security/secrets.ts";
import { ConfigSchema, ensureHome, paths } from "../host/home.ts";
import { mandateTemplate } from "./init.ts";
import { signHomeMandate } from "./sign.ts";

const KEY = `0x${"7a".repeat(32)}` as const;
const ACCOUNT = "0x1111111111111111111111111111111111111111";
const REGISTRY = "0x3333333333333333333333333333333333333333";

it("signs mandate.json with the owner key for the deployment's chain, account and registry, and the sidecar verifies", async () => {
  const p = paths(join(mkdtempSync(join(tmpdir(), "mandate-sign-")), "home"));
  ensureHome(p);
  writeFileSync(p.mandate, JSON.stringify(mandateTemplate(Date.now())));
  const dep = join(p.home, "deploy.json");
  writeFileSync(dep, JSON.stringify({ chainId: 31337, account: ACCOUNT, registry: REGISTRY }));
  const config = ConfigSchema.parse({ evm: { rpcUrl: "http://127.0.0.1:9", deployment: dep } });

  await assert.rejects(signHomeMandate(p, ConfigSchema.parse({}), { key: KEY }), /needs the chain, the agent account and the registry/);
  await assert.rejects(signHomeMandate(p, ConfigSchema.parse({}), { key: KEY, chainId: "31337", account: ACCOUNT }), /--registry 0x…/);
  await assert.rejects(signHomeMandate(p, config, { key: undefined }), /no owner key/);

  const r = await signHomeMandate(p, config, { key: KEY });
  const owner = privateKeyToAccount(KEY).address;
  assert.deepEqual([r.signer, r.chainId, r.account, r.registry, r.path], [owner, 31337, ACCOUNT, REGISTRY, mandateSigPath(p.mandate)]);
  const { signature } = await loadSignedMandate(p.mandate, undefined, { requireSigned: true, owner, chainId: 31337, account: ACCOUNT, registry: REGISTRY });
  assert.equal(signature.ok, true);
  assert.ok(!readFileSync(r.path, "utf8").includes(KEY.slice(2, 20)));
  assert.equal(redactSecrets(`k ${KEY}`), "k [redacted]");

  const other = await signHomeMandate(p, config, { key: KEY, chainId: "8453", account: "0x2222222222222222222222222222222222222222", registry: ACCOUNT });
  assert.deepEqual([other.chainId, other.account, other.registry], [8453, "0x2222222222222222222222222222222222222222", ACCOUNT]);
});
