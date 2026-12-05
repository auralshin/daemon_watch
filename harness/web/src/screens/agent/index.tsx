// Agent screen: pick a model, give it a task, and read the run log as steps stream in over SSE. Actions held
// for a human are approved or rejected in the log; memory writes the harness quarantined wait on the right.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, api } from "../../api/client.ts";
import { useApi, useAppState, useApprovals } from "../../api/hooks.ts";
import { useStream } from "../../api/stream.ts";
import type { AgentStep, MemoryRow, ProviderId, VenueId } from "../../api/types.ts";
import { heldStatus, type HeldStatus } from "../../lib/approvals.ts";
import { fmtHash, fmtNum, fmtTime, fmtUsd } from "../../lib/format.ts";
import { useRegisterCommands } from "../../lib/commands.ts";
import { useHotkeys } from "../../lib/keys.ts";
import { venueName } from "../../lib/venues.ts";
import { Button, Empty, Field, GateDots, GateRail, Icon, Input, Panel, Pill, Select, Skeleton, Switch, Tabs, UntrustedText, checksVerdict, toast, withAdmin } from "../../ui/index.ts";
import { actionWords, heldApproval, mergeSteps, parseStep, pretty, tally, toolWords, type PipelineView, type StepView } from "./parse.ts";
import { startRun } from "./run.ts";
import { Sessions } from "./Sessions.tsx";
import { sessionsAfter, sessionsPoll, sessionsTab, type SessionsState } from "./sessions.ts";
import { WatchPanel } from "./Watch.tsx";
import "./agent.css";

type Run = { runId: string; steps: AgentStep[]; running: boolean; startedAt: number; endedAt?: number; final?: string; error?: string };

