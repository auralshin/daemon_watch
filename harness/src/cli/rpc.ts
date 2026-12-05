// mandate rpc: JSON lines over stdin/stdout for non-Node integrations. Requests are {id, method, params}; replies are
// {id, result} or {id, error}; a running prompt streams {id, event}. Held actions wait for an explicit approve call.
import { createInterface } from "node:readline";
import { isExpired } from "../core/mandate.ts";
import { jsonLine } from "./print.ts";
import type { Host } from "../host/host.ts";
import type { ChatSession } from "./session.ts";

type Out = { write(s: string): unknown };
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function sessionState(host: Host, session: ChatSession) {
  return {
    provider: session.provider,
    model: session.model,
    env: host.config.env,
    mandate: { id: host.mandate.mandate_id, version: host.mandate.version, hash: host.mandateHash, expires: host.mandate.expires, status: isExpired(host.mandate, host.context.clock.now()) ? "expired" : host.paused.value ? "paused" : "active" },
    venues: host.venues,
    paused: host.paused.value,
  };
}

export async function rpcMode(host: Host, session: ChatSession, io: { input: NodeJS.ReadableStream; out: Out }): Promise<void> {
  const send = (v: unknown) => io.out.write(jsonLine(v));
  const waiting = new Map<string, (yes: boolean) => void>();
  let running: { ac: AbortController; done: Promise<unknown> } | undefined;

  for await (const line of createInterface({ input: io.input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let req: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
    try {
      req = JSON.parse(line);
    } catch {
      send({ id: null, error: "request is not JSON" });
      continue;
    }
    const id = typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
    const p = req.params && typeof req.params === "object" ? req.params : {};
    if (req.method === "prompt") {
      const text = p.text;
      if (running) send({ id, error: "a prompt is already running; abort it first" });
      else if (typeof text !== "string" || !text.trim()) send({ id, error: "params.text must be a non-empty string" });
      else {
        const ac = new AbortController();
        const done = session
          .send(text, {
            signal: ac.signal,
            onEvent: (event) => send({ id, event }),
            approve: ({ approvalId }) => new Promise<boolean>((res) => {
              waiting.set(approvalId, res);
              ac.signal.addEventListener("abort", () => res(false), { once: true });
            }),
          })
          .then((result) => send({ id, result }), (e) => send({ id, error: msg(e) }))
          .finally(() => {
            for (const res of waiting.values()) res(false);
            waiting.clear();
            running = undefined;
          });
        running = { ac, done };
      }
    } else if (req.method === "abort") {
      running?.ac.abort();
      send({ id, result: { aborted: !!running } });
    } else if (req.method === "approve") {
      const res = typeof p.approvalId === "string" ? waiting.get(p.approvalId) : undefined;
      if (!res) send({ id, error: "no held action with that approvalId is waiting" });
      else {
        waiting.delete(p.approvalId as string);
        res(p.approved === true);
        send({ id, result: { approvalId: p.approvalId, approved: p.approved === true } });
      }
    } else if (req.method === "state") send({ id, result: sessionState(host, session) });
    else send({ id, error: `unknown method; use prompt, abort, approve or state` });
  }
  if (running) {
    running.ac.abort();
    await running.done;
  }
}
