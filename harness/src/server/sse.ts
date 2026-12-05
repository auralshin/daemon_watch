// Server-sent events: the open streams, the feed fan-out and the /api/stream handler.
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendFrame } from "./edge.ts";
import { feedSince, lastFeedId, onFeed } from "./feed.ts";
import { bigints, json } from "./http.ts";

type Client = { res: ServerResponse; ip: string };

export function createSse() {
  const clients = new Set<Client>();
  const frame = (event: string, data: unknown, id?: number) => `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data, bigints)}\n\n`;
  function broadcast(event: string, data: unknown) {
    const f = frame(event, data);
    for (const c of clients) sendFrame(clients, c, f);
  }
  onFeed((e) => {
    const f = frame("feed", e, e.id);
    for (const c of clients) sendFrame(clients, c, f);
  });

  function stream(req: IncomingMessage, res: ServerResponse, ip: string) {
    if (clients.size >= 300 || [...clients].filter((c) => c.ip === ip).length >= 10) return json(res, 429, { error: "too many streams" });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    const last = Number(req.headers["last-event-id"] ?? 0);
    // An id above the newest means the server restarted: replay from the start.
    const from = Number.isSafeInteger(last) && last >= 0 && last <= lastFeedId() ? last : 0;
    for (const e of feedSince(from)) res.write(frame("feed", e, e.id));
    const client = { res, ip };
    clients.add(client);
    const ping = setInterval(() => sendFrame(clients, client, ": ping\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      clients.delete(client);
    });
  }

  return { stream, broadcast, size: () => clients.size };
}
