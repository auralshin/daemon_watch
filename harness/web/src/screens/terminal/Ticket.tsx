import { useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { api } from "../../api/client.ts";
import { refreshAppState, useApprovals } from "../../api/hooks.ts";
import type { Action, AppState, PipelineResult, Portfolio, VenueId, VenueInfo } from "../../api/types.ts";
import { explorerLink, fmtAge, fmtBps, fmtHash, fmtHf, fmtLev, fmtNum, fmtSince, fmtUsd } from "../../lib/format.ts";
import { roundPerpPx, roundSize } from "../../lib/hl-core.ts";
import { useAssetCtx, useMid, type PerpMeta } from "../../lib/hl.ts";
import { useHotkeys } from "../../lib/keys.ts";
import { blockOf, venueName, venuesOf, type KindLimits } from "../../lib/venues.ts";
import { Button, Field, GateDots, GateRail, Icon, Input, Meter, Panel, Pill, Select, Switch, Tabs, UntrustedText, checksVerdict, gateLabel, toast, withAdmin } from "../../ui/index.ts";
import type { OrderRow } from "./feed.ts";
import {
  LEND_ASSETS,
  SCENARIOS,
  SPOT_TOKENS,
  TABS_ORDER,
  TAB_KIND,
  TAB_NAME,
  actionKey,
  actionLabel,
  applyNearest,
  estimateUsd,
  heldApprovalId,
  missingField,
  nudgePrice,
  refSymbol,
  tabTitle,
  type Draft,
  type LendType,
  type PerpOrderType,
  type SpotType,
} from "./ticket.ts";
import type { Preview } from "./usePreview.ts";
import { useNow } from "./useNow.ts";

const SPOT_TYPES: readonly { id: SpotType; label: string }[] = [
  { id: "swap", label: "Swap" },
  { id: "lp-add", label: "Add liquidity" },
  { id: "lp-remove", label: "Remove liquidity" },
];
const LEND_TYPES: readonly { id: LendType; label: string }[] = [
  { id: "supply", label: "Supply" },
  { id: "withdraw", label: "Withdraw" },
  { id: "borrow", label: "Borrow" },
  { id: "repay", label: "Repay" },
  { id: "collateral", label: "Collateral" },
];
const ORDER_TYPES: readonly { id: PerpOrderType; label: string }[] = [
  { id: "ioc", label: "Market" },
  { id: "limit", label: "Limit" },
  { id: "alo", label: "Post-only" },
];

type Exec = { key: string; action: Action; result: PipelineResult };
type Name = (venue: VenueId) => string;

/** Picks among several installed venues of one kind; nothing to pick with one. */
function VenuePick({ venues, value, onChange }: { venues: readonly VenueInfo[]; value: VenueId; onChange: (id: VenueId) => void }) {
  if (venues.length < 2) return null;
  return <Tabs tabs={venues.map((v) => ({ id: v.id, label: <span title={v.label}>{venueName(venues, v.id)}</span> }))} value={value} onChange={onChange} variant="segmented" size="sm" aria-label="Venue" />;
}
const offered = <T extends string>(list: readonly { id: T; label: string }[], v: VenueInfo | undefined) => list.filter((t) => !v || (v.types as readonly string[]).includes(t.id));

export function Ticket({
  draft,
  setDraft,
  action,
  preview,
  state,
  portfolio,
  meta,
  orders,
}: {
  draft: Draft;
  setDraft: Dispatch<SetStateAction<Draft>>;
  action: Action | null;
  preview: Preview;
  state: AppState | null;
  portfolio: Portfolio | null;
  meta: PerpMeta | undefined;
  orders: readonly OrderRow[];
}) {
  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));
  const key = actionKey(action);
  const ctx = useAssetCtx(draft.market);
  const mid = useMid(draft.market);
  const eth = useMid("ETH");
  const btc = useMid("BTC");
  const szDec = meta?.szDecimals ?? 4;
  const oracle = ctx ? Number(ctx.oraclePx) : null;
  const m = state?.mandate;
  const name: Name = (id) => venueName(state?.venues, id);
  const tabs = TABS_ORDER.flatMap((t) => {
    const vs = venuesOf(state?.venues, TAB_KIND[t]);
    return !state || vs.length ? [{ id: t, label: <span title={tabTitle(t, vs.map((v) => venueName(state?.venues, v.id)))}>{TAB_NAME[t]}</span> }] : [];
  });
  const perp = blockOf(m, draft.perpVenue, "perp");
  const [exec, setExec] = useState<Exec | null>(null);
  const [busy, setBusy] = useState(false);

  const passed = !!preview.result && preview.resultKey === key && preview.result.status === "previewed" && !preview.loading;
  const adminOk = state?.adminEnabled !== false;
  const ready = !!action && passed && adminOk;
  const canExecute = ready && !busy;
  const lev = portfolio?.venues.find((v) => v.venue === draft.perpVenue)?.positions.find((p) => p.kind === "perp" && p.asset === draft.market)?.detail.leverage;
  const heldId = heldApprovalId(exec, key);

  const execute = async (a: Action, approvalId?: string) => {
    const k = actionKey(a);
    setBusy(true);
    try {
      const r = await withAdmin(() => api.ticketExecute(a, approvalId), "Executing from the ticket needs the admin token.");
      if (r === null) return;
      setExec({ key: k, action: a, result: r });
      preview.invalidate();
      announce(r, a, name);
      void refreshAppState();
    } catch (e) {
      toast({ title: "Could not place the order", body: e instanceof Error ? e.message : String(e), tone: "down" });
    } finally {
      setBusy(false);
    }
  };

  useHotkeys({
    b: () => draft.tab === "perp" && set({ perpMode: "order", side: "buy" }),
    s: () => draft.tab === "perp" && set({ perpMode: "order", side: "sell" }),
    esc: () => setDraft((d) => clearTab({ ...d, tab: draft.tab })),
  });
  useHotkeys({ "mod+enter": () => canExecute && action && void execute(action, heldId) }, { inInputs: true });

  const refPx = (sym: string) => {
    const r = refSymbol(sym);
    return r === "USDC" ? 1 : r === "ETH" ? eth : r === "BTC" ? btc : null;
  };
  const usd = preview.resultKey === key && preview.result?.usdNotional !== undefined ? preview.result.usdNotional : estimateUsd(draft, refPx, mid);
  const exact = preview.resultKey === key && preview.result?.usdNotional !== undefined;
  const scenario = (id: string) => {
    const s = SCENARIOS.find((x) => x.id === id);
    const p = s?.build({ oracle, szDecimals: szDec });
    if (p) setDraft((d) => ({ ...d, ...p }));
    else if (s) toast({ title: "Waiting for the oracle price", body: "Hyperliquid market data has not arrived yet.", tone: "warn" });
  };

  return (
    <Panel
      pad={false}
      className="tm-ticket"
      title={<Tabs tabs={tabs} value={draft.tab} onChange={(tab) => set({ tab })} aria-label="Venue kind" />}
      actions={
        <Select aria-label="Examples" value="" onChange={(e) => scenario(e.target.value)} className="tm-scen" title="Fill the ticket with an example order. Nothing is sent.">
          <option value="" disabled>
            Examples
          </option>
          {SCENARIOS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}: {s.expect}
            </option>
          ))}
        </Select>
      }
    >
      <form
        className="tm-form"
        onSubmit={(e) => {
          e.preventDefault();
          preview.now();
        }}
      >
        {draft.tab === "perp" && <PerpFields draft={draft} set={set} mid={mid} szDec={szDec} meta={meta} cap={perp?.limits.max_leverage ?? null} maxNotional={perp?.limits.max_notional_usd ?? null} orders={orders} venues={venuesOf(state?.venues, "perp")} lev={typeof lev === "number" ? lev : null} />}
        {draft.tab === "spot" && <SpotFields draft={draft} set={set} state={state} />}
        {draft.tab === "lend" && <LendFields draft={draft} set={set} portfolio={portfolio} lim={blockOf(m, draft.lendVenue, "lending")?.limits} venues={venuesOf(state?.venues, "lending")} />}

        <textarea className="tm-rationale" rows={2} maxLength={500} placeholder="Why this order? (optional, kept in the audit log)" value={draft.rationale} onChange={(e) => set({ rationale: e.target.value })} />

        <Limits draft={draft} state={state} usd={usd} exact={exact} />

        <div className="tm-exec">
          <Button
            type="button"
            size="lg"
            block
            variant={!ready ? "default" : draft.tab === "perp" && draft.perpMode === "order" ? (draft.side === "buy" ? "up" : "down") : "primary"}
            disabled={!canExecute}
            loading={busy}
            kbd={ready ? "⌘↵" : undefined}
            title={action ? actionLabel(action, name) : undefined}
            onClick={() => action && void execute(action, heldId)}
          >
            {action ? `${state?.dryRun ? "Dry run · " : ""}${actionLabel(action, name)}` : (missingField(draft) ?? "Enter an order")}
          </Button>
          <ExecHint action={action} passed={passed} adminOk={adminOk} preview={preview} currentKey={key} dryRun={!!state?.dryRun} />
        </div>
        {exec && <Receipt exec={exec} name={name} currentKey={key} explorer={state?.explorerUrl} onExecute={(id) => void execute(exec.action, id)} busy={busy} onClose={() => setExec(null)} />}
        <GatesCard draft={draft} setDraft={setDraft} preview={preview} hasAction={!!action} currentKey={key} />
      </form>
    </Panel>
  );
}

