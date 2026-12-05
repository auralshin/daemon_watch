// mandate -p: one task, no human at the keyboard, so held actions stay held. text: progress on stderr and the
// final answer on stdout. json: one JSON event per line on stdout and nothing else there.
import { colors, termSafe, toolLines } from "./render.ts";
import type { ChatSession, SessionEvent } from "./session.ts";

/** Exit codes: the outcome of the task. */
export const EXIT = { ok: 0, failed: 1, usage: 2, held: 3 } as const;
type Out = { write(s: string): unknown };

const bigints = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
export const jsonLine = (v: unknown) => `${JSON.stringify(v, bigints)}\n`;

export async function printMode(session: ChatSession, task: string, mode: "text" | "json", io: { out: Out; err: Out; color: boolean }): Promise<number> {
  const c = colors(io.color);
  const onEvent = (e: SessionEvent) => {
    if (mode === "json") return void io.out.write(jsonLine(e));
    if (e.type === "tool") io.err.write(`${toolLines(e, c).join("\n")}\n`);
    else if (e.type === "text") io.err.write(`${c.gray(termSafe(e.text))}\n`);
    else if (e.type === "held") io.err.write(`${c.yellow(`  held for a human (approval ${e.approvalId}): nothing was sent; run the task in the interactive session to approve it inline`)}\n`);
  };
  try {
    const r = await session.send(task, { onEvent });
    if (mode === "text") io.out.write(`${termSafe(r.final)}\n`);
    return r.failed ? EXIT.failed : r.held.length ? EXIT.held : EXIT.ok;
  } catch (e) {
    const message = termSafe(e instanceof Error ? e.message : String(e));
    if (mode === "json") io.out.write(jsonLine({ type: "error", message }));
    else io.err.write(`${c.red("error")} ${message}\n`);
    return EXIT.failed;
  }
}
