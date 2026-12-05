// Hyperliquid as a plugin. Paper by default (live mainnet book, simulated account); live needs the agentKey secret.
import { z } from "zod";
import { defineVenue } from "../../sdk/index.ts";
import { createHyperliquidAdapter, type HyperliquidDeps } from "./index.ts";

const Settings = z.object({
  mode: z.enum(["paper", "live"]).default("paper"),
  network: z.enum(["mainnet", "testnet"]).optional(),
  master: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
});

/** Test seams (info client, fetch, paper equity) pass through to the adapter; the default export has none. */
export function hyperliquidPlugin(seams: Pick<HyperliquidDeps, "info" | "fetch" | "paperEquityUsd" | "noncePath" | "paperStatePath" | "sleep"> = {}) {
  return defineVenue({
    id: "hyperliquid",
    kind: "perp",
    label: "Hyperliquid",
    settings: Settings,
    create: ({ settings, secrets, clock }) => {
      const agentKey = secrets.get("agentKey");
      if (agentKey !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(agentKey)) throw new Error("hyperliquid agentKey must be a 0x-prefixed 32-byte hex key");
      return createHyperliquidAdapter({
        ...seams,
        mode: settings.mode,
        network: settings.network ?? (settings.mode === "paper" ? "mainnet" : "testnet"),
        agentKey: agentKey as `0x${string}` | undefined,
        master: settings.master as `0x${string}` | undefined,
        clock,
      });
    },
  });
}

export default hyperliquidPlugin();
