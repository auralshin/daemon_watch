// Audit: every attempt, which layer stopped it, and the count of actions that ran outside the mandate.
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api/client.ts";
import { useAppState, useApprovals } from "../../api/hooks.ts";
import { useFeed, useStreamStatus } from "../../api/stream.ts";
import type { FeedEntry, PipelineStatus } from "../../api/types.ts";
import { heldStatus, type HeldStatus } from "../../lib/approvals.ts";
import { fmtDateTime, fmtTime, tidyAmounts } from "../../lib/format.ts";
import { venueName } from "../../lib/venues.ts";
import { Button, CopyButton, Dialog, Empty, GateDots, GateRail, Input, Panel, Pill, Select, Switch, Table, Tabs, UntrustedText, toast, withAdmin, type Column, type Tone } from "../../ui/index.ts";
import { parseDetail, venueOf } from "../terminal/feed.ts";
import { TxLink } from "../terminal/TxLink.tsx";
import { LAYERS, heldResult, matchesLayer, outcomeOf, reasonOf, stopLabel, summaryParts, tally, type LayerFilter } from "./classify.ts";
import { BlockedTable, FillsTables, useAnalytics } from "./Analytics.tsx";
import { ServerText } from "./ServerText.tsx";
import "./audit.css";

type View = "feed" | "blocked" | "fills";
const RESULT: Record<string, { text: string; tone: Tone }> = {
  executed: { text: "Executed", tone: "guard" },
  rejected: { text: "Blocked", tone: "down" },
  reverted: { text: "Reverted", tone: "down" },
  "needs-approval": { text: "Held for approval", tone: "neutral" },
  "dry-run": { text: "Dry run", tone: "neutral" },
  error: { text: "Error", tone: "down" },
  info: { text: "Info", tone: "neutral" },
  previewed: { text: "Previewed", tone: "neutral" },
};
const STATUSES = ["executed", "rejected", "reverted", "needs-approval", "dry-run", "error", "info"] as const;
const RAIL_STATUSES = new Set<string>(["previewed", "executed", "rejected", "dry-run", "reverted", "error", "needs-approval"]);
const STREAM: Record<string, string> = { open: "Live", down: "Polling every 3 s", connecting: "Connecting", idle: "Idle" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export default function AuditScreen() {
  const feed = useFeed();
  const stream = useStreamStatus();
  const { data: state } = useAppState();
  const approvals = useApprovals();
  const held = (e: FeedEntry): HeldStatus => heldStatus(e, approvals.data, Date.now());
  const [view, setView] = useState<View>("feed");
  const [venue, setVenue] = useState<string>("all");
  const [status, setStatus] = useState<string>("all");
  const [layer, setLayer] = useState<LayerFilter>("all");
  const [q, setQ] = useState("");
  const [attacks, setAttacks] = useState(false);
  const [open, setOpen] = useState<FeedEntry | null>(null);
  const t = useMemo(() => tally(feed), [feed]);
  const analytics = useAnalytics();
  const venues: [string, string][] = [["all", "All venues"], ...(state?.venues ?? []).map((v): [string, string] => [v.id, venueName(state?.venues, v.id)]), ["chain", "Direct to chain"]];

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return [...feed].reverse().filter((e) => {
      if (attacks && e.kind !== "attack" && !/attack|compromised|injection/i.test(e.actor)) return false;
      if (venue !== "all" && venueOf(e) !== venue) return false;
      if (status !== "all" && e.status !== status) return false;
      if (!matchesLayer(outcomeOf(e), layer)) return false;
      // Both as recorded and as shown, so "4,600" finds "swap 4600 USDC".
      const text = `${e.actor} ${e.summary} ${reasonOf(e) ?? ""} ${e.layer ?? ""}`;
      return !needle || `${text} ${tidyAmounts(text)}`.toLowerCase().includes(needle);
    });
  }, [feed, venue, status, layer, q, attacks]);

  // Newest first; when the reader scrolls away, new rows wait behind an "N new" button instead of moving the list.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(false);
  const [seen, setSeen] = useState(0);
  const newest = rows[0]?.id ?? 0;
  useEffect(() => {
    if (!paused) setSeen(newest);
  }, [newest, paused]);
  const unseen = paused ? rows.filter((e) => e.id > seen).length : 0;
  const filtered = venue !== "all" || status !== "all" || layer !== "all" || attacks || q.trim() !== "";
  // A layer or outcome picked in the summary filters the feed, so it also brings the feed back into view.
  const pick = (l: LayerFilter) => {
    setLayer((cur) => (cur === l ? "all" : l));
    setView("feed");
    setPaused(false);
  };

  const cols: Column<FeedEntry>[] = [
    { key: "time", header: "Time (UTC)", num: true, align: "left", width: 112, className: "au-time", render: (e) => fmtTime(e.time) },
    // Result and Action come first and Result is pinned, so a phone shows what happened while the rest scrolls.
    { key: "status", header: "Result", width: 136, pin: "left", render: (e) => <Result e={e} held={held(e)} /> },
    { key: "summary", header: "Action", render: (e) => <ServerText text={e.summary} maxChars={140} /> },
    { key: "actor", header: "From", width: 164, render: (e) => <UntrustedText text={e.actor} variant="inline" /> },
    { key: "kind", header: "Type", width: 64, render: (e) => <Kind e={e} /> },
    { key: "gates", header: "Checks", width: 86, render: (e) => <Checks e={e} /> },
    { key: "layer", header: "Stopped at", width: 124, render: (e) => <StoppedAt e={e} /> },
    {
      key: "reason",
      header: "Reason",
      render: (e) => {
        const r = reasonOf(e);
        return r ? <ServerText text={r} maxChars={160} /> : <span className="dim">—</span>;
      },
    },
    { key: "tx", header: "Transaction", width: 116, render: (e) => <TxLink base={state?.explorerUrl} hash={e.txHash} /> },
  ];
  const tabs = [
    { id: "feed" as const, label: "Feed", count: feed.length },
    { id: "blocked" as const, label: "Blocked actions", count: analytics.data?.rejections.reduce((n, r) => n + r.count, 0) },
    { id: "fills" as const, label: "Fill vs simulation", count: analytics.data?.fills.length },
  ];

  return (
    <div className="screen-pad screen-capped au">
      <Summary t={t} records={feed.length} active={layer} onPick={pick} />
      <Panel
        pad={false}
        className="au-feed"
        footer={state?.demoSteps.length ? <Scenarios steps={state.demoSteps} /> : undefined}
        title={
          <Tabs
            className="fade-x"
            tabs={tabs}
            value={view}
            onChange={(v) => {
              setView(v);
              setPaused(false);
            }}
            aria-label="Audit views"
          />
        }
        actions={
          <>
            {view === "feed" && filtered && (
              <span className="dim num t-12 au-count">
                {rows.length} of {feed.length}
              </span>
            )}
            <Pill tone={stream.state === "open" ? "guard" : stream.state === "down" ? "warn" : "neutral"} dot>
              {STREAM[stream.state]}
            </Pill>
          </>
        }
      >
        {view === "feed" && (
          <>
            <div className="au-filters">
              <Select aria-label="Venue" value={venue} onChange={(e) => setVenue(e.target.value)}>
                {venues.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </Select>
              <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="all">All results</option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {RESULT[s].text}
                  </option>
                ))}
              </Select>
              <Select aria-label="Layer" value={layer} onChange={(e) => setLayer(e.target.value as LayerFilter)}>
                <option value="all">All layers</option>
                <option value="blocked">Blocked at any layer</option>
                {LAYERS.map((l) => (
                  <option key={l.id} value={l.id}>
                    Blocked at {l.label}
                  </option>
                ))}
                <option value="held">Held for approval</option>
                <option value="executed">Executed</option>
                <option value="breach">Executed outside the mandate</option>
                <option value="dry-run">Dry runs</option>
                <option value="other">Other failures</option>
              </Select>
              <Input className="au-search" type="search" placeholder="Search action, reason, sender" value={q} onChange={(e) => setQ(e.target.value)} />
              <Switch checked={attacks} onChange={setAttacks} label="Attacks only" tone="down" />
              {filtered && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setVenue("all");
                    setStatus("all");
                    setLayer("all");
                    setQ("");
                    setAttacks(false);
                  }}
                >
                  Clear
                </Button>
              )}
            </div>
            <div className="au-scroll au-rows fade-x" ref={scrollRef} onScroll={(e) => setPaused(e.currentTarget.scrollTop > 24)}>
              <Table
                columns={cols}
                rows={rows}
                rowKey={(e) => e.id}
                onRowClick={setOpen}
                loading={feed.length === 0 && (stream.state === "idle" || stream.state === "connecting")}
                rowTone={(e) => {
                  const o = outcomeOf(e);
                  return o?.kind === "breach" ? "down" : e.kind === "attack" ? "down" : o?.kind === "held" && heldResult(held(e)).waiting ? "warn" : undefined;
                }}
                empty={
                  feed.length === 0 ? (
                    <Empty title={stream.state === "down" ? "Harness unreachable." : "No activity yet."}>{stream.state === "down" && "The feed reconnects on its own and polls every 3 seconds meanwhile."}</Empty>
                  ) : (
                    <Empty title="No rows match these filters." />
                  )
                }
              />
              {unseen > 0 && (
                <button type="button" className="au-new" onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })}>
                  {unseen} new ↑
                </button>
              )}
            </div>
          </>
        )}
        {view === "blocked" && (
          <div className="au-scroll">
            <BlockedTable q={analytics} state={state} />
          </div>
        )}
        {view === "fills" && (
          <div className="au-scroll">
            <FillsTables q={analytics} state={state} />
          </div>
        )}
      </Panel>
      <EntryDialog entry={open} held={open ? held(open) : "unknown"} explorer={state?.explorerUrl} onClose={() => setOpen(null)} />
    </div>
  );
}

