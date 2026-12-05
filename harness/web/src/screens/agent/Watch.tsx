// Watch mode: deterministic triggers polled in code, the daily model-run and action budget, and start/stop (admin token).
import { useEffect, useState } from "react";
import { ApiError, api } from "../../api/client.ts";
import { useApi } from "../../api/hooks.ts";
import type { TriggerStatus, WatchStatus } from "../../api/types.ts";
import { fmtAge, fmtSince, fmtTime } from "../../lib/format.ts";
import { Button, Empty, Meter, Panel, Pill, UntrustedText, toast, withAdmin, type Tone } from "../../ui/index.ts";
import { budgetLeft, triggerState, triggerValue, type TriggerState } from "./watch.ts";

const STATE: Record<TriggerState, { tone: Tone; text: string }> = {
  error: { tone: "down", text: "Error" },
  firing: { tone: "warn", text: "Firing" },
  cooling: { tone: "neutral", text: "Cooling down" },
  ok: { tone: "guard", text: "OK" },
};

/** Drawn only when the server has watch mode configured. */
export function WatchPanel() {
  // Not configured (null, or a 404 from an older server): stop polling and draw nothing.
  const [off, setOff] = useState(false);
  const q = useApi(
    async (s) => {
      const w = await api.watch(s).catch((e: unknown) => (e instanceof ApiError && e.status === 404 ? null : Promise.reject(e)));
      if (!w) setOff(true);
      return w;
    },
    [],
    { intervalMs: 5000, enabled: !off },
  );
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (off) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [off]);
  const w = q.data;
  if (off || (!w && !q.error)) return null;
  const toggle = async (running: boolean) => {
    setBusy(true);
    try {
      const r = await withAdmin(() => api.watchRun(running), "Starting or stopping watch mode needs the admin token.");
      if (r !== null) toast({ title: running ? "Watch mode started" : "Watch mode stopped", tone: running ? "guard" : "warn" });
      void q.reload();
    } catch (e) {
      toast({ title: "Watch mode change failed", body: e instanceof Error ? e.message : String(e), tone: "down" });
    } finally {
      setBusy(false);
    }
  };
  const firing = w?.triggers.some((t) => triggerState(t, now) !== "ok" && triggerState(t, now) !== "cooling");
  return (
    <Panel
      className="ag-watch"
      title="Watch mode"
      glow={w?.running && firing ? "down" : undefined}
      stale={q.error && w ? "refresh failed" : null}
      actions={
        w && (
          <>
            <Pill tone={w.running ? "guard" : "neutral"} dot={w.running ? "pulse" : true}>{w.busy ? "Checking" : w.running ? "Running" : "Stopped"}</Pill>
            <Button size="sm" variant={w.running ? "danger" : "guard"} loading={busy} onClick={() => void toggle(!w.running)}>
              {w.running ? "Stop watching" : "Start watching"}
            </Button>
          </>
        )
      }
    >
      {w ? <WatchBody w={w} now={now} /> : <Empty title="Watch status is unavailable.">{q.error}</Empty>}
    </Panel>
  );
}

function WatchBody({ w, now }: { w: WatchStatus; now: number }) {
  const b = w.budget;
  return (
    <div className="col ag-watch-body">
      <div className="t-12 dim">
        {w.lastTickAt === null ? "Not checked yet" : `Checked ${fmtSince(now, w.lastTickAt)} ago`}
        {w.intervalMs > 0 && `, every ${fmtAge(w.intervalMs)}`}. The agent runs only when a trigger fires.
      </div>
      {w.lastError && <UntrustedText text={w.lastError} label="Watch error" variant="block" maxChars={300} />}
      <Meter compact label={`Model runs today, ${budgetLeft(b.llmRuns)} left`} value={b.llmRuns.used} max={b.llmRuns.limit} format={(v) => String(v)} />
      <Meter compact label={`Actions today, ${budgetLeft(b.actions)} left`} value={b.actions.used} max={b.actions.limit} format={(v) => String(v)} />
      {b.error && (
        <div className="t-12 down">
          Budget fails closed: <UntrustedText text={b.error} variant="inline" />
        </div>
      )}
      {w.triggers.length === 0 ? (
        <span className="dim t-12">No triggers configured.</span>
      ) : (
        <ul className="ag-triggers">
          {w.triggers.map((t) => (
            <TriggerRow key={t.id} t={t} now={now} />
          ))}
        </ul>
      )}
      {w.lastRun && (
        <div className="t-12 ag-watch-run">
          <span className="dim">Last run</span> <span className="num">{fmtTime(w.lastRun.at, false)}</span>
          <span className={w.lastRun.ok ? "guard" : "down"}>{w.lastRun.ok ? "OK" : "Failed"}</span>
          {w.lastRun.triggers.length > 0 && <UntrustedText text={w.lastRun.triggers.join(", ")} variant="inline" className="mono" />}
          {w.lastRun.error && <UntrustedText text={w.lastRun.error} variant="inline" />}
        </div>
      )}
    </div>
  );
}

function TriggerRow({ t, now }: { t: TriggerStatus; now: number }) {
  const st = triggerState(t, now);
  return (
    <li className="ag-trigger">
      <div className="row">
        <UntrustedText text={t.id} variant="inline" className="mono ag-trigger-id" />
        <span className="dim t-12">{t.kind}</span>
        <span className="grow" />
        <span className="num">{triggerValue(t.kind, t.value)}</span>
        <Pill tone={STATE[st].tone} dot={st === "firing" ? "pulse" : true}>{STATE[st].text}</Pill>
      </div>
      {st === "cooling" && t.cooldownUntil !== null && <span className="t-12 dim">Cooldown: {fmtAge(t.cooldownUntil - now)} left</span>}
      {t.error && <UntrustedText text={t.error} variant="inline" className="t-12 down" />}
    </li>
  );
}
