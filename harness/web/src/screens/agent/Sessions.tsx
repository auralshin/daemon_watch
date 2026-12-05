// Saved CLI sessions, read-only: the list from GET /api/sessions and one transcript from GET /api/sessions/:id.
// Everything in a session file is untrusted (the JSONL can be edited), so every string renders through UntrustedText.
import { useState, type ReactNode } from "react";
import { api } from "../../api/client.ts";
import { useApi } from "../../api/hooks.ts";
import type { SessionInfo } from "../../api/types.ts";
import { fmtDateTime } from "../../lib/format.ts";
import { Button, Empty, Panel, Skeleton, Table, UntrustedText, type Column } from "../../ui/index.ts";

/** `list` is polled by the screen, which also decides whether this tab exists at all. */
export function Sessions({ tabs, list }: { tabs: ReactNode; list: { data: SessionInfo[] | null; error: string | null } }) {
  const [open, setOpen] = useState<string | null>(null);
  const cols: Column<SessionInfo>[] = [
    { key: "title", header: "First message", className: "ag-sess-title", render: (s) => (s.title ? <UntrustedText text={s.title} variant="inline" maxChars={80} /> : <span className="dim">—</span>) },
    { key: "model", header: "Model", render: (s) => (s.model ? <UntrustedText text={s.model} variant="inline" maxChars={40} /> : <span className="dim">—</span>) },
    { key: "messages", header: "Messages", num: true, width: 90, render: (s) => s.messages },
    { key: "updated", header: "Updated", num: true, width: 170, render: (s) => fmtDateTime(s.updatedAt) },
  ];
  return (
    <Panel
      className="ag-center"
      pad={false}
      title={tabs}
      actions={
        open && (
          <Button size="sm" variant="ghost" onClick={() => setOpen(null)}>
            All sessions
          </Button>
        )
      }
    >
      {open ? (
        <Transcript id={open} />
      ) : !list.data && !list.error ? (
        <Skeleton rows={6} height={22} />
      ) : list.error && !list.data ? (
        <Empty title="Could not load saved sessions.">{list.error}</Empty>
      ) : (
        <Table
          columns={cols}
          rows={list.data ?? []}
          rowKey={(s) => s.id}
          onRowClick={(s) => setOpen(s.id)}
          empty={<Empty title="No saved sessions.">Conversations from the mandate command line are saved here.</Empty>}
        />
      )}
    </Panel>
  );
}

function Transcript({ id }: { id: string }) {
  const q = useApi((s) => api.session(id, s), [id]);
  if (q.error) return <Empty title="Could not open this session.">{q.error}</Empty>;
  const s = q.data;
  if (!s) return <Skeleton rows={6} height={40} />;
  return (
    <div className="ag-transcript">
      <div className="row t-12 dim ag-sess-meta">
        <span>
          Session <span className="mono">{s.id}</span>, read-only
        </span>
        {s.model && <UntrustedText text={`${s.provider ?? "?"} · ${s.model}`} variant="inline" />}
        <span className="grow" />
        <span className="num">
          {fmtDateTime(s.createdAt)} to {fmtDateTime(s.updatedAt)}
        </span>
      </div>
      <p className="dim t-12">Only your messages and the agent's final answers are saved. Tool output never is.</p>
      {s.turns.length === 0 && <Empty title="This session has no readable messages." />}
      <ol className="ag-turns">
        {s.turns.map((t, i) => (
          <li key={i}>
            <UntrustedText text={t.text} label={t.role === "user" ? "Operator, saved message" : "Agent, final answer"} source={t.role === "user" ? "session" : "agent-self"} maxChars={1600} />
          </li>
        ))}
      </ol>
    </div>
  );
}