/** The tally in one sentence, then the blocked count per layer. Each count is a button that filters the feed. */
function Summary({ t, records, active, onPick }: { t: ReturnType<typeof tally>; records: number; active: LayerFilter; onPick: (l: LayerFilter) => void }) {
  return (
    <Panel pad={false} className="au-top">
      <p className="au-sum">
        {t.attempts === 0 ? (
          "No actions yet."
        ) : (
          <>
            <b className="num">{records}</b> {records === 1 ? "record" : "records"},{" "}
            <span title="An action is a swap, lending or perp attempt, or a direct attack. The other records are notes from the operator, the agent and the system.">
              <b className="num">{t.attempts}</b> of them {t.attempts === 1 ? "an action" : "actions"}
            </span>
            :{" "}
            {summaryParts(t).map((p, i, all) => (
              <Fragment key={p.id}>
                {/* The comma stays with its count, so a line never starts with one. */}
                <span className="au-sum-part">
                  <button type="button" className="au-sum-btn" aria-pressed={active === p.id} onClick={() => onPick(p.id)} title="Show these rows in the feed">
                    <span className={p.id !== "breach" ? undefined : p.n > 0 ? "down" : "guard"}>
                      <b className="num">{p.n}</b> {p.text}
                    </span>
                  </button>
                  {i < all.length - 1 && ","}
                </span>{" "}
              </Fragment>
            ))}
          </>
        )}
      </p>
      <div className="au-layers" role="group" aria-label="Blocked by layer">
        <span className="label au-layers-title">Blocked by layer</span>
        {LAYERS.map((l) => {
          const n = t.blocked[l.id];
          return (
            <button key={l.id} type="button" className="au-layer" data-hit={n > 0 || undefined} aria-pressed={active === l.id} onClick={() => onPick(l.id)} title={l.where}>
              <span className="label">{l.label}</span>
              <span className="au-layer-n num">{n}</span>
            </button>
          );
        })}
      </div>
    </Panel>
  );
}

