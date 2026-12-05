import type { Strategy } from "../types.ts";
import { fundingCarry } from "./funding-carry.ts";
import { lendingLoop } from "./lending-loop.ts";
import { lpRange } from "./lp-range.ts";
import { marketMaker } from "./market-maker.ts";
import { meanReversion } from "./mean-reversion.ts";
import { momentum } from "./momentum.ts";

export const strategies: Strategy[] = [meanReversion, momentum, fundingCarry, marketMaker, lpRange, lendingLoop];
