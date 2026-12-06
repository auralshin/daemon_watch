// Admin-facing panels: approvals that wait for a human, operator controls (pause, fork oracle changes), and the memory quarantine.
import { useState } from "react";
import { api } from "../../api/client.ts";
import { refreshAppState, useApi, usePortfolio } from "../../api/hooks.ts";
import { clearAdminToken, useAdminToken } from "../../api/token.ts";
import { parseNotified } from "../../api/parse.ts";
import type { Approval, AppState, Channel, ChannelResult, MemoryRow } from "../../api/types.ts";
import { fmtAge, fmtDateTime, fmtHash, fmtUsd } from "../../lib/format.ts";
import { Button, CopyButton, Empty, HoldToArm, KillSwitchDialog, Panel, Pill, Tabs, UntrustedText, toast, withAdmin } from "../../ui/index.ts";
import { canAccept, memoryLanes, pendingApprovals, scenarioLabel } from "./model.ts";
import { cap, useNow } from "./shared.tsx";

const ADMIN_OFF = "Admin actions are off on this server (it has no admin token or owner key).";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
type ApprovalsQuery = { data: Approval[] | null; error: string | null; refresh: () => Promise<void> };

/** Runs an admin call; null from withAdmin means the operator cancelled, so no toast. */
async function admin<T>(fn: () => Promise<T>, reason: string, done: string, tone: "guard" | "down" | "warn" = "guard"): Promise<boolean> {
  try {
    const r = await withAdmin(fn, reason);
    if (r === null) return false;
    toast({ title: done, tone });
    return true;
  } catch (e) {
    toast({ title: "The admin action failed", body: errText(e), tone: "down" });
    return false;
  }
}

