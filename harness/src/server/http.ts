// HTTP plumbing for the server: typed errors, JSON and HTML replies, body parsing, the bearer check. No state.
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import { safeText } from "../security/secrets.ts";
import { isJsonType } from "./edge.ts";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export const bigints = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
export function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": "no-store" });
  res.end(JSON.stringify(body, bigints));
}

export async function readBody(req: IncomingMessage, max = 64_000): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, "body too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}
export async function readJson(req: IncomingMessage): Promise<unknown> {
  const body = await readBody(req);
  if (!body) return {};
  if (!isJsonType(req.headers["content-type"])) throw new HttpError(415, "send the body as application/json");
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, "body is not JSON");
  }
}
// The link carries its token in the URL, so the page must not leak it onward; it runs no script.
export function page(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(html);
}
export async function parse<T extends z.ZodType>(req: IncomingMessage, schema: T): Promise<z.infer<T>> {
  const r = schema.safeParse(await readJson(req));
  if (!r.success) throw new HttpError(400, r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

/** Constant-time check. An unset token never matches, so an empty header cannot pass an empty token. */
export function bearerOk(req: IncomingMessage, token: string): boolean {
  if (!token) return false;
  const got = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer /, ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Error text for a client: raw messages can echo an RPC URL with its key. */
export const publicError = (e: unknown) => safeText(e instanceof Error ? e.message : String(e), 300);