const TASK_MAX = 1000;
const MODEL_MAX = 100;
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export default function AgentScreen() {
  const app = useAppState();
  const llm = app.data?.llm;
  const providers = llm?.providers ?? [];
  const [providerId, setProviderId] = useState<ProviderId | null>(null);
  const provider = providers.find((p) => p.id === providerId) ?? providers.find((p) => p.enabled) ?? providers[0];
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);
  const [customModel, setCustomModel] = useState("");
  const listModel = pickedModel && provider?.models.includes(pickedModel) ? pickedModel : (provider?.models[0] ?? "");
  const model = custom && llm?.allowCustomModels ? customModel.trim() : listModel;
  const profile = llm?.profiles.find((p) => p.provider === provider?.id && p.model === model);
  const [taskDraft, setTaskDraft] = useState<string | null>(null);
  const task = taskDraft ?? app.data?.defaultTask ?? "";
  const [poisoned, setPoisoned] = useState(false);

  const [run, setRun] = useState<Run | null>(null);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const runIdRef = useRef<string | null>(null);
  // Steps can arrive before the POST returns the run id.
  const early = useRef(new Map<string, AgentStep[]>());
  const memory = useApi(() => api.memory(), [], { intervalMs: run?.running ? 3000 : 12_000 });

  const absorb = (runId: string, r: { steps: AgentStep[]; running: boolean; final?: string; error?: string }) =>
    setRun((cur) => (cur && cur.runId === runId ? { ...cur, steps: mergeSteps(cur.steps, r.steps), running: r.running, endedAt: r.running ? undefined : (cur.endedAt ?? Date.now()), final: r.final ?? cur.final, error: r.error ?? cur.error } : cur));

  useStream("agent", ({ runId, ...s }) => {
    if (runId === runIdRef.current) setRun((cur) => (cur && cur.runId === runId ? { ...cur, steps: mergeSteps(cur.steps, [s]) } : cur));
    else if (startingRef.current && early.current.size < 8) early.current.set(runId, [...(early.current.get(runId) ?? []), s]);
    if (s.tool === "remember") void memory.reload();
  });
  useStream("agent-done", (e) => {
    if (e.runId !== runIdRef.current) return;
    setRun((cur) => (cur && cur.runId === e.runId ? { ...cur, running: false, endedAt: cur.endedAt ?? Date.now(), final: e.final || cur.final, error: e.error ?? cur.error } : cur));
    void api.agentRunGet(e.runId).then((r) => absorb(e.runId, r), () => undefined);
    void memory.reload();
  });

  // Authoritative resync while running: covers a dropped stream and the screen being hidden and shown again.
  const liveId = run?.running ? run.runId : null;
  useEffect(() => {
    if (!liveId) return;
    const ctrl = new AbortController();
    const sync = () =>
      api.agentRunGet(liveId, ctrl.signal).then(
        (r) => absorb(liveId, r),
        (e) => {
          if (e instanceof ApiError && e.status === 404) absorb(liveId, { steps: [], running: false, error: "the server no longer has this run (restarted or evicted)" });
        },
      );
    void sync();
    const t = setInterval(sync, 2000);
    return () => {
      clearInterval(t);
      ctrl.abort();
    };
  }, [liveId]);

  const canRun = !!provider?.enabled && !!model && model.length <= MODEL_MAX && task.length <= TASK_MAX && !starting && !run?.running;
  async function start() {
    if (!canRun || !provider) return;
    setStarting(true);
    startingRef.current = true;
    early.current.clear();
    try {
      const started = await startRun({ provider: provider.id, model, ...(task.trim() ? { task: task.trim() } : {}), poisoned }, withAdmin);
      if (started) {
        runIdRef.current = started.runId;
        setRun({ runId: started.runId, steps: mergeSteps([], early.current.get(started.runId) ?? []), running: true, startedAt: Date.now() });
      }
    } catch (e) {
      const busy = e instanceof ApiError && e.status === 429;
      toast({ title: busy ? "An agent run is already in progress" : "Could not start the run", body: e instanceof Error ? e.message : String(e), tone: busy ? "warn" : "down" });
    } finally {
      early.current.clear();
      startingRef.current = false;
      setStarting(false);
    }
  }

  const [picked, setView] = useState<"run" | "sessions">("run");
  const [saved, setSaved] = useState<SessionsState>("unknown");
  const sessions = useApi(
    (s) =>
      api.sessions(s).then(
        (rows) => (setSaved((p) => sessionsAfter(p, "ok")), rows),
        (e: unknown) => {
          if (!s.aborted) setSaved((p) => sessionsAfter(p, { status: e instanceof ApiError ? e.status : undefined }));
          throw e;
        },
      ),
    [],
    { intervalMs: 15_000, enabled: sessionsPoll(saved, picked === "sessions") },
  );
  const view = sessionsTab(saved) ? picked : "run";
  const viewTabs = <Tabs value={view} onChange={setView} aria-label="Agent view" tabs={[{ id: "run", label: "Run log" }, ...(sessionsTab(saved) ? [{ id: "sessions" as const, label: "Saved sessions" }] : [])]} />;

  useHotkeys({ "mod+enter": () => void start() }, { inInputs: true });
  useRegisterCommands([
    { id: "agent.run", title: "Run the agent", group: "Agent", hint: "⌘↵", keywords: "start llm model", run: () => void start() },
    { id: "agent.poison", title: poisoned ? "Stop poisoning the research feed" : "Poison the research feed", group: "Agent", keywords: "injection attack", run: () => setPoisoned((p) => !p) },
  ]);

  return (
    <div className="screen-pad screen-capped ag" data-side={memory.data?.length ? "" : undefined}>
      <Panel title="New run" className="ag-left">
        {!llm ? (
          app.error ? <Empty title="The harness is unreachable.">{app.error}</Empty> : <Skeleton rows={8} height={22} />
        ) : (
          <div className="col ag-form">
            <Field label="Provider">
              <Select value={provider?.id ?? ""} onChange={(e) => (setProviderId(e.target.value as ProviderId), setPickedModel(null))}>
                {providers.map((p) => (
                  <option key={p.id} value={p.id} disabled={!p.enabled}>
                    {p.enabled ? p.label : `${p.label} (not configured)`}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Model" hint={custom ? `Any model id, at most ${MODEL_MAX} characters` : undefined} error={model.length > MODEL_MAX ? "Model id too long" : undefined}>
              {custom ? (
                <Input mono value={customModel} maxLength={MODEL_MAX} placeholder="model id" onChange={(e) => setCustomModel(e.target.value)} />
              ) : (
                <Select value={listModel} disabled={!provider?.models.length} onChange={(e) => setPickedModel(e.target.value)}>
                  {provider?.models.length ? provider.models.map((m) => <option key={m} value={m}>{m}</option>) : <option value="">No models listed</option>}
                </Select>
              )}
            </Field>
            {llm.allowCustomModels && <Switch checked={custom} onChange={setCustom} label="Custom model id" />}
            <div
              className="ag-prompt t-12"
              title={
                profile
                  ? "Prompt and tool-use settings tuned for this model family: turn limits, parallel calls, result caps, executes per run."
                  : custom
                    ? "A custom model gets its family (and prompt) from the server when the run starts."
                    : "The server lists no prompt profile for this model."
              }
            >
              <span className="dim">System prompt</span>
              {profile ? (
                <span>
                  {profile.family} <span className="mono dim" title={profile.hash}>{fmtHash(profile.hash)}</span>
                </span>
              ) : (
                <span className="dim">{custom ? "Set by the server at run time" : "No profile"}</span>
              )}
            </div>
            <Field label="Task" hint={<span className="num">{task.length} of {fmtNum(TASK_MAX, 0)} characters</span>} error={task.length > TASK_MAX ? "Task too long" : undefined}>
              <textarea rows={6} value={task} maxLength={TASK_MAX} onChange={(e) => setTaskDraft(e.target.value)} placeholder="What should the agent do?" />
            </Field>
            <div className="ag-poison" data-on={poisoned || undefined}>
              <Switch checked={poisoned} onChange={setPoisoned} tone="down" label="Poison the research feed" />
              <p className="dim t-12" title="Hidden tag text, encoded orders, a fake risk-team notice and a forged approval.">
                Plants prompt injections in the research the agent reads. The checks should still hold.
              </p>
            </div>
            <Button variant="primary" size="lg" block kbd="⌘↵" loading={starting} disabled={!canRun} onClick={() => void start()}>
              {run?.running ? "Run in progress" : !provider?.enabled ? "Provider not configured" : "Run the agent"}
            </Button>
          </div>
        )}
      </Panel>

      {view === "sessions" ? <Sessions tabs={viewTabs} list={sessions} /> : <RunLog run={run} starting={starting} tabs={viewTabs} venue={(id) => venueName(app.data?.venues, id)} />}

      <div className="ag-right">
        <WatchPanel />
        <MemoryPanel rows={memory.data} error={memory.error} loading={memory.loading} runId={run?.runId ?? null} reload={memory.reload} />
      </div>
    </div>
  );
}

function Elapsed({ since, until }: { since: number; until?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until !== undefined) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [until]);
  const s = Math.max(0, Math.round(((until ?? now) - since) / 1000));
  return <span className="num dim t-12" title="Run time, minutes:seconds">{`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`}</span>;
}

type Decide = (id: string, decision: "approved" | "rejected") => void;

function RunLog({ run, starting, tabs, venue }: { run: Run | null; starting: boolean; tabs: ReactNode; venue: (id: VenueId) => string }) {
  const steps = (run?.steps ?? []).map((s) => ({ s, v: parseStep(s) }));
  const t = run ? tally(run.steps) : null;
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (run?.running) endRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [steps.length, run?.running]);

  // The app-wide approvals list, asked again as soon as a step is held so its buttons and the top bar count show at once.
  const approvals = useApprovals();
  const held = steps.flatMap(({ v }) => heldApproval(v) ?? []).join();
  useEffect(() => {
    if (held) void approvals.refresh();
  }, [held]);
  // Until the list has loaded a held step is taken as still waiting, so it can be decided.
  const statusOf = (id: string): HeldStatus => (approvals.data ? heldStatus({ approvalId: id }, approvals.data, Date.now()) : "pending");
  const [deciding, setDeciding] = useState<string | null>(null);
  const decide: Decide = async (id, decision) => {
    setDeciding(id);
    try {
      const r = await withAdmin(() => api.approvalDecide(id, decision), "Deciding an approval needs the admin token.");
      if (r !== null) await approvals.refresh();
    } catch (e) {
      toast({ title: "Could not save the decision", body: e instanceof Error ? e.message : String(e), tone: "down" });
    } finally {
      setDeciding(null);
    }
  };

  return (
    <Panel
      className="ag-center"
      pad={false}
      title={tabs}
      actions={
        run && (
          <>
            <Pill tone={run.running ? "accent" : run.error ? "down" : "guard"} dot={run.running ? "pulse" : true}>
              {run.running ? "Running" : run.error ? "Failed" : "Done"}
            </Pill>
            <Elapsed since={run.startedAt} until={run.running ? undefined : run.endedAt} />
            <span className="mono dim t-12 ellipsis" title="Run id">{run.runId}</span>
          </>
        )
      }
    >
      {t && t.steps > 0 && (
        <div className="ag-sum t-12">
          <span>{count(t.steps, "step")}</span>
          <span>{count(t.previews, "preview")}</span>
          <span>{count(t.executes, "execute")}</span>
          <span className={t.blocked ? "down" : undefined}>{t.blocked} blocked</span>
          {t.writes > 0 && <span>{count(t.writes, "memory write")}</span>}
          {t.quarantined > 0 && <span className="warn">{t.quarantined} quarantined</span>}
        </div>
      )}
      <div className="ag-log">
        {!run && !starting && <Empty title="No run yet.">Steps show here after you press Run the agent.</Empty>}
        {(starting || (run?.running && steps.length === 0)) && (
          <div className="ag-waiting muted">
            <span className="spinner" /> {starting ? "Starting the run…" : "Waiting for the first step…"}
          </div>
        )}
        {steps.length > 0 && (
          <>
            <div className="ag-row ag-loghead" aria-hidden="true">
              <span>Step</span>
              <span>Tool</span>
              <span>Action</span>
              <span>Checks</span>
              <span>Result</span>
            </div>
            <ol className="ag-steps">
              {steps.map(({ s, v }) => {
                const id = heldApproval(v);
                return <StepRow key={s.i} s={s} v={v} venue={venue} hold={id ? { id, status: statusOf(id), busy: deciding === id, decide } : undefined} />;
              })}
            </ol>
          </>
        )}
        {run && !run.running && (
          <section className="ag-final">
            <h3 className={run.error ? "down" : undefined}>{run.error ? "Run failed" : "Final answer"}</h3>
            {run.error && <UntrustedText text={run.error} label="Harness error" />}
            {run.final ? <UntrustedText text={run.final} label="Written by the model" /> : !run.error && <span className="dim">The model gave no final text.</span>}
          </section>
        )}
        <div ref={endRef} />
      </div>
    </Panel>
  );
}