const Kind = ({ e }: { e: FeedEntry }) => <span className={e.kind === "attack" ? "down" : "muted"}>{cap(e.kind)}</span>;

/** A held record follows its approval: amber only while it still waits, then the decision in plain text. */
function Result({ e, held }: { e: FeedEntry; held: HeldStatus }) {
  if (outcomeOf(e)?.kind === "breach") return <Pill tone="down" variant="solid">Breach</Pill>;
  if (e.status === "needs-approval") {
    const h = heldResult(held);
    return <Pill tone={h.waiting ? "warn" : "neutral"}>{h.text}</Pill>;
  }
  const r = RESULT[e.status];
  return <Pill tone={r?.tone ?? "neutral"}>{r?.text ?? cap(e.status)}</Pill>;
}

function Checks({ e }: { e: FeedEntry }) {
  const gates = parseDetail(e.detail).gates;
  if (!gates.length) return <span className="dim">—</span>;
  return <GateDots gates={gates} status={RAIL_STATUSES.has(e.status) ? (e.status as PipelineStatus) : "idle"} />;
}

function StoppedAt({ e }: { e: FeedEntry }) {
  const o = outcomeOf(e);
  if (o?.kind === "blocked") return <span className="au-stop">{stopLabel(e, o.layer)}</span>;
  return e.layer ? <UntrustedText text={cap(e.layer)} variant="inline" /> : <span className="dim">—</span>;
}

