import type { ReactNode } from "react";
import { useAppState, useApprovals, usePortfolio } from "../../api/hooks.ts";
import { parseChannels } from "../../api/parse.ts";
import type { AppState, MandateView, Portfolio, VenueInfo } from "../../api/types.ts";
import { fmtAge, fmtBps, fmtDateTime, fmtHash, fmtHf, fmtLev, fmtNum, fmtPct, fmtRatio, fmtUsd, isAddress } from "../../lib/format.ts";
import { Button, CopyButton, Empty, Meter, Panel, Pill, Skeleton, Table, UntrustedText, type Column } from "../../ui/index.ts";
import { SOURCE_NAME, checkNames, ensRecords, ensStatus, floorState, hashCheck, integrityRows, integritySummary, limitGroups, parseAgentContext, parseHash, safeToCopy, signerView, type EnsRecord, type HashCheck, type IntegrityRow, type LimitRow, type Mark } from "./model.ts";
import { ApprovalsPanel, MemoryPanel, OperatorPanel, Waiting } from "./panels.tsx";
import { cap, useNow } from "./shared.tsx";
import "./mandate.css";

export default function MandateScreen() {
  const { data: state, error, refresh } = useAppState();
  const { data: pf } = usePortfolio();
  const approvals = useApprovals();
  if (!state && error)
    return (
      <div className="screen-pad screen-capped">
        <Panel title="Mandate" glow="down">
          <Empty title="Cannot reach the harness API.">
            <span className="md-errtext">{error}</span>
            <Button size="sm" onClick={() => void refresh()}>
              Retry
            </Button>
          </Empty>
        </Panel>
      </div>
    );
  if (!state)
    return (
      <div className="screen-pad screen-capped">
        <div className="md-grid">
          {["s12", "s8", "s4"].map((s, i) => (
            <Panel key={s} className={s}>
              <Skeleton rows={i === 0 ? 2 : 6} />
            </Panel>
          ))}
        </div>
      </div>
    );
  const m = state.mandate;
  const check = hashCheck({ file: m.mandateHash, chain: m.onchainHash, chainError: m.onchainError, ens: state.ens.records?.["harness.mandate.hash"], ensError: state.ens.error });
  return (
    <div className="screen-pad screen-capped md">
      <div className="md-grid">
        <ApprovalsPanel q={approvals} adminEnabled={state.adminEnabled} />
        <MandateHeader m={m} check={check} waiting={<Waiting q={approvals} channels={parseChannels(state.notify)} />} />
        <LimitsPanel m={m} pf={pf} venues={state.venues} />
        <IntegrityPanel check={check} ens={state.ens} />
        <OperatorPanel state={state} />
        <MemoryPanel adminEnabled={state.adminEnabled} />
      </div>
    </div>
  );
}

const VERDICT_TONE = { agree: "guard", conflict: "down", incomplete: "warn" } as const;

function MandateHeader({ m, check, waiting }: { m: MandateView; check: HashCheck; waiting: ReactNode }) {
  const now = useNow(60_000);
  const left = Date.parse(m.expires) - now;
  return (
    <Panel className="s12" pad={false}>
      <div className="md-head">
        <div className="md-head-id">
          <span className="t-16">{m.mandate_id}</span>
          <span className="muted">version {m.version}</span>
          {m.status === "active" ? (
            <Pill tone="guard" dot>
              Active
            </Pill>
          ) : (
            <Pill tone={m.status === "paused" ? "down" : "warn"} variant="solid">
              {cap(m.status)}
            </Pill>
          )}
        </div>
        <dl className="md-facts">
          <Fact label="Agent">{m.agent_id}</Fact>
          <Fact label="Approved by">{m.approved_by.join(", ")}</Fact>
          <Fact label="Expires">
            <span className={`num ${left <= 0 ? "down" : left < 7 * 86_400_000 ? "warn" : ""}`}>{fmtDateTime(m.expires)}</span>
            <span className="dim">{left > 0 ? `in ${fmtAge(left)}` : "expired"}</span>
          </Fact>
          <Fact label="Mandate hash">
            <span className="mono" title={m.mandateHash}>
              {fmtHash(m.mandateHash)}
            </span>
            <CopyButton value={m.mandateHash} label="Copy mandate hash" />
          </Fact>
          <Fact label="Signature">
            <Signer m={m} />
          </Fact>
          <Fact label="Integrity">
            <span className={VERDICT_TONE[check.verdict]}>{integritySummary(check)}</span>
          </Fact>
          <Fact label="Approvals">{waiting}</Fact>
        </dl>
      </div>
    </Panel>
  );
}