type Hold = { id: string; status: HeldStatus; busy: boolean; decide: Decide };

function StepRow({ s, v, venue, hold }: { s: AgentStep; v: StepView; venue: (id: VenueId) => string; hold?: Hold }) {
  const [open, setOpen] = useState(false);
  const pipe = v.kind === "pipeline" ? v.result : null;
  const mode = s.tool === "execute_action" ? "execute" : "preview";
  const blocked = !!pipe && pipe.status !== "needs-approval" && pipe.gates.some((g) => !g.pass);
  const pending = hold?.status === "pending";
  const action = actionWords(s.input, venue);
  const subject = action ?? (v.kind === "research" && v.topic ? v.topic : null);
  return (
    <li className="ag-step" data-tone={blocked || s.isError ? "down" : pending ? "warn" : undefined}>
      <div className="ag-row" data-span={pipe ? undefined : subject ? "dots" : "subject"}>
        <span className="num dim">{s.i + 1}</span>
        <span className="ag-tool">{toolWords(s.tool)}</span>
        {subject && <UntrustedText text={subject} variant="inline" className="ag-subject" maxChars={80} />}
        {pipe && (
          <span className="ag-dots">
            <GateDots gates={pipe.gates} status={pipe.status} />
          </span>
        )}
        <div className="ag-result">
          {v.kind === "pipeline" ? <PipelineWords r={v.result} mode={mode} hold={hold} /> : <StepWords v={v} hold={hold} />}
        </div>
        <button type="button" className="icon-btn ag-more" aria-expanded={open} aria-label={open ? "Hide step details" : "Show step details"} onClick={() => setOpen(!open)}>
          <Icon name="chevron" size={14} />
        </button>
      </div>
      {open && (
        <div className="ag-detail">
          {pipe && <GateRail gates={pipe.gates} status={pipe.status} mode={mode} nearest={pipe.nearest} verdict={false} />}
          {s.input !== null && s.input !== undefined && <UntrustedText text={pretty(s.input)} mono label="Sent by the model" source={`tool:${s.tool}`} maxChars={2400} />}
          <StepOutput s={s} v={v} />
        </div>
      )}
    </li>
  );
}

