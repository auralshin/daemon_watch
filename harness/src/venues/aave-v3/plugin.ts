// Aave v3 Core as a plugin: the existing adapter, built from the host's chain clients.
import { defineVenue, requireEvm } from "../../sdk/index.ts";
import { createAaveV3Adapter } from "../aave-v3.ts";

export default defineVenue({
  id: "aave-v3",
  kind: "lending",
  label: "Aave v3 Core",
  create: (ctx) => createAaveV3Adapter(requireEvm(ctx)),
});