export function OperatorPanel({ state }: { state: AppState }) {
  const paused = state.mandate.status === "paused";
  const [killOpen, setKillOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const token = useAdminToken();
  const { refresh: refreshPortfolio } = usePortfolio();
  const off = !state.adminEnabled;
  const run = async (id: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(id);
    if (await admin(fn, "Changing the fork's oracles needs the admin token.", done, "warn")) {
      void refreshAppState();
      void refreshPortfolio();
    }
    setBusy(null);
  };
  return (
    <Panel
      className="s12"
      title="Operator controls"
      actions={
        token ? (
          <>
            <span className="dim t-12">Admin token held in this tab</span>
            <Button size="sm" variant="ghost" onClick={clearAdminToken}>
              Forget
            </Button>
          </>
        ) : (
          <span className="dim t-12">Asks for the admin token when needed</span>
        )
      }
    >
      <div className="md-ops">
        <HoldToArm tone={paused ? "neutral" : "down"} label={paused ? "Resume agent" : "Pause agent"} disabled={off} title={off ? ADMIN_OFF : "Hold, then confirm"} onArm={() => setKillOpen(true)} />
        {(state.scenarios ?? []).map((s) => (
          <HoldToArm key={s.id} tone="neutral" label={busy === s.id ? "Applying…" : scenarioLabel(s)} disabled={off || busy !== null} title={off ? ADMIN_OFF : `${s.title}. Hold to apply.`} onArm={() => void run(s.id, () => api.adminScenario(s.id), `Applied: ${s.title}`)} />
        ))}
        <HoldToArm tone="neutral" label={busy === "refresh" ? "Refreshing…" : "Refresh risk inputs"} disabled={off || busy !== null} title={off ? ADMIN_OFF : "Refreshes the fork's price feeds from the live oracles. Hold to apply."} onArm={() => void run("refresh", () => api.adminRefreshOracles(), "Risk inputs refreshed")} />
      </div>
      <p className="dim t-12 md-note">Press and hold a button to use it. Oracle changes apply to the local fork only, never to mainnet.</p>
      <KillSwitchDialog open={killOpen} paused={paused} onClose={() => setKillOpen(false)} />
    </Panel>
  );
}

/** Header fact: how many approvals wait, and where the out-of-band notices go. */
export function Waiting({ q, channels }: { q: ApprovalsQuery; channels?: Channel[] }) {
  const now = useNow(1000);
  const n = pendingApprovals(q.data ?? [], now).length;
  return (
    <>
      {!q.data ? <span className={q.error ? "warn" : "dim"} title={q.error ?? undefined}>{q.error ? "Could not load" : "—"}</span> : n ? <span className="warn">{n} waiting</span> : "None waiting"}
      {q.error && q.data && <span className="warn" title={q.error}>(refresh failed)</span>}
      {channels && <span className="dim" title="Out-of-band notices with signed approve and reject links">{channels.length ? `notices by ${channels.join(", ")}` : "no out-of-band notices"}</span>}
    </>
  );
}

/** Shown only while something waits for a human. */
export function ApprovalsPanel({ q, adminEnabled }: { q: ApprovalsQuery; adminEnabled: boolean }) {
  const now = useNow(1000);
  const list = pendingApprovals(q.data ?? [], now);
  if (!list.length) return null;
  return (
    <Panel className="s12" title="Needs approval" pad={false} actions={<Pill tone="warn" variant="solid">{list.length} waiting</Pill>}>
      {list.map((a) => (
        <ApprovalRow key={a.id} a={a} now={now} adminEnabled={adminEnabled} onDone={() => void q.refresh()} />
      ))}
    </Panel>
  );
}

function ApprovalRow({ a, now, adminEnabled, onDone }: { a: Approval; now: number; adminEnabled: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const left = a.expiresAt - now;
  const decide = async (d: "approved" | "rejected") => {
    setBusy(true);
    const ok = await admin(() => api.approvalDecide(a.id, d), "Deciding an approval needs the admin token.", d === "approved" ? "Approved. The requester must resubmit with this approval id." : "Rejected", d === "approved" ? "guard" : "warn");
    setBusy(false);
    if (ok) onDone();
  };
  return (
    <article className="md-appr" data-approval={a.id}>
      <div className="md-appr-what">
        <span className="md-appr-sum">
          <UntrustedText text={a.summary} variant="inline" maxChars={160} />
        </span>
        <span className="num md-appr-usd">{fmtUsd(a.usdNotional)}</span>
        <span className="t-12 muted md-errtext">
          Requested by <UntrustedText text={a.requestedBy} variant="inline" maxChars={60} /> · <UntrustedText text={a.reason} variant="inline" maxChars={120} /> · <span className={`num ${left < 60_000 ? "down" : ""}`}>expires in {fmtAge(left)}</span>
        </span>
      </div>
      <div className="md-appr-act">
        <Button variant="danger" disabled={!adminEnabled || busy} title={adminEnabled ? undefined : ADMIN_OFF} onClick={() => void decide("rejected")}>
          Reject
        </Button>
        <Button variant="guard" loading={busy} disabled={!adminEnabled} title={adminEnabled ? undefined : ADMIN_OFF} onClick={() => void decide("approved")}>
          Approve
        </Button>
      </div>
      <details className="md-more">
        <summary>Details</summary>
        <div className="col">
          <UntrustedText text={JSON.stringify(a.action, null, 2) ?? ""} mono maxChars={600} label="Proposed action · agent input" source={a.requestedBy} hash={a.actionHash} />
          <Notified results={parseNotified(a.notified)} />
          <div className="md-foot t-12 dim">
            <span>
              Approval id <span className="mono">{a.id}</span>
            </span>
            <CopyButton value={a.id} label="Copy approval id" />
            <span>
              · bound to mandate <span className="mono">{fmtHash(a.binding.mandateHash)}</span> · chain <span className="num">{a.binding.chainId ?? "—"}</span> · policy version <span className="num">{a.binding.policyVersion ?? "—"}</span>
            </span>
          </div>
        </div>
      </details>
    </article>
  );
}

/** Delivery of this approval's needs-approval notice, per channel. */
function Notified({ results }: { results?: ChannelResult[] }) {
  if (!results) return null;
  return (
    <div className="md-foot t-12">
      <span className="dim">Notice sent to</span>
      {results.length === 0 && <span className="dim">no channel</span>}
      {results.map((r) => (
        <span key={r.channel} className="md-errtext">
          <span className={r.ok ? "guard" : "down"}>
            {r.channel}
            {r.status !== undefined ? ` ${r.status}` : ""} {r.ok ? "delivered" : "failed"}
          </span>
          {!r.ok && r.error && <UntrustedText text={` ${r.error}`} variant="inline" className="dim" maxChars={120} />}
        </span>
      ))}
    </div>
  );
}

type Lane = "quarantined" | "active";
/** Shown once the agent has written a note, or when the notes cannot be read. */
export function MemoryPanel({ adminEnabled }: { adminEnabled: boolean }) {
  const q = useApi(() => api.memory(), [], { intervalMs: 5000 });
  const lanes = memoryLanes(q.data ?? []);
  const [lane, setLane] = useState<Lane>("quarantined");
  const rows = lanes[lane];
  if (!q.error && !lanes.quarantined.length && !lanes.active.length) return null;
  return (
    <Panel
      className="s12"
      title="Agent memory"
      pad={false}
      actions={
        <>
          {q.error && q.data && <span className="warn t-12" title={q.error}>Refresh failed</span>}
          <Tabs size="sm" aria-label="Memory lane" value={lane} onChange={setLane} tabs={[{ id: "quarantined", label: "Quarantine", count: lanes.quarantined.length }, { id: "active", label: "Active", count: lanes.active.length }]} />
        </>
      }
    >
      {q.error && !q.data ? (
        <Empty title="Could not load the agent's memory.">
          <span className="md-errtext">{q.error}</span>
        </Empty>
      ) : rows.length === 0 ? (
        <Empty title={lane === "quarantined" ? "Nothing in quarantine." : "No active notes."}>{lane === "quarantined" ? "Notes from runs that read untrusted content wait here for review." : "Only accepted notes and operator notes reach the agent."}</Empty>
      ) : (
        <div className="md-list">
          {rows.map((r) => (
            <MemoryRowView key={r.id} r={r} adminEnabled={adminEnabled} onDone={() => void q.reload()} />
          ))}
        </div>
      )}
    </Panel>
  );
}

function MemoryRowView({ r, adminEnabled, onDone }: { r: MemoryRow; adminEnabled: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const p = r.provenance;
  const decide = async (d: "accept" | "reject") => {
    setBusy(true);
    const ok = await admin(() => api.memoryDecide(r.id, d), "Reviewing memory needs the admin token.", d === "accept" ? "Note released to the agent" : "Note deleted", d === "accept" ? "guard" : "warn");
    setBusy(false);
    if (ok) onDone();
  };
  const subject = r.subject ? Object.entries(r.subject).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`) : [];
  return (
    <article className="md-mem">
      <div className="t-12 muted md-errtext">
        <span className={p.taint === "trusted" ? undefined : "warn"}>{cap(p.taint)}</span> {r.kind} · written by {p.writer} {p.actor}
        {p.sources.length > 0 && ` · sources: ${p.sources.join(", ")}`}
        {subject.length > 0 && ` · about ${subject.join(", ")}`}
      </div>
      <UntrustedText text={r.text} flagged={r.status === "quarantined" || !r.valid} label={r.status === "quarantined" ? "Quarantined · not shown to the agent" : p.taint === "trusted" ? "Memory · trusted writer" : "Memory · released by an operator"} source={`run ${fmtHash(p.runId, 6, 4)}`} fetchedAt={r.createdAt} hash={r.hash} />
      {!r.valid && (
        <div className="t-12 md-errtext">
          <span className="down">Fails validation:</span> <span className="muted">{r.reason ?? "unknown reason"}</span>
        </div>
      )}
      <footer className="md-foot">
        <span className="t-12 dim">
          Previous entry <span className="mono">{fmtHash(r.prevHash)}</span> · expires <span className="num">{fmtDateTime(r.expiresAt)}</span>
        </span>
        <span className="grow" />
        <Button size="sm" variant="danger" disabled={!adminEnabled || busy} title={adminEnabled ? "Deletes the note on the server" : ADMIN_OFF} onClick={() => void decide("reject")}>
          Delete
        </Button>
        {r.status === "quarantined" && (
          <Button size="sm" variant="guard" loading={busy} disabled={!adminEnabled || !canAccept(r)} title={!adminEnabled ? ADMIN_OFF : canAccept(r) ? "Release the note to the agent" : "It fails validation (a tampered note included), so it can only be deleted"} onClick={() => void decide("accept")}>
            Accept
          </Button>
        )}
      </footer>
    </article>
  );
}