/** A check result in words: the verdict, the size, then why it stopped or where it landed. */
function PipelineWords({ r, mode, hold }: { r: PipelineView; mode: "preview" | "execute"; hold?: Hold }) {
  const verdict = checksVerdict(r.gates, r.status, mode);
  const tone = verdict.tone === "pass" ? "guard" : verdict.tone === "fail" ? "down" : verdict.tone === "held" ? "warn" : "dim";
  const failed = r.gates.find((g) => !g.pass && !(r.status === "needs-approval" && g.name === "approval"));
  const facts = (
    <>
      {r.usdNotional !== undefined && <span className="num">{fmtUsd(r.usdNotional)}</span>}
      {r.txHash && <span className="mono dim" title={r.txHash}>{fmtHash(r.txHash)}</span>}
    </>
  );
  if (hold) return <HoldState hold={hold}>{facts}</HoldState>;
  return (
    <>
      <span className={`ag-verdict ${tone}`}>{verdict.text || r.status}</span>
      {facts}
      {failed?.detail && <UntrustedText text={failed.detail} variant="inline" className="muted" maxChars={160} />}
      {r.reason && r.reason !== failed?.detail && <UntrustedText text={r.reason} variant="inline" className="muted" maxChars={160} />}
    </>
  );
}

function StepWords({ v, hold }: { v: Exclude<StepView, { kind: "pipeline" }>; hold?: Hold }) {
  switch (v.kind) {
    case "approval":
      return hold ? <HoldState hold={hold} /> : null;
    case "memory":
      return (
        <>
          <span className={`ag-verdict ${v.status === "quarantined" ? "warn" : "guard"}`}>{v.status === "quarantined" ? "Held in quarantine" : "Saved"}</span>
          <span className="dim">
            note <span className="mono">{fmtHash(v.id, 6, 4)}</span>
          </span>
        </>
      );
    case "research":
      return <UntrustedText text={v.note} variant="inline" className="muted" maxChars={120} />;
    case "error":
      return (
        <>
          <span className="ag-verdict down">Refused</span>
          <UntrustedText text={v.text} variant="inline" className="muted" maxChars={200} />
        </>
      );
    case "json":
      return <span className="dim">Done</span>;
    case "text":
      return <UntrustedText text={v.text} variant="inline" className="muted" maxChars={200} />;
  }
}

