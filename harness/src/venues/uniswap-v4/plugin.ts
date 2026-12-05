// Uniswap v4 (guarded pool) as a plugin: the existing adapter, built from the host's chain clients.
import { defineVenue, requireEvm } from "../../sdk/index.ts";
import { createUniswapV4Adapter } from "../uniswap-v4.ts";

export default defineVenue({
  id: "uniswap-v4",
  kind: "spot",
  label: "Uniswap v4 (guarded pool)",
  create: (ctx) => createUniswapV4Adapter(requireEvm(ctx)),
});