function clearTab(d: Draft): Draft {
  if (d.tab === "spot") return { ...d, amountIn: "", lowerPx: "", upperPx: "", amountUsd: "", rationale: "" };
  if (d.tab === "lend") return { ...d, amount: "", rationale: "" };
  return { ...d, size: "", price: "", cloid: "", reduceOnly: false, rationale: "" };
}

function announce(r: PipelineResult, a: Action, name: Name) {
  const label = actionLabel(a, name);
  const failed = r.gates.find((g) => !g.pass);
  if (r.status === "executed") toast({ title: `Executed: ${label}`, body: r.gates.find((g) => g.n === 8)?.detail, tone: "up" });
  else if (r.status === "dry-run") toast({ title: "Dry run passed", body: `${label}. Nothing was sent.`, tone: "info" });
  else if (r.status === "needs-approval") toast({ title: "Needs approval", body: `${label} is above the auto-approve limit. Approve it below or on the Mandate screen.`, tone: "warn", ttlMs: 8000 });
  else toast({ title: failed ? `Blocked at ${gateLabel(failed.n)}` : "Blocked", body: failed?.detail ?? r.reason, tone: "down", ttlMs: 8000 });
}

/** `lev` is the venue's leverage on the open position, when there is one; the draft's own value is not the account's. */
function PerpFields({ draft, set, mid, szDec, meta, cap, maxNotional, orders, venues, lev }: { draft: Draft; set: (p: Partial<Draft>) => void; mid: number | null; szDec: number; meta: PerpMeta | undefined; cap: number | null; maxNotional: number | null; orders: readonly OrderRow[]; venues: readonly VenueInfo[]; lev: number | null }) {
  const midPx = mid ? roundPerpPx(mid, szDec) : null;
  const refPx = draft.orderType === "ioc" ? mid : Number(draft.price) || mid;
  const venue = venues.find((v) => v.id === draft.perpVenue);
  const takes = (t: string) => !venue || (venue.types as readonly string[]).includes(t);
  return (
    <div className="col tm-fields">
      <VenuePick venues={venues} value={draft.perpVenue} onChange={(perpVenue) => set({ perpVenue })} />
      {draft.perpMode !== "order" && (
        <div className="row">
          <span className="tm-strong">{draft.perpMode === "leverage" ? "Set leverage" : "Cancel an order"}</span>
          <span className="grow" />
          {takes("order") && (
            <Button size="sm" variant="ghost" onClick={() => set({ perpMode: "order" })}>
              Back to order
            </Button>
          )}
        </div>
      )}
      {draft.perpMode === "order" && (
        <>
          <div className="tm-side" role="radiogroup" aria-label="Side">
            <button type="button" role="radio" aria-checked={draft.side === "buy"} className="tm-side-btn tm-side-buy" onClick={() => set({ side: "buy" })}>
              Buy / Long
            </button>
            <button type="button" role="radio" aria-checked={draft.side === "sell"} className="tm-side-btn tm-side-sell" onClick={() => set({ side: "sell" })}>
              Sell / Short
            </button>
          </div>
          <Tabs
            tabs={ORDER_TYPES}
            value={draft.orderType}
            onChange={(orderType) => set({ orderType, ...(orderType !== "ioc" && !draft.price && midPx ? { price: midPx } : {}) })}
            size="sm"
            aria-label="Order type"
          />
          {draft.orderType !== "ioc" ? (
            <Field label="Limit price">
              <Input
                mono
                inputMode="decimal"
                autoComplete="off"
                value={draft.price}
                placeholder="Limit price"
                suffix={
                  <button type="button" className="tm-affix-btn" disabled={!midPx} onClick={() => midPx && set({ price: midPx })}>
                    Mid
                  </button>
                }
                onChange={(e) => set({ price: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                  e.preventDefault();
                  const next = nudgePrice(draft.price || midPx || "", e.key === "ArrowUp" ? 1 : -1, szDec);
                  if (next) set({ price: next });
                }}
              />
            </Field>
          ) : (
            <div className="t-12 dim" title="A market order is sent as an immediate-or-cancel limit at the mid price plus or minus the mandate's slippage cap.">
              Fills now, within the mandate's slippage cap
            </div>
          )}
          <div className="row tm-sizerow">
            <Field label="Size" className="grow">
              <Input mono inputMode="decimal" autoComplete="off" value={draft.size} placeholder="0.00" suffix={draft.market} onChange={(e) => set({ size: e.target.value })} />
            </Field>
            {takes("leverage") && (
              <Field label="Leverage">
                <Button onClick={() => set({ perpMode: "leverage", leverage: lev ?? draft.leverage })} title={`Change ${draft.market} leverage (isolated). It is sent on its own and goes through every check.`}>
                  {lev !== null ? fmtLev(lev, 0) : "Set"}
                </Button>
              </Field>
            )}
          </div>
          {maxNotional && refPx ? (
            <div className="tm-pcts" role="group" aria-label="Size as a share of the mandate notional cap">
              {[0.25, 0.5, 0.75, 1].map((f) => (
                <button key={f} type="button" className="tm-chip" onClick={() => set({ size: roundSize((maxNotional * f) / refPx, szDec) })} title={`${f * 100}% of the $${fmtNum(maxNotional, 0)} cap`}>
                  {f * 100}%
                </button>
              ))}
              <span className="dim t-12">of the cap</span>
            </div>
          ) : null}
          <Switch checked={draft.reduceOnly} onChange={(reduceOnly) => set({ reduceOnly })} label={<span title="Keeps a path open when risk inputs are missing">Reduce only</span>} tone="guard" />
        </>
      )}
      {draft.perpMode === "leverage" && <LeverageField value={draft.leverage} max={meta?.maxLeverage ?? 50} cap={cap} onChange={(leverage) => set({ leverage })} market={draft.market} />}
      {draft.perpMode === "cancel" && (
        <>
          <Field label="Open order" hint="Resting on the venue now">
            <Select value={draft.cloid} onChange={(e) => set({ cloid: e.target.value })}>
              <option value="">Choose an order…</option>
              {orders
                .filter((o) => o.market === draft.market && o.venue === draft.perpVenue)
                .map((o) => (
                  <option key={o.cloid} value={o.cloid}>
                    {o.side} {fmtNum(o.size, szDec)} @ {o.px ?? "—"} · {fmtHash(o.cloid)}
                  </option>
                ))}
            </Select>
          </Field>
          <Field label="Order id">
            <Input mono autoComplete="off" spellCheck={false} value={draft.cloid} placeholder="0x + 32 hex" onChange={(e) => set({ cloid: e.target.value })} />
          </Field>
        </>
      )}
    </div>
  );
}

function LeverageField({ value, max, cap, onChange, market }: { value: number; max: number; cap: number | null; onChange: (v: number) => void; market: string }) {
  const pct = (v: number) => (max > 1 ? ((v - 1) / (max - 1)) * 100 : 0);
  const over = cap !== null && value > cap;
  return (
    <div className="tm-lev">
      <div className="row">
        <span className="label">{market} leverage (isolated)</span>
        <span className="grow" />
        <span className={`num tm-levval${over ? " down" : ""}`}>{fmtLev(value, 0)}</span>
      </div>
      <div className="tm-levtrack">
        <input type="range" min={1} max={max} step={1} value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label="Leverage" />
        {cap !== null && (
          <span className="tm-levcap" style={{ left: `${pct(Math.min(cap, max))}%` }} title="Mandate cap">
            <span className="num">Cap {fmtLev(cap, 0)}</span>
          </span>
        )}
      </div>
      <div className="row t-12 dim">
        <span className="num">1×</span>
        <span className="grow" />
        <span>{over ? <span className="down">Above the mandate cap: the Risk check will block it</span> : cap !== null ? `The mandate allows up to ${fmtLev(cap, 0)}` : ""}</span>
        <span className="grow" />
        <span className="num">{fmtLev(max, 0)}</span>
      </div>
    </div>
  );
}

function SpotFields({ draft, set, state }: { draft: Draft; set: (p: Partial<Draft>) => void; state: AppState | null }) {
  const lim = blockOf(state?.mandate, draft.spotVenue, "spot")?.limits;
  const account = state?.contracts.account;
  const tokens = [...new Set([...(lim?.pairs.flat() ?? []), ...SPOT_TOKENS, draft.tokenIn, draft.tokenOut])];
  const venues = venuesOf(state?.venues, "spot");
  const types = offered(SPOT_TYPES, venues.find((v) => v.id === draft.spotVenue));
  return (
    <div className="col tm-fields">
      <VenuePick venues={venues} value={draft.spotVenue} onChange={(spotVenue) => set({ spotVenue })} />
      {types.length > 1 && <Tabs tabs={types} value={draft.spotType} onChange={(spotType) => set({ spotType, ...(spotType !== "swap" && !draft.lpPair && lim?.pairs[0] ? { lpPair: lim.pairs[0].join("/") } : {}) })} size="sm" aria-label="Spot action" />}
      {draft.spotType === "swap" ? <SwapFields draft={draft} set={set} tokens={tokens} /> : <LpFields draft={draft} set={set} pairs={lim?.pairs ?? []} />}
      <div className="tm-pinned t-12">
        {draft.spotType === "swap" ? "Proceeds always go" : "The position always belongs"} to the agent account <span className="mono">{fmtHash(account)}</span>
      </div>
      {lim && (
        <div className="t-12 dim">
          Allowed pairs: {lim.pairs.map((p) => p.join("/")).join(", ")} · max slippage {fmtBps(lim.max_slippage_bps)} · max gap to oracle {fmtBps(lim.max_price_deviation_vs_oracle_bps)}
        </div>
      )}
    </div>
  );
}

/** Pair, price range and USD size; the pair list is the mandate's, plus the current value so a typo still reaches gate 3. */
function LpFields({ draft, set, pairs }: { draft: Draft; set: (p: Partial<Draft>) => void; pairs: readonly (readonly string[])[] }) {
  const options = [...new Set([...pairs.map((p) => p.join("/")), ...(draft.lpPair ? [draft.lpPair] : [])])];
  return (
    <div className="col tm-lp">
      <Field label="Pair">
        <Select value={draft.lpPair} onChange={(e) => set({ lpPair: e.target.value })}>
          {!draft.lpPair && <option value="">{options.length ? "Pick a pair" : "No pairs in the mandate"}</option>}
          {options.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </Select>
      </Field>
      <div className="row">
        <Field label="Lower price" className="grow">
          <Input mono inputMode="decimal" autoComplete="off" value={draft.lowerPx} placeholder="0.00" onChange={(e) => set({ lowerPx: e.target.value })} />
        </Field>
        <Field label="Upper price" className="grow">
          <Input mono inputMode="decimal" autoComplete="off" value={draft.upperPx} placeholder="0.00" onChange={(e) => set({ upperPx: e.target.value })} />
        </Field>
      </div>
      <Field label={draft.spotType === "lp-add" ? "Add (USD)" : "Remove (USD)"}>
        <Input mono inputMode="decimal" autoComplete="off" prefix="$" value={draft.amountUsd} placeholder="0.00" onChange={(e) => set({ amountUsd: e.target.value })} />
      </Field>
    </div>
  );
}

function SwapFields({ draft, set, tokens }: { draft: Draft; set: (p: Partial<Draft>) => void; tokens: readonly string[] }) {
  return (
      <div className="tm-swap">
        <Field label="You pay">
          <div className="row">
            <Input mono inputMode="decimal" autoComplete="off" className="grow" value={draft.amountIn} placeholder="0.00" onChange={(e) => set({ amountIn: e.target.value })} />
            <Select aria-label="Token in" value={draft.tokenIn} onChange={(e) => set({ tokenIn: e.target.value })} className="tm-token">
              {tokens.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </Select>
          </div>
        </Field>
        <button type="button" className="tm-flip" aria-label="Swap direction" onClick={() => set({ tokenIn: draft.tokenOut, tokenOut: draft.tokenIn })}>
          <Icon name="arrowDown" size={14} />
        </button>
        <Field label="You receive">
          <Select aria-label="Token out" value={draft.tokenOut} onChange={(e) => set({ tokenOut: e.target.value })}>
            {tokens.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </Select>
        </Field>
      </div>
  );
}

function LendFields({ draft, set, portfolio, venues, lim }: { draft: Draft; set: (p: Partial<Draft>) => void; portfolio: Portfolio | null; venues: readonly VenueInfo[]; lim?: KindLimits["lending"] }) {
  const minHf = lim?.min_health_factor ?? null;
  const snap = portfolio?.venues.find((v) => v.venue === draft.lendVenue);
  const hf = snap?.healthFactor ?? null;
  const hfTone = hf === null || !Number.isFinite(hf) ? "up" : minHf !== null && hf < minHf ? "down" : minHf !== null && hf < minHf * 1.25 ? "warn" : "up";
  const assets = [...new Set([...(lim?.supply ?? []), ...(lim?.borrow ?? []), ...LEND_ASSETS, draft.asset])];
  return (
    <div className="col tm-fields">
      <VenuePick venues={venues} value={draft.lendVenue} onChange={(lendVenue) => set({ lendVenue })} />
      <Tabs tabs={offered(LEND_TYPES, venues.find((v) => v.id === draft.lendVenue))} value={draft.lendType} onChange={(lendType) => set({ lendType })} size="sm" aria-label="Lending action" />
      <div className="row">
        <Field label="Asset" className="tm-assetfield">
          <Select value={draft.asset} onChange={(e) => set({ asset: e.target.value })}>
            {assets.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </Select>
        </Field>
        {draft.lendType === "collateral" ? (
          <div className="grow tm-collat">
            <Switch checked={draft.enabled} onChange={(enabled) => set({ enabled })} label={draft.enabled ? "Use as collateral" : "Stop using as collateral"} tone="guard" />
          </div>
        ) : (
          <Field label="Amount" className="grow">
            <Input
              mono
              inputMode="decimal"
              autoComplete="off"
              value={draft.amount}
              placeholder="0.00"
              suffix={
                draft.lendType === "withdraw" || draft.lendType === "repay" ? (
                  <button type="button" className="tm-affix-btn" onClick={() => set({ amount: "max" })}>
                    Max
                  </button>
                ) : (
                  draft.asset
                )
              }
              onChange={(e) => set({ amount: e.target.value })}
            />
          </Field>
        )}
      </div>
      <div className="tm-hf">
        <span className="label">Health factor</span>
        <span className={`num tm-hfval ${hfTone === "up" ? "" : hfTone}`}>{snap ? fmtHf(hf) : "—"}</span>
        {minHf !== null && <span className="t-12 dim" title="The health factor after the trade is checked by the Risk check and on-chain.">must stay above <span className="num">{fmtNum(minHf, 2)}</span></span>}
      </div>
      {snap?.error && <div className="t-12 warn">{snap.label}: no data from the venue right now</div>}
    </div>
  );
}

function Limits({ draft, state, usd, exact }: { draft: Draft; state: AppState | null; usd: number | null; exact: boolean }) {
  const m = state?.mandate;
  if (!m) return null;
  const pf = m.portfolio;
  const fmt = (v: number) => fmtUsd(v, { compact: true, dp: 0 });
  let cap: { label: string; value: number; max: number; ghost?: number } | null = null;
  const spot = draft.tab === "spot" ? blockOf(m, draft.spotVenue, "spot") : undefined;
  const perp = draft.tab === "perp" ? blockOf(m, draft.perpVenue, "perp") : undefined;
  if (spot) cap = { label: "This order vs per-trade cap", value: usd ?? 0, max: spot.limits.max_trade_usd };
  if (perp) cap = { label: "This order vs notional cap", value: usd ?? 0, max: perp.limits.max_notional_usd };
  const lend = draft.tab === "lend" ? blockOf(m, draft.lendVenue, "lending") : undefined;
  if (lend && draft.lendType === "borrow") cap = { label: "Borrowed vs borrow cap", value: lend.used.borrowUsd ?? 0, ghost: usd ?? 0, max: lend.limits.max_borrow_usd };
  else if (lend) cap = { label: "This order vs per-trade cap", value: usd ?? 0, max: lend.limits.max_trade_usd };
  return (
    <div className="tm-limits">
      <div className="tm-notional">
        <span className="label">Order value</span>
        <span className="grow" />
        <span className="num tm-strong" title={usd === null ? undefined : exact ? "From the harness check" : "Estimate at the live mid price"}>{usd === null ? "—" : `${exact ? "" : "≈ "}${fmtUsd(usd)}`}</span>
      </div>
      {cap && (
        <Meter
          compact
          label={cap.label}
          value={cap.value}
          max={cap.max}
          ghost={cap.ghost}
          format={fmt}
          markers={pf.auto_approve_below_usd < cap.max && cap.ghost === undefined ? [{ at: pf.auto_approve_below_usd, label: "Needs approval above", tone: "warn" }] : undefined}
        />
      )}
      <Meter compact label="Daily turnover after this order" value={pf.turnoverUsedUsd} max={pf.max_daily_turnover_usd} ghost={usd ?? 0} format={fmt} />
    </div>
  );
}

function GatesCard({ draft, setDraft, preview, hasAction, currentKey }: { draft: Draft; setDraft: Dispatch<SetStateAction<Draft>>; preview: Preview; hasAction: boolean; currentKey: string }) {
  const now = useNow(1000);
  const r = preview.resultKey === currentKey ? preview.result : null;
  const status = preview.loading ? "running" : (r?.status ?? "idle");
  const nearest = r?.nearest;
  const applied = nearest ? applyNearest(draft, nearest) : null;
  const v = checksVerdict(preview.loading ? undefined : r?.gates, status, "preview");
  return (
    <div className="tm-checks">
      <div className="row tm-checks-head">
        <span className={`tm-verdict${v.tone === "pass" ? " guard" : v.tone === "fail" ? " down" : v.tone === "held" ? " warn" : " dim"}`} aria-live="polite">
          {v.text || "Mandate checks"}
        </span>
        <span className="grow" />
        {preview.at && !preview.loading && <span className="t-12 dim num">{fmtSince(now, preview.at)} ago</span>}
        <Button type="submit" size="sm" variant="ghost" disabled={!hasAction} title="Check now (Enter)">
          Check
        </Button>
      </div>
      <GateRail gates={preview.loading ? undefined : r?.gates} status={status} mode="preview" nearest={nearest} onApplyNearest={applied ? () => setDraft(applied) : undefined} verdict={false} />
      {preview.error && <p className="t-12 warn tm-checks-msg">{preview.error}</p>}
      {r?.status === "previewed" && r.reason && <p className="t-12 warn tm-checks-msg">{r.reason}</p>}
    </div>
  );
}

function ExecHint({ action, passed, adminOk, preview, currentKey, dryRun }: { action: Action | null; passed: boolean; adminOk: boolean; preview: Preview; currentKey: string; dryRun: boolean }) {
  let text: ReactNode = null;
  if (!adminOk) text = "The server has no admin token, so orders can be checked but not placed.";
  else if (!action) text = null;
  else if (preview.error && !preview.loading) text = "The check did not run, so the order stays locked.";
  else if (preview.loading || preview.resultKey !== currentKey) text = "Checking the order…";
  else if (!passed) text = "Blocked by the mandate. Change the order to continue.";
  else text = dryRun ? "Dry run: the checks run again and nothing is sent." : "Runs every check again, then signs. Needs the admin token.";
  return text ? <p className="t-12 dim tm-exechint">{text}</p> : null;
}

function Receipt({ exec, name, currentKey, explorer, onExecute, busy, onClose }: { exec: Exec; name: Name; currentKey: string; explorer?: string; onExecute: (approvalId: string) => void; busy: boolean; onClose: () => void }) {
  const r = exec.result;
  const held = r.status === "needs-approval" && !!r.approvalId;
  const tone = r.status === "executed" ? "guard" : r.status === "dry-run" ? "info" : held ? "warn" : "down";
  const word = r.status === "executed" ? "Executed" : r.status === "dry-run" ? "Dry run passed" : held ? "Needs approval" : checksVerdict(r.gates, r.status, "execute").text || "Blocked";
  const link = r.txHash ? explorerLink(explorer, r.txHash, "tx") : undefined;
  const failed = r.gates.find((g) => !g.pass && !(held && g.name === "approval"));
  return (
    <div className={`tm-receipt tone-${tone}`}>
      <div className="row">
        <Pill tone={tone} dot>
          {word}
        </Pill>
        <span className="ellipsis t-12 muted">{actionLabel(exec.action, name)}</span>
        <span className="grow" />
        <GateDots gates={r.gates} status={r.status} />
        <button type="button" className="icon-btn" aria-label="Dismiss receipt" onClick={onClose}>
          <Icon name="x" size={12} />
        </button>
      </div>
      {failed && (
        <div className="t-12">
          <span className="down">{gateLabel(failed.n)}:</span> <span className="muted">{failed.detail}</span>
        </div>
      )}
      {r.fill && (
        <div className="tm-fill num t-12">
          {Object.entries(r.fill).map(([k, v]) => (
            <span key={k}>
              <span className="dim">{k}</span> {String(v)}
            </span>
          ))}
        </div>
      )}
      {r.txHash && (
        <div className="t-12">
          <span className="dim">Transaction</span>{" "}
          {link ? (
            <a href={link} target="_blank" rel="noreferrer noopener" className="mono">
              {fmtHash(r.txHash, 10, 8)}
            </a>
          ) : (
            <span className="mono">{fmtHash(r.txHash, 10, 8)}</span>
          )}
        </div>
      )}
      {held && <ApprovalFlow id={r.approvalId!} stale={exec.key !== currentKey} onExecute={onExecute} busy={busy} />}
    </div>
  );
}

function ApprovalFlow({ id, stale, onExecute, busy }: { id: string; stale: boolean; onExecute: (approvalId: string) => void; busy: boolean }) {
  const q = useApprovals();
  const now = useNow(1000);
  const a = q.data?.find((x) => x.id === id);
  const [deciding, setDeciding] = useState(false);
  const decide = async (decision: "approved" | "rejected") => {
    setDeciding(true);
    try {
      const r = await withAdmin(() => api.approvalDecide(id, decision), "Deciding an approval needs the admin token.");
      if (r !== null) void q.refresh();
    } catch (e) {
      toast({ title: "Could not save the decision", body: e instanceof Error ? e.message : String(e), tone: "down" });
    } finally {
      setDeciding(false);
    }
  };
  const status = a?.status ?? (q.error ? "unknown" : "loading");
  const expired = !!a && a.expiresAt <= now;
  return (
    <div className="tm-approval">
      <div className="row t-12">
        <span>
          Waiting for approval <span className="mono dim">{fmtHash(id, 8, 4)}</span>
        </span>
        <span className="grow" />
        <Pill tone={status === "approved" ? "guard" : status === "rejected" || expired ? "down" : "warn"}>{expired ? "expired" : status}</Pill>
      </div>
      {a && (
        <div className="t-12 dim">
          <UntrustedText text={a.reason} variant="inline" maxChars={120} /> · expires in {fmtAge(Math.max(0, a.expiresAt - now))}
        </div>
      )}
      {stale && <div className="t-12 warn">The ticket changed. The approval covers the original order only, so change it back to place it.</div>}
      <div className="row">
        {status === "pending" && !expired && (
          <>
            <Button size="sm" variant="guard" loading={deciding} onClick={() => void decide("approved")}>
              Approve
            </Button>
            <Button size="sm" variant="danger" disabled={deciding} onClick={() => void decide("rejected")}>
              Reject
            </Button>
          </>
        )}
        <span className="grow" />
        <Button size="sm" variant="primary" disabled={status !== "approved" || expired || stale || busy} loading={busy} onClick={() => onExecute(id)}>
          Place approved order
        </Button>
      </div>
    </div>
  );
}