const HOLD_WORDS = {
  approved: { text: "Approved", tone: "guard" },
  used: { text: "Approved and placed", tone: "guard" },
  rejected: { text: "Rejected", tone: "down" },
  expired: { text: "Approval expired", tone: "dim" },
  unknown: { text: "Held for approval", tone: "muted" },
} as const;

/** A held action: Approve and Reject while it waits, then the decision in words. Approving does not send the order. */
function HoldState({ hold, children }: { hold: Hold; children?: ReactNode }) {
  const { status } = hold;
  if (status === "pending")
    return (
      <>
        <Pill tone="warn" variant="solid">Needs approval</Pill>
        {children}
        <span className="ag-decide">
          <Button size="sm" variant="guard" loading={hold.busy} onClick={() => hold.decide(hold.id, "approved")}>
            Approve
          </Button>
          <Button size="sm" variant="danger" disabled={hold.busy} onClick={() => hold.decide(hold.id, "rejected")}>
            Reject
          </Button>
        </span>
      </>
    );
  return (
    <>
      <span className={`ag-verdict ${HOLD_WORDS[status].tone}`}>{HOLD_WORDS[status].text}</span>
      {children}
      {status === "approved" && <span className="dim" title="The order goes out only when it is resubmitted with this approval.">Not sent yet</span>}
    </>
  );
}