/** The owner's EIP-712 signature over this file (mandate.sig.json), as the server verified it. */
function Signer({ m }: { m: MandateView }) {
  const v = signerView(m.signature, m.owner);
  return (
    <span className="md-signer" title={v.chainId !== undefined ? `Chain ${v.chainId} · account ${v.account}` : undefined}>
      <span className={v.tone === "neutral" ? "muted" : v.tone}>{cap(v.word)}</span>
      {v.signer && (
        <>
          <span className="mono" title={v.signer}>
            {fmtHash(v.signer, 6, 4)}
          </span>
          <CopyButton value={v.signer} label="Copy signer address" />
        </>
      )}
      {v.reason && <UntrustedText text={v.reason} variant="inline" className="dim" maxChars={140} />}
    </span>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="md-fact">
      <dt className="label">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const MARK_TONE: Record<Mark, string> = { Match: "guard", Different: "down", "Not set": "warn", Unreadable: "warn", "Not compared": "dim" };
const SOURCE_SUB = { file: "mandate.json", chain: "MandateRegistry contract", ens: "ENS text record harness.mandate.hash" } as const;

function IntegrityPanel({ check, ens }: { check: HashCheck; ens: AppState["ens"] }) {
  const ctx = parseAgentContext(ens.records?.["agent-context"]);
  const ensHash = check.sources.ens.hash;
  const cols: Column<IntegrityRow>[] = [
    { key: "source", header: "Source", render: (r) => <span title={SOURCE_SUB[r.source]}>{SOURCE_NAME[r.source]}</span> },
    {
      key: "hash",
      header: "Hash",
      render: (r) =>
        r.hash ? (
          <span className="md-hash">
            <span className="mono" title={r.hash}>
              {fmtHash(r.hash)}
            </span>
            <CopyButton value={r.hash} label={`Copy the hash from the ${SOURCE_NAME[r.source].toLowerCase()}`} />
          </span>
        ) : (
          <span className="dim md-errtext">{r.mark === "Not set" ? "—" : r.problem}</span>
        ),
    },
    { key: "mark", header: "Result", render: (r) => <span className={MARK_TONE[r.mark]}>{r.mark}</span> },
  ];
  return (
    <Panel className="s4" title="Mandate integrity" glow={check.verdict === "conflict" ? "down" : undefined} pad={false}>
      <p className={`md-verdict ${VERDICT_TONE[check.verdict]}`}>{integritySummary(check)}</p>
      <Table columns={cols} rows={integrityRows(check)} rowKey={(r) => r.source} rowTone={(r) => (r.mark === "Different" ? "down" : undefined)} />
      <p className="md-line t-12 muted">
        The agent context published on ENS{" "}
        {!ctx.ok ? (
          <span className="warn">is {ctx.reason}</span>
        ) : !ctx.mandateHash || !ensHash ? (
          <span className="warn">has no valid hash to compare</span>
        ) : ctx.mandateHash === ensHash ? (
          <span className="guard">names the same hash</span>
        ) : (
          <span className="down">names a different hash</span>
        )}
        .
      </p>
      <EnsRecords ens={ens} />
    </Panel>
  );
}

function EnsRecords({ ens }: { ens: AppState["ens"] }) {
  const rows = ensRecords(ens.records);
  const status = ensStatus(ens.records?.["harness.status"]);
  const cols: Column<EnsRecord>[] = [
    { key: "key", header: "Record", width: "1%", render: (r) => <span className="mono">{r.key}</span> },
    { key: "value", header: "Value", render: (r) => (r.key === "agent-context" ? <AgentContext raw={r.value} /> : <EnsValue value={r.value} source={r.key} />) },
    { key: "copy", header: "", align: "right", width: "1%", render: (r) => r.value && <CopyButton value={r.value} label={`Copy ${r.key}`} /> },
  ];
  return (
    <details className="md-ens" open={!!ens.error || undefined}>
      <summary>
        ENS records <span className="dim num">{rows.length}</span>
        {status && <span className={status === "active" ? "muted" : status === "paused" ? "down" : "warn"}> · status {status}</span>}
      </summary>
      <div className="md-ens-name">
        <span className="mono">{ens.name}</span>
        <CopyButton value={ens.name} label="Copy ENS name" />
      </div>
      {ens.error ? (
        <p className="md-line t-12">
          <span className="down">Could not read the records.</span> <span className="md-errtext muted">{ens.error}</span>
        </p>
      ) : (
        <Table className="md-wrap" columns={cols} rows={rows} rowKey={(r) => r.key} empty={<Empty title="No records yet.">The harness writes them on its next ENS sync.</Empty>} />
      )}
      <p className="md-line dim t-12">ENS mirrors the on-chain registry. Treat every value here as untrusted text until it matches the chain.</p>
    </details>
  );
}

/** A clean hash or address is shortened; any other value is shown in full so a hidden character cannot be cut away. */
function EnsValue({ value, source }: { value: string; source: string }) {
  if (value === "") return <span className="dim">Not set</span>;
  if (parseHash(value) || isAddress(value))
    return (
      <span className="mono" title={value}>
        {fmtHash(value)}
      </span>
    );
  const mono = /0x[0-9a-fA-F]{40}/.test(value) ? "mono" : undefined;
  // Records are ASCII by design; anything else gets the full reveal (count badge, decoded tag text).
  return safeToCopy(value) ? <UntrustedText text={value} variant="inline" className={mono} maxChars={400} /> : <UntrustedText text={value} maxChars={400} label="Untrusted · ENS record" source={source} />;
}

function AgentContext({ raw }: { raw: string }) {
  const ctx = parseAgentContext(raw);
  if (!ctx.ok)
    return (
      <span className="col md-ctx-bad">
        <span className="warn">Agent context (ENSIP-26) is {ctx.reason}</span>
        {raw && <EnsValue value={raw} source="agent-context" />}
      </span>
    );
  return (
    <span className="md-ctx">
      {ctx.fields.map(([k, v]) => (
        <span key={k} className="md-ctx-row">
          <span className="dim mono">{k}</span>
          <EnsValue value={v} source={`agent-context.${k}`} />
        </span>
      ))}
    </span>
  );
}

function fmtUnit(v: number, unit: LimitRow["unit"]): string {
  switch (unit) {
    case "usd":
      return fmtUsd(v, { compact: true });
    case "pct":
      return fmtPct(v, { dp: 2 });
    case "x":
      return fmtLev(v, 2);
    case "count":
      return fmtNum(v, 0);
    case "bps":
      return fmtBps(v);
    case "hf":
      return fmtHf(v);
    case "share":
      return fmtRatio(v, 0);
  }
}

function LimitsPanel({ m, pf, venues }: { m: MandateView; pf: Portfolio | null; venues: readonly VenueInfo[] }) {
  return (
    <Panel className="s8" title="Limits" actions={<span className="dim t-12 ellipsis">The grey words after a limit say where it is enforced</span>}>
      <div className="md-limits">
        {limitGroups(m, pf, venues).map((g) => (
          <section key={g.id} className="md-lgroup">
            <header>
              <h3 className="md-h">{g.title}</h3>
              <span className="dim t-12">{cap(g.scope.join(", "))}</span>
            </header>
            {g.rows.map((r) => (
              <LimitRowView key={r.id} r={r} />
            ))}
          </section>
        ))}
      </div>
    </Panel>
  );
}

const FLOOR_TONE = { unknown: "dim", breach: "down", near: "warn", ok: "" } as const;

function LimitRowView({ r }: { r: LimitRow }) {
  const at = checkNames(r.enforcedAt);
  if (r.kind === "meter") return <Meter label={r.label} value={r.used} max={r.max} format={(v) => fmtUnit(v, r.unit)} enforcedAt={at} />;
  const st = r.kind === "floor" ? floorState(r.current, r.floor) : null;
  return (
    <div className="md-lrow">
      <span className="meter-label">
        {r.label}
        <span className="meter-enf">{at.join(" · ")}</span>
      </span>
      <span className="num md-lrow-read">
        {r.kind === "cap" ? (
          fmtUnit(r.value, r.unit)
        ) : r.kind === "unknown" ? (
          <>
            <span className="dim">{cap(r.why)} ·</span> cap {fmtUnit(r.max, r.unit)}
          </>
        ) : (
          <>
            <span className={FLOOR_TONE[st!]}>{r.current === null ? "No reading" : r.current === Infinity ? "∞" : fmtUnit(r.current, r.unit)}</span> <span className="dim">minimum {fmtUnit(r.floor, r.unit)}</span>
          </>
        )}
      </span>
      {st === "breach" && (
        <Pill tone="down" variant="solid">
          Below minimum
        </Pill>
      )}
      {st === "near" && <span className="warn t-12">Near the minimum</span>}
    </div>
  );
}
