// Aave v4 Main Spoke as a plugin: the existing adapter, built from the host's chain clients.
import { defineVenue, requireEvm } from "../../sdk/index.ts";
import { createAaveV4Adapter } from "../aave-v4.ts";

export default defineVenue({
  id: "aave-v4",
  kind: "lending",
  label: "Aave v4 Main Spoke",
  create: (ctx) => createAaveV4Adapter(requireEvm(ctx)),
});