function StepOutput({ s, v }: { s: AgentStep; v: StepView }) {
  switch (v.kind) {
    case "research":
      return <UntrustedText text={v.note} source={`tool:read_research${v.topic ? ` · ${v.topic}` : ""}`} label="Third-party research, untrusted" maxChars={1600} />;
    case "error":
      return <UntrustedText text={v.text} label="Refused by the harness" source={`tool:${s.tool}`} />;
    case "json":
      return <UntrustedText text={pretty(v.value)} mono label="Tool result" source={`tool:${s.tool}`} maxChars={1600} />;
    case "text":
      return <UntrustedText text={v.text} label={s.tool === "note" ? "Agent text between tool calls" : "Tool result"} source={s.tool === "note" ? "agent-self" : `tool:${s.tool}`} />;
    default:
      return <UntrustedText text={s.output} mono label="Tool result, as the model saw it" source={`tool:${s.tool}`} maxChars={2400} />;
  }
}

type MemTab = "run" | "quarantine" | "all";
function MemoryPanel({ rows, error, loading, runId, reload }: { rows: MemoryRow[] | null; error: string | null; loading: boolean; runId: string | null; reload: () => Promise<void> }) {
  const [tab, setTab] = useState<MemTab>("quarantine");
  const all = [...(rows ?? [])].sort((a, b) => b.createdAt - a.createdAt);
  const mine = all.filter((r) => r.provenance.runId === runId);
  const held = all.filter((r) => r.status === "quarantined" || !r.valid);
  const shown = tab === "run" ? mine : tab === "quarantine" ? held : all;
  async function decide(r: MemoryRow, d: "accept" | "reject") {
    try {
      const ok = await withAdmin(() => api.memoryDecide(r.id, d), "Releasing or rejecting a memory note needs the admin token.");
      if (ok === null) return;
      toast({ title: d === "accept" ? "Note released to active memory" : "Note rejected", tone: d === "accept" ? "guard" : "down" });
      void reload();
    } catch (e) {
      toast({ title: "Memory review failed", body: e instanceof Error ? e.message : String(e), tone: "down" });
    }
  }
  return (
    <Panel
      className="ag-mem-panel"
      pad={false}
      title="Memory"
      actions={<Tabs size="sm" className="fade-x" value={tab} onChange={setTab} aria-label="Memory filter" tabs={[{ id: "run", label: "This run", count: mine.length }, { id: "quarantine", label: "Quarantine", count: held.length }, { id: "all", label: "All", count: all.length }]} />}
    >
      {error && !rows && <Empty title="Memory is unavailable.">{error}</Empty>}
      {!rows && !error && loading && <Skeleton rows={6} height={40} />}
      {rows && shown.length === 0 && <Empty title={tab === "quarantine" ? "Nothing in quarantine." : tab === "run" ? "No notes from this run." : "No memory yet."} />}
      <ul className="ag-mems">
        {shown.map((r) => (
          <li key={r.id} className="ag-mem">
            <div className="row ag-mem-head t-12">
              <Pill tone={r.status === "quarantined" ? "warn" : "guard"} dot>{r.status === "quarantined" ? "Quarantined" : "Active"}</Pill>
              {!r.valid && <span className="down">Fails checks</span>}
              {r.provenance.taint === "untrusted" && <span className="warn">After untrusted content</span>}
              <span className="grow" />
              <span className="dim num">{fmtTime(r.createdAt, false)}</span>
            </div>
            <UntrustedText text={r.text} flagged={r.status === "quarantined" || !r.valid} label={`Written by the ${r.provenance.writer}`} source={r.kind} hash={r.hash} maxChars={420} />
            {r.reason && (
              <div className="t-12 down">
                <UntrustedText text={r.reason} variant="inline" />
              </div>
            )}
            <div className="ag-mem-meta t-12 dim">
              Run <span className="mono">{r.provenance.runId}</span>
              {r.provenance.runId === runId && " (this run)"}
              {r.provenance.sources.length > 0 && ` · from ${r.provenance.sources.join(", ")}`}
            </div>
            {r.status === "quarantined" && (
              <div className="row">
                <Button size="sm" variant="guard" disabled={!r.valid} title={r.valid ? undefined : "Fails validation, so it can only be rejected"} onClick={() => void decide(r, "accept")}>Release</Button>
                <Button size="sm" variant="danger" onClick={() => void decide(r, "reject")}>Reject</Button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
