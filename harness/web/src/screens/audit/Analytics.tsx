// Trade analytics shared by Audit and Portfolio: blocked actions by venue and check, and fill vs simulation
// (the reconciled fill against the simulation). Venue ids can come from rejected input, so they render as untrusted text.
import { ApiError, api } from "../../api/client.ts";
import { useApi } from "../../api/hooks.ts";
import type { Analytics, AppState } from "../../api/types.ts";
import { driftByVenue, driftTone, rejectionMatrix, type DriftRow, type RejectionRow } from "../../lib/analytics.ts";
import { fmtNum, fmtPx, fmtTime } from "../../lib/format.ts";
import { venueName } from "../../lib/venues.ts";
import { Empty, Panel, Skeleton, Table, UntrustedText, gateLabel, type Column } from "../../ui/index.ts";
import { ServerText } from "./ServerText.tsx";
import "./analytics.css";

type Remote = { data: Analytics | null; error: string | null; loading: boolean };
type Fill = Analytics["fills"][number];

export function useAnalytics(): Remote {
  return useApi((s) => api.analytics(s).catch((e: unknown) => (e instanceof ApiError && e.status === 404 ? null : Promise.reject(e))), [], { intervalMs: 10_000 });
}

function Status({ q }: { q: Remote }) {
  if (q.error) return <Empty title="Analytics unavailable.">{q.error}</Empty>;
  if (q.loading) return <Skeleton rows={3} />;
  return <Empty title="This server does not report analytics." />;
}

// The server files every action that names no known venue under "(other)".
const Venue = ({ id, state }: { id: string; state: AppState | null }) =>
  id === "(other)" ? <span className="muted">Unknown venue</span> : <UntrustedText text={state?.venues.some((v) => v.id === id) ? venueName(state.venues, id) : id} variant="inline" />;

const capOf = (state: AppState | null, venue: string): number | undefined => {
  const c = state?.mandate.venues[venue]?.limits.max_slippage_bps;
  return typeof c === "number" ? c : undefined;
};
// "bps", as the server's sentences spell it (lib fmtBps prints "bp").
const bps = (v: number | undefined, dp = 0): string => (Number.isFinite(v) ? `${fmtNum(v, dp)} bps` : "—");
// Colour only when the fill was worse than simulated: amber, or red past the venue's slippage cap.
const tone = (bps: number, cap?: number): string => {
  const t = driftTone(bps, cap);
  return t === "guard" ? "" : t;
};

/** Blocked actions per venue and the check that stopped them. */
export function BlockedTable({ q, state }: { q: Remote; state: AppState | null }) {
  const m = q.data ? rejectionMatrix(q.data) : null;
  if (!m) return <Status q={q} />;
  if (m.rows.length === 0) return <Empty title="No blocked actions." />;
  const all: RejectionRow = { venue: "", counts: m.byGate, total: m.total };
  const cols: Column<RejectionRow>[] = [
    { key: "venue", header: "Venue", pin: "left", className: "an-venue", render: (r) => (r === all ? <span className="muted">All venues</span> : <Venue id={r.venue} state={state} />) },
    ...m.gates.map((g): Column<RejectionRow> => ({ key: `check${g.n}`, header: gateLabel(g.n), num: true, render: (r) => r.counts[g.n] ?? <span className="dim">0</span> })),
    { key: "total", header: "Total", num: true, pin: "right", className: "an-strong", render: (r) => r.total },
  ];
  return <Table columns={cols} rows={m.rows.length > 1 ? [...m.rows, all] : m.rows} rowKey={(_, i) => i} />;
}

/** Per venue, how far reconciled fills landed from the simulation, then the latest fills. */
export function FillsTables({ q, state, recent = 5 }: { q: Remote; state: AppState | null; recent?: number }) {
  if (!q.data) return <Status q={q} />;
  const rows = driftByVenue(q.data);
  if (rows.length === 0) return <Empty title="No fills to compare yet." />;
  const last = [...q.data.fills].sort((a, b) => b.at - a.at).slice(0, recent);
  const venueCols: Column<DriftRow>[] = [
    { key: "venue", header: "Venue", pin: "left", className: "an-venue", render: (r) => <Venue id={r.venue} state={state} /> },
    { key: "fills", header: "Fills", num: true, render: (r) => r.fills },
    { key: "mean", header: "Mean difference", num: true, render: (r) => <span className={tone(r.meanBps, capOf(state, r.venue))}>{bps(r.meanBps, 1)}</span> },
    { key: "worst", header: "Worst difference", num: true, render: (r) => <span className={tone(r.worstBps, capOf(state, r.venue))}>{bps(r.worstBps, 1)}</span> },
    { key: "cap", header: "Slippage cap", num: true, render: (r) => <span className="muted">{bps(capOf(state, r.venue))}</span> },
    { key: "last", header: "Last fill", num: true, render: (r) => <span className="muted">{fmtTime(r.lastAt, false)}</span> },
  ];
  const fillCols: Column<Fill>[] = [
    { key: "at", header: "Latest fills", num: true, align: "left", render: (f) => fmtTime(f.at, false) },
    { key: "venue", header: "Venue", className: "an-venue", render: (f) => <Venue id={f.venue} state={state} /> },
    {
      key: "diff",
      header: "Difference",
      num: true,
      render: (f) => (
        // The API sends the two amounts without a unit, so they stay in the tooltip.
        <span className={tone(f.driftBps, capOf(state, f.venue))} title={`Simulated ${fmtPx(f.simulated)}, filled ${fmtPx(f.reconciled)}`}>
          {bps(f.driftBps, 1)}
        </span>
      ),
    },
    { key: "action", header: "Action", className: "an-detail", render: (f) => <ServerText text={f.summary} /> },
  ];
  return (
    <>
      <Table columns={venueCols} rows={rows} rowKey={(r) => r.venue} />
      <Table className="an-latest" columns={fillCols} rows={last} rowKey={(f, i) => `${f.at}:${i}`} />
    </>
  );
}

export function BlockedPanel({ q, state }: { q: Remote; state: AppState | null }) {
  return (
    <Panel pad={false} title="Blocked actions" actions={q.data && <span className="t-12 dim num">{q.data.rejections.reduce((t, r) => t + r.count, 0)} blocked</span>} stale={q.error && q.data ? "refresh failed" : null}>
      <BlockedTable q={q} state={state} />
    </Panel>
  );
}

export function FillsPanel({ q, state, recent }: { q: Remote; state: AppState | null; recent?: number }) {
  return (
    <Panel pad={false} title="Fill vs simulation" actions={q.data && <span className="t-12 dim num">{q.data.fills.length} {q.data.fills.length === 1 ? "fill" : "fills"}</span>} stale={q.error && q.data ? "refresh failed" : null}>
      <FillsTables q={q} state={state} recent={recent} />
    </Panel>
  );
}
