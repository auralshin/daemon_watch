// Conversations as append-only JSONL, one file per session: a header, then user messages and final answers.
// Tool output never reaches disk, so it can never replay. Lines that fail to parse (a torn write, an edit) are skipped.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { wallClock, type Clock } from "../core/types.ts";
import { oneLine, withoutInvisible } from "../security/sanitize.ts";
import type { HistoryTurn } from "./history.ts";

const ID = /^[0-9a-f]{12}$/;
const MAX_TEXT = 20_000;
const Header = z.object({ type: z.literal("session"), id: z.string().regex(ID), createdAt: z.number(), provider: z.string().max(20).optional(), model: z.string().max(100).optional() });
const Message = z.object({ type: z.literal("message"), role: z.enum(["user", "assistant"]), text: z.string().max(MAX_TEXT), at: z.number() });

export type SessionMeta = { provider?: string; model?: string };
export type SavedSession = SessionMeta & { id: string; createdAt: number; updatedAt: number; turns: HistoryTurn[] };
export type SessionInfo = Omit<SavedSession, "turns"> & { messages: number; title: string };
export type SessionStore = ReturnType<typeof sessionStore>;

export function sessionStore(dir: string, clock: Clock = wallClock) {
  const file = (id: string) => {
    if (!ID.test(id)) throw new Error("not a session id");
    return join(dir, `${id}.jsonl`);
  };
  const line = (id: string, rec: unknown) => appendFileSync(file(id), `${JSON.stringify(rec)}\n`, { mode: 0o600 });

  function load(id: string): SavedSession {
    const f = file(id);
    let raw: string;
    try {
      raw = readFileSync(f, "utf8");
    } catch {
      throw new Error(`no saved session ${id}`);
    }
    let head: z.infer<typeof Header> | undefined;
    const turns: HistoryTurn[] = [];
    let updatedAt = 0;
    for (const l of raw.split("\n")) {
      let rec: unknown;
      try {
        rec = JSON.parse(l);
      } catch {
        continue;
      }
      if (!head) {
        const h = Header.safeParse(rec);
        if (h.success && h.data.id === id) head = h.data;
        continue;
      }
      const m = Message.safeParse(rec);
      if (!m.success) continue;
      turns.push({ role: m.data.role, text: m.data.text });
      updatedAt = m.data.at;
    }
    if (!head) throw new Error(`session ${id} has no readable header`);
    return { id, createdAt: head.createdAt, updatedAt: Math.max(updatedAt, head.createdAt), provider: head.provider, model: head.model, turns };
  }

  return {
    newId: () => randomBytes(6).toString("hex"),
    /** The first append writes the header. */
    append(id: string, turn: HistoryTurn, meta: SessionMeta = {}) {
      const f = file(id);
      if (!existsSync(f)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        line(id, { type: "session", id, createdAt: clock.now(), ...meta });
      }
      line(id, { type: "message", role: turn.role, text: withoutInvisible(turn.text).slice(0, MAX_TEXT), at: clock.now() });
    },
    load,
    /** Newest first; unreadable files are left out. */
    list(): SessionInfo[] {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return [];
      }
      return names
        .flatMap((n) => {
          const id = n.replace(/\.jsonl$/, "");
          if (!ID.test(id) || n !== `${id}.jsonl`) return [];
          try {
            const { turns, ...s } = load(id);
            return [{ ...s, messages: turns.length, title: oneLine(turns.find((t) => t.role === "user")?.text ?? "").slice(0, 80) }];
          } catch {
            return [];
          }
        })
        .sort((a, b) => b.updatedAt - a.updatedAt);
    },
  };
}
