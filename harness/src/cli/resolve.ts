// Extension files live outside any node_modules, so "mandate-harness/*" always resolves to this running copy, and zod
// and viem do when their own lookup fails. Import this module first (or pass it to node --import) before loading extensions.
import { registerHooks } from "node:module";

const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const own = (p: string) => new URL(`../${p}${ext}`, import.meta.url).href;

export const PACKAGE_ENTRIES: Readonly<Record<string, string>> = {
  "mandate-harness": own("cli/lib"),
  "mandate-harness/sdk": own("sdk/index"),
  "mandate-harness/sdk/loader": own("sdk/loader"),
  "mandate-harness/sdk/testing": own("sdk/testing/conformance"),
  "mandate-harness/sdk/testing/fakes": own("sdk/testing/fakes"),
};
const SHARED = /^(zod|viem)(\/|$)/;

registerHooks({
  resolve(specifier, context, next) {
    // First, so an ancestor node_modules/mandate-harness (e.g. under a shared /tmp) can never stand in for this copy.
    if (Object.hasOwn(PACKAGE_ENTRIES, specifier)) return { url: PACKAGE_ENTRIES[specifier], shortCircuit: true };
    try {
      return next(specifier, context);
    } catch (e) {
      if (SHARED.test(specifier)) return next(specifier, { ...context, parentURL: import.meta.url });
      throw e;
    }
  },
});
