/** A relay in this process that answers requests, and can misbehave. */
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import type { FeedEvent } from "../../src/lib/nostrFeed/event.js";

interface Filter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  "#e"?: string[];
}

export class FakeRelay {
  events: unknown[] = [];
  /** Most events it gives for one filter, whatever was asked for. */
  pageCap = 500;
  /** Every request it got. */
  requests: { id: string; filters: Filter[] }[] = [];
  connections = 0;
  /** Instead of an answer. */
  onRequest: ((ws: WebSocket, id: string, filters: Filter[]) => boolean) | null = null;
  private live = new Map<WebSocket, { id: string; filters: Filter[] }[]>();

  private constructor(private server: WebSocketServer, readonly port: number) {}

  static async start(port = 0): Promise<FakeRelay> {
    const server = new WebSocketServer({ port, host: "127.0.0.1" });
    await new Promise((resolve) => server.once("listening", resolve));
    const relay = new FakeRelay(server, (server.address() as AddressInfo).port);
    relay.listen();
    return relay;
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  private listen(): void {
    this.server.on("connection", (ws) => {
      this.connections += 1;
      this.live.set(ws, []);
      ws.on("error", () => {});
      ws.on("close", () => this.live.delete(ws));
      ws.on("message", (data) => {
        const [type, id, ...filters] = JSON.parse(String(data)) as [string, string, ...Filter[]];
        if (type === "CLOSE") {
          this.live.set(ws, (this.live.get(ws) ?? []).filter((s) => s.id !== id));
          return;
        }
        if (type !== "REQ") return;
        this.requests.push({ id, filters });
        if (this.onRequest?.(ws, id, filters)) return;
        for (const filter of filters) {
          const found = (this.events as FeedEvent[])
            .filter((e) => matches(e, filter))
            .sort((a, b) => b.created_at - a.created_at)
            .slice(0, Math.min(filter.limit ?? Infinity, this.pageCap));
          for (const e of found) ws.send(JSON.stringify(["EVENT", id, e]));
        }
        ws.send(JSON.stringify(["EOSE", id]));
        this.live.get(ws)?.push({ id, filters });
      });
    });
  }

  /** Something new, to everybody who is subscribed to it. */
  publish(...events: unknown[]): void {
    this.events.push(...events);
    for (const [ws, subscriptions] of this.live) {
      for (const { id, filters } of subscriptions) {
        for (const e of events) {
          if (filters.some((f) => matches(e as FeedEvent, f))) ws.send(JSON.stringify(["EVENT", id, e]));
        }
      }
    }
  }

  send(text: string): void {
    for (const ws of this.live.keys()) ws.send(text);
  }

  dropAll(): void {
    for (const ws of this.live.keys()) ws.terminate();
  }

  async stop(): Promise<void> {
    this.dropAll();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

function matches(e: FeedEvent, f: Filter): boolean {
  return (
    (!f.ids || f.ids.includes(e.id)) && (!f.authors || f.authors.includes(e.pubkey)) &&
    (!f.kinds || f.kinds.includes(e.kind)) && (f.since === undefined || e.created_at >= f.since) &&
    (f.until === undefined || e.created_at <= f.until) &&
    (!f["#e"] || e.tags.some((t) => t[0] === "e" && f["#e"]!.includes(t[1])))
  );
}

/** Wait until something is true. Fails with what was waited for. */
export async function until(what: string, check: () => unknown, ms = 6_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`waited ${ms} ms for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
