import { maxAdditionalBorrowUsd } from "../../core/lending-math.ts";
import type { Strategy } from "../types.ts";
import { AAVE_MAX_BORROW_USD, AAVE_MIN_HF, barFor, CLIP_USD, defined, DUST_USD, lend, lendingBook, spotSize, spotToken, swap, venueFor } from "./common.ts";

export type LendingLoopParams = {
  venue: string;
  targetHf: number;
  deleverageHf: number;
  loops: number;
  liqThreshold: number;
  deployPct: number;
  stepUsd: number;
  maxBorrowUsd: number;
  swapHaircutPct: number;
};
const round2 = (x: number) => Math.round(x * 100) / 100;
// Targets sit above the mandate's HF floor so the risk gate is never the first line of defence.
const defaults: LendingLoopParams = {
  venue: "aave-v3",
  targetHf: round2(AAVE_MIN_HF + 0.3),
  deleverageHf: round2(AAVE_MIN_HF + 0.15),
  loops: 3,
  liqThreshold: 0.83,
  deployPct: 80,
  stepUsd: CLIP_USD,
  maxBorrowUsd: AAVE_MAX_BORROW_USD,
  swapHaircutPct: 1,
};
const MIN_STEP_USD = 50;

export const lendingLoop: Strategy<LendingLoopParams> = {
  id: "lending-loop",
  name: "Lending carry loop",
  description: "Supplies WETH on Aave, borrows USDC towards targetHf, swaps it to WETH on Uniswap v4 and supplies again, up to `loops` loops, one clip per bar. Keeps (100 - deployPct)% in cash and repays from it when HF falls below deleverageHf.",
  kind: "lending",
  defaults,
  warmup: 1,
  onEvent(ev, mkt, pf, params) {
    const m = barFor(ev);
    if (!m) return [];
    const p = { ...defaults, ...params };
    // Left at its default, the venue param follows the run's lending venue; set, it picks one itself.
    const venue = p.venue === defaults.venue ? venueFor(pf, "lending") : p.venue;
    const spotVenue = venueFor(pf, "spot");
    const mid = mkt.mid(m);
    if (!(mid > 0)) return [];
    const token = spotToken(m);
    const { collateralUsd: C, debtUsd: D } = lendingBook(pf, venue);
    const hf = pf.healthFactor(venue);
    const cash = pf.cashUsd();
    const keep = 1 - p.swapHaircutPct / 100;

    if (D >= DUST_USD && hf < p.deleverageHf) {
      // At fixed collateral HF scales with 1/debt, so debt × hf / target restores the target.
      const need = Math.min(D * (1 - hf / p.targetHf), p.stepUsd);
      const why = `HF ${hf.toFixed(2)} below ${p.deleverageHf}: deleverage`;
      if (cash >= DUST_USD) return defined([lend(venue, "repay", "USDC", Math.min(need, cash), why)]);
      return defined([lend(venue, "withdraw", token, need / mid, why), swap(token, "USDC", need / mid, why, spotVenue), lend(venue, "repay", "USDC", need * keep, why)]);
    }

    // Swap output left over by the haircut goes to work alongside this bar's step.
    const idle = spotSize(pf, token, mid);
    const sweep = idle > 0 ? lend(venue, "supply", token, Math.min(idle, p.stepUsd / mid), `supply idle ${token}`) : undefined;

    const gap = (p.deployPct / 100) * pf.equityUsd() - C - idle * mid;
    if (D < DUST_USD && gap >= MIN_STEP_USD) {
      const usd = Math.min(gap, p.stepUsd, cash);
      const why = `deploy capital into ${token} collateral`;
      return defined([
        sweep,
        swap("USDC", token, usd, why, spotVenue),
        lend(venue, "supply", token, (usd / mid) * keep, why),
        // v4 supply never enables collateral by itself.
        venue === "aave-v4" && C < DUST_USD ? { venue, type: "collateral", asset: token, amount: "0", enabled: true, rationale: why } : undefined,
      ]);
    }

    if (!(hf >= p.targetHf)) return defined([sweep]);
    const l = p.liqThreshold / p.targetHf;
    // n loops at loan-to-value l on own capital S0 = C - D give debt S0·l(1 - l^n)/(1 - l).
    const loopCap = ((C - D) * l * (1 - l ** p.loops)) / (1 - l);
    const room = Math.min(loopCap - D, maxAdditionalBorrowUsd([{ usd: C, factorBps: p.liqThreshold * 10_000 }], D, p.targetHf), p.maxBorrowUsd - D, p.stepUsd);
    if (!(room >= MIN_STEP_USD)) return defined([sweep]);
    const why = `loop towards HF ${p.targetHf}`;
    return defined([sweep, lend(venue, "borrow", "USDC", room, why), swap("USDC", token, room, why, spotVenue), lend(venue, "supply", token, (room / mid) * keep, why)]);
  },
};