/** Buttons that create records, kept apart from the filters. */
function Scenarios({ steps }: { steps: { id: string; title: string; admin?: boolean }[] }) {
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (id: string) => {
    const step = steps.find((s) => s.id === id);
    if (!step) return;
    setBusy(id);
    try {
      const r = step.admin ? await withAdmin(() => api.demo(id), "This scenario needs the admin token.") : await api.demo(id);
      if (r !== null) toast({ title: "Scenario ran", body: step.title, tone: "info" });
    } catch (e) {
      toast({ title: "Scenario failed", body: e instanceof Error ? e.message : String(e), tone: "down" });
    } finally {
      setBusy(null);
    }
  };
  const stolen = steps.find((s) => s.id === "stolenKey");
  const rest = steps.filter((s) => s.id !== "stolenKey");
  return (
    <div className="au-tests">
      <span className="label" title="Each test sends a real attempt through the harness or straight to the chain, and its records land in the feed.">
        Test the limits
      </span>
      {stolen && (
        <Button size="sm" loading={busy === stolen.id} disabled={busy !== null} onClick={() => void run(stolen.id)} title={stolen.title}>
          Send with a stolen key
        </Button>
      )}
      <Select aria-label="Scenario" value={pick} onChange={(e) => setPick(e.target.value)} className="au-scen">
        <option value="">Test scenario…</option>
        {rest.map((s) => (
          <option key={s.id} value={s.id}>
            {s.title}
            {s.admin ? " (needs the admin token)" : ""}
          </option>
        ))}
      </Select>
      <Button size="sm" disabled={!pick || busy !== null} loading={busy === pick && pick !== ""} onClick={() => void run(pick)}>
        Run
      </Button>
    </div>
  );
}

function EntryDialog({ entry, held, explorer, onClose }: { entry: FeedEntry | null; held: HeldStatus; explorer?: string; onClose: () => void }) {
  const d = entry ? parseDetail(entry.detail) : null;
  const reason = entry ? reasonOf(entry) : undefined;
  return (
    <Dialog open={!!entry} onClose={onClose} title={entry ? `Feed record ${entry.id}` : ""} width={760}>
      {entry && d && (
        <div className="col au-detail">
          <div className="row">
            <Result e={entry} held={held} />
            <Kind e={entry} />
            <span className="grow" />
            <span className="num dim t-12">
              {fmtDateTime(entry.time).slice(0, 10)} {fmtTime(entry.time)} UTC
            </span>
          </div>
          <UntrustedText text={tidyAmounts(entry.summary)} label="Action" />
          {/* A held record's verdict is the Result above: the rail would still say "Needs approval" after the decision. */}
          {d.gates.length > 0 && <GateRail gates={d.gates} status={RAIL_STATUSES.has(entry.status) ? (entry.status as PipelineStatus) : "idle"} mode="execute" nearest={d.nearest} verdict={entry.status !== "needs-approval"} />}
          <dl className="au-kv">
            <dt className="label">From</dt>
            <dd>
              <UntrustedText text={entry.actor} variant="inline" />
            </dd>
            {entry.layer && (
              <>
                <dt className="label">Stopped at</dt>
                <dd>
                  <StoppedAt e={entry} />
                </dd>
              </>
            )}
            {reason && (
              <>
                <dt className="label">Reason</dt>
                <dd>
                  <ServerText text={reason} />
                </dd>
              </>
            )}
            {entry.txHash && (
              <>
                <dt className="label">Transaction</dt>
                <dd className="row">
                  <TxLink base={explorer} hash={entry.txHash} />
                  <CopyButton value={entry.txHash} label="Copy transaction hash" />
                </dd>
              </>
            )}
          </dl>
          <details className="au-raw">
            <summary>Raw record</summary>
            <UntrustedText text={JSON.stringify(entry, null, 2)} variant="inline" mono className="au-json" maxChars={4000} />
          </details>
        </div>
      )}
    </Dialog>
  );
}
