/**
 * The multi-relay manager dials URLs that space creators registered, so the
 * connect path must not trust the registry:
 *  - the dial guard (checkDialTarget by default) runs before every external
 *    WebSocket is opened; a refusal opens nothing, is recorded on the relay
 *    row, and is retried with backoff (a DNS answer can change);
 *  - the socket and the NIP-11 request go to the addresses that guard vetted,
 *    never to a second DNS answer;
 *  - the NIP-11 document is fetched without following redirects and with a
 *    body cap;
 *  - a frame larger than MAX_EXTERNAL_FRAME_BYTES from an external relay
 *    closes the socket.
 * The own relay (config.relayUrl, operator-controlled) is exempt, as before.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer, type RequestListener } from "node:http";
import { WebSocketServer, type WebSocket as WsConn } from "ws";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceRelays } from "../../src/db/schema/relays.js";
import { config } from "../../src/config.js";
import {
  MAX_EXTERNAL_FRAME_BYTES,
  MAX_NIP11_BYTES,
  fetchRelayPubkey,
  startRelayIngester,
  type IngestSocket,
} from "../../src/workers/relayConnectionManager.js";

type Listener = (ev?: unknown) => void;
class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  closed = false;
  closeCode?: number;
  sent: string[] = [];
  private listeners: Record<string, Listener[]> = {};
  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }
  addEventListener(type: string, cb: Listener) {
    (this.listeners[type] ??= []).push(cb);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number) {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    for (const cb of this.listeners.close ?? []) cb();
  }
  simulateOpen() {
    for (const cb of this.listeners.open ?? []) cb();
  }
  simulateRaw(data: string) {
    for (const cb of this.listeners.message ?? []) cb({ data });
  }
}

const allowAll = async (url: string) => ({ ok: true, url });
let stopFn: (() => Promise<void>) | null = null;
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(cond: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await tick(10);
  }
  return false;
}

async function registerRelay(spaceId: string, relayUrl: string) {
  await db.insert(spaces).values({ id: spaceId, name: spaceId, hostRelay: relayUrl, createdAt: Date.now(), ingestionTier: "discovery" });
  await db.insert(spaceRelays).values({ relayUrl, spaceId, status: "approved", registeredBy: "creator" });
}

async function relayRow(url: string) {
  const [row] = await db.select().from(spaceRelays).where(eq(spaceRelays.relayUrl, url));
  return row;
}

beforeEach(() => {
  MockWebSocket.instances = [];
  process.env.INGEST_REFRESH_MS = "40";
  process.env.INGEST_RECONNECT_MS = "30";
});

/** Relays to close after a test, once the manager has let go of them. */
const running: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  await stopFn?.();
  stopFn = null;
  for (const relay of running.splice(0)) await relay.close();
  delete process.env.INGEST_REFRESH_MS;
  delete process.env.INGEST_RECONNECT_MS;
  delete process.env.INGEST_BREAKER_FAILURES;
  delete process.env.INGEST_LIST_MS;
});

type Options = Parameters<typeof startRelayIngester>[0];
/** With the real sockets and the real NIP-11 request. */
function startReal(opts?: Options) {
  const handle = startRelayIngester(opts);
  stopFn = handle.stop;
  return handle;
}
function start(opts?: Options) {
  return startReal({
    openSocket: (url) => new MockWebSocket(url) as unknown as IngestSocket,
    fetchPubkey: async () => "relaykey",
    ...opts,
  });
}

describe("dial guard", () => {
  it("runs before an external relay is dialled; a refusal opens no socket and is recorded, then retried", async () => {
    await registerRelay("spaceA", "wss://relay.evil.example");
    const guard = vi.fn(async (url: string) =>
      url.includes("evil") ? { ok: false, reason: "resolves to private address" } : { ok: true, url },
    );
    start({ dialGuard: guard });

    expect(await waitUntil(() => guard.mock.calls.length >= 1)).toBe(true);
    // Backoff retry: the guard is consulted again (a DNS answer can change).
    expect(await waitUntil(() => guard.mock.calls.length >= 2)).toBe(true);
    expect(MockWebSocket.instances.map((w) => w.url)).toEqual([config.relayUrl]);
    const row = await relayRow("wss://relay.evil.example");
    expect(row.lastError).toMatch(/dial refused.*private/);
    expect(row.errorCount).toBeGreaterThanOrEqual(1);
    // The own relay is never put through the guard.
    expect(guard.mock.calls.every(([u]) => u !== config.relayUrl)).toBe(true);
  });

  it("by default refuses a registered private literal without any DNS", async () => {
    await registerRelay("spaceA", "wss://10.0.0.1:7777");
    start();
    expect(await waitUntil(async () => (await relayRow("wss://10.0.0.1:7777"))?.lastError != null)).toBe(true);
    expect(MockWebSocket.instances.map((w) => w.url)).toEqual([config.relayUrl]);
  });

  it("dials an external relay the guard allows (regression)", async () => {
    await registerRelay("spaceA", "wss://relay.public.example");
    start({ dialGuard: allowAll });
    expect(await waitUntil(() => MockWebSocket.instances.some((w) => w.url === "wss://relay.public.example"))).toBe(true);
  });
});

/** An http server that also speaks WebSocket, on 127.0.0.1. */
async function localRelay(onRequest: RequestListener, onSocket: (s: WsConn) => void = () => {}) {
  const http = createServer(onRequest);
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", onSocket);
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  const { port } = http.address() as { port: number };
  return {
    port,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      http.closeAllConnections();
      await new Promise<void>((r) => wss.close(() => http.close(() => r())));
    },
  };
}
/** A name that exists in no DNS: reaching anything through it proves the
 *  vetted address was used. */
const HOST = "relay.pinned.invalid";
const LOOPBACK = [{ address: "127.0.0.1", family: 4 }];

describe("pinned addresses", () => {
  it("connects and reads NIP-11 at the vetted address, without asking DNS again", async () => {
    process.env.INGEST_RECONNECT_MS = "10000";
    const hosts: string[] = [];
    let asked!: (reqs: string[]) => void;
    const subscribed = new Promise<string[]>((r) => (asked = r));
    const relay = await localRelay(
      (req, res) => {
        hosts.push(req.headers.host ?? "");
        res.end(JSON.stringify({ pubkey: "k".repeat(64) }));
      },
      (socket) => {
        const reqs: string[] = [];
        socket.on("message", (raw) => {
          reqs.push(JSON.parse(String(raw))[1]);
          if (reqs.length === 2) asked(reqs);
        });
      },
    );
    try {
      const url = `ws://${HOST}:${relay.port}`;
      await registerRelay("spaceA", url);
      startReal({ dialGuard: async (u) => ({ ok: true, url: u, addresses: LOOPBACK }) });
      expect(await subscribed).toEqual(["ext-chat", "ext-meta"]);
      expect(hosts).toEqual([`${HOST}:${relay.port}`]);
    } finally {
      await stopFn?.();
      stopFn = null;
      await relay.close();
    }
  });

  it("opens nothing when the guard vetted no address", async () => {
    const connections = vi.fn();
    const relay = await localRelay((_req, res) => res.end("{}"), connections);
    try {
      // A name that does resolve, to prove it is not looked up.
      await registerRelay("spaceA", `ws://localhost:${relay.port}`);
      const guard = vi.fn(async (u: string) => ({ ok: true, url: u }));
      startReal({ dialGuard: guard });
      expect(await waitUntil(() => guard.mock.calls.length >= 2)).toBe(true); // it failed and was retried
      expect(connections).not.toHaveBeenCalled();
    } finally {
      await stopFn?.();
      stopFn = null;
      await relay.close();
    }
  });
});

describe("NIP-11 fetch", () => {
  const read = async (onRequest: RequestListener) => {
    const relay = await localRelay(onRequest);
    try {
      return await fetchRelayPubkey(`ws://${HOST}:${relay.port}`, LOOPBACK);
    } finally {
      await relay.close();
    }
  };

  it("does not follow redirects and ignores a 3xx", async () => {
    const paths: string[] = [];
    const key = await read((req, res) => {
      paths.push(req.url ?? "");
      if (req.url === "/") res.writeHead(302, { location: "/internal" }).end();
      else res.end(JSON.stringify({ pubkey: "k".repeat(64) }));
    });
    expect(key).toBeUndefined();
    expect(paths).toEqual(["/"]);
  });

  it("reads a normal document", async () => {
    const accepts: unknown[] = [];
    const key = await read((req, res) => {
      accepts.push(req.headers.accept);
      res.end(JSON.stringify({ pubkey: "k".repeat(64) }));
    });
    expect(key).toBe("k".repeat(64));
    expect(accepts).toEqual(["application/nostr+json"]);
  });

  it("answers nothing for a document that is not JSON, or has no key", async () => {
    expect(await read((_req, res) => res.end("<html>"))).toBeUndefined();
    expect(await read((_req, res) => res.end("null"))).toBeUndefined();
    expect(await read((_req, res) => res.end(JSON.stringify({ pubkey: 5 })))).toBeUndefined();
  });

  it("does not wait for good on a server that switches protocols", async () => {
    const http = createServer();
    http.on("upgrade", (_req, socket) => socket.destroy());
    http.on("connection", (socket) =>
      socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n")),
    );
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
    try {
      const { port } = http.address() as { port: number };
      expect(await fetchRelayPubkey(`ws://${HOST}:${port}`, LOOPBACK)).toBeUndefined();
    } finally {
      http.closeAllConnections();
      await new Promise<void>((r) => http.close(() => r()));
    }
  });

  it("gives up on a document over the byte cap", async () => {
    const big = JSON.stringify({ pubkey: "k".repeat(64), padding: "x".repeat(MAX_NIP11_BYTES) });
    expect(await read((_req, res) => res.end(big))).toBeUndefined();
  });
});

describe("oversized frames from an external relay", () => {
  /** A relay that sends one frame of `size` bytes to whoever connects. */
  async function sending(size: number) {
    process.env.INGEST_RECONNECT_MS = "10000";
    let closedWith: number | undefined;
    let answered = false;
    const relay = await localRelay(
      (_req, res) => res.end("{}"),
      (socket) => {
        socket.on("close", (code) => (closedWith = code));
        socket.on("message", () => (answered = true));
        const envelope = JSON.stringify(["NOTICE", ""]).length;
        socket.send(JSON.stringify(["NOTICE", "y".repeat(size - envelope)]));
      },
    );
    const url = `ws://127.0.0.1:${relay.port}`;
    await registerRelay("spaceA", url);
    startReal({ dialGuard: allowAll });
    return { relay, url, closedWith: () => closedWith, answered: () => answered };
  }

  it("closes the socket and records it", async () => {
    const r = await sending(MAX_EXTERNAL_FRAME_BYTES + 1);
    try {
      expect(await waitUntil(() => r.closedWith() !== undefined, 5000)).toBe(true);
      // The row is written after the socket is cut, so wait for it.
      expect(await waitUntil(async () => /frame over size cap/.test((await relayRow(r.url)).lastError ?? ""))).toBe(true);
    } finally {
      await stopFn?.();
      stopFn = null;
      await r.relay.close();
    }
  });

  type Filter = { kinds: number[]; "#h"?: string[]; "#d"?: string[]; since?: number };
  const end = (socket: WsConn, subId: string) => socket.send(JSON.stringify(["EOSE", subId]));
  const overCap = (socket: WsConn) => socket.send("x".repeat(MAX_EXTERNAL_FRAME_BYTES + 1));
  /** Asks for the list of a group whose name starts with "huge"? */
  const wantsHuge = (filter: Filter) => filter.kinds.includes(39002) && filter["#d"]!.some((id) => id.startsWith("huge"));

  /** A relay with these groups, which answers each request through `answer`.
   *  `asked` is what each of its connections asked for, in order, `chatSince`
   *  from when on each asked for the chat. */
  async function groupRelay(groups: string[], answer: (socket: WsConn, subId: string, filter: Filter) => void) {
    process.env.INGEST_RECONNECT_MS = "20";
    const asked: string[][] = [];
    const sockets: WsConn[] = [];
    const chatSince: number[] = [];
    const relay = await localRelay(
      (_req, res) => res.end("{}"),
      (socket) => {
        const mine: string[] = [];
        asked.push(mine);
        sockets.push(socket);
        socket.on("message", (raw) => {
          const [, subId, filter] = JSON.parse(String(raw)) as [string, string, Filter];
          mine.push(`${filter.kinds.join("+")} ${(filter["#d"] ?? filter["#h"])!.sort().join(",")}`);
          if (filter.since !== undefined) chatSince.push(filter.since);
          answer(socket, subId, filter);
        });
      },
    );
    running.push(relay);
    const url = `ws://127.0.0.1:${relay.port}`;
    for (const id of groups) await registerRelay(id, url);
    startReal({ dialGuard: allowAll });
    /** Has the newest connection asked for this last? */
    const settledOn = (request: string) => waitUntil(() => asked.at(-1)?.at(-1) === request, 5000);
    return { url, asked, sockets, chatSince, settledOn };
  }

  it("then asks for the member lists one by one, and leaves out only the one that is too long", async () => {
    const { asked, sockets, settledOn } = await groupRelay(["a", "huge", "z"], (socket, subId, filter) =>
      wantsHuge(filter) ? overCap(socket) : end(socket, subId),
    );
    // The lists of a normal size together: asked for last, and kept open.
    expect(await settledOn("39002 a,z")).toBe(true);
    await tick(100); // and it stays connected

    const [first, ...after] = asked;
    expect(first).toEqual(["9+7 a,huge,z", "39000+39002 a,huge,z"]);
    expect(after).toHaveLength(2); // cut off once more, by the long list
    const lists = after.flatMap((c) => c.filter((r) => r.startsWith("39002 ")));
    expect(lists.slice(0, -1).sort()).toEqual(["39002 a", "39002 huge", "39002 z"]);
    // The rest waits until the lists are through.
    expect(after.flat().slice(-3)).toEqual(["9+7 a,huge,z", "39000 a,huge,z", "39002 a,z"]);

    // Another list grows too long: the same again, without the one it knows.
    asked.length = 0;
    overCap(sockets.at(-1)!);
    expect(await settledOn("39002 a,z")).toBe(true);
    expect(asked.map((c) => c.filter((r) => r.startsWith("39002 ")).sort())).toEqual([["39002 a", "39002 a,z", "39002 z"]]);
  });

  it("does not hold long member lists against the relay, however many there are", async () => {
    process.env.INGEST_BREAKER_FAILURES = "3";
    const huge = ["huge1", "huge2", "huge3", "huge4"];
    const { url, asked, settledOn } = await groupRelay(["a", ...huge, "z"], (socket, subId, filter) =>
      wantsHuge(filter) ? overCap(socket) : end(socket, subId),
    );
    expect(await settledOn("39002 a,z")).toBe(true);
    // The first frame, before anybody knew what it was, then one per list.
    expect(asked).toHaveLength(1 + huge.length + 1);
    await vi.waitFor(async () => expect((await relayRow(url)).lastError).toMatch(/^member list of huge\d is over the size cap$/));
  });

  it("goes on with the next list when the relay refuses one", async () => {
    const { settledOn } = await groupRelay(["a", "huge", "no", "z"], (socket, subId, filter) => {
      if (wantsHuge(filter)) return overCap(socket);
      if (filter["#d"]?.join() === "no") return socket.send(JSON.stringify(["CLOSED", subId, "restricted: not for you"]));
      end(socket, subId);
    });
    expect(await settledOn("39002 a,no,z")).toBe(true);
  });

  it("leaves out a list that does not come in time, and goes on", async () => {
    process.env.INGEST_LIST_MS = "150";
    process.env.INGEST_BREAKER_FAILURES = "2";
    const { url, settledOn } = await groupRelay(["a", "huge", "never", "z"], (socket, subId, filter) => {
      if (wantsHuge(filter)) return overCap(socket);
      if (filter["#d"]?.join() !== "never") end(socket, subId);
    });
    expect(await settledOn("39002 a,z")).toBe(true);
    await db.update(spaceRelays).set({ lastError: null }).where(eq(spaceRelays.relayUrl, url));
    await tick(300); // and the time limit is over once the lists are through
    expect((await relayRow(url)).lastError).toBeNull();
  });

  it("does not take a chat message over the cap for somebody's member list", async () => {
    let messages = 2;
    const { asked, settledOn } = await groupRelay(["a", "z"], (socket, subId, filter) => {
      if (filter.kinds.includes(9) && messages > 0) {
        messages -= 1;
        return overCap(socket);
      }
      end(socket, subId);
    });
    // Cut off by each of the two, then all of it once more.
    expect(await waitUntil(() => messages === 0 && asked.length === 3, 5000)).toBe(true);
    expect(await settledOn("39002 a,z")).toBe(true);
  });

  it("does not move on in the chat because of a member list", async () => {
    const list = (id: string) => ({
      id: "f".repeat(64), pubkey: "f".repeat(64), kind: 39002, created_at: Math.floor(Date.now() / 1000), tags: [["d", id]], content: "", sig: "",
    });
    const { asked, sockets, chatSince } = await groupRelay(["a", "z"], (socket, subId, filter) => {
      if (filter.kinds.includes(39002)) socket.send(JSON.stringify(["EVENT", subId, list("a")]));
      end(socket, subId);
    });
    expect(await waitUntil(() => asked[0]?.length === 2, 5000)).toBe(true);
    await tick(100);
    sockets[0].terminate();
    expect(await waitUntil(() => chatSince.length === 2, 5000)).toBe(true);
    // Without any chat yet it still starts an hour back.
    expect(chatSince[1] - Math.floor(Date.now() / 1000)).toBeLessThan(-3500);
  });

  it("still pauses a relay that sends nothing but frames over the cap", async () => {
    process.env.INGEST_BREAKER_FAILURES = "3";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { asked } = await groupRelay(["a", "b"], (socket) => overCap(socket));
    expect(await waitUntil(() => warn.mock.calls.some(([line]) => /pausing relay .* 3 failed/.test(String(line))), 5000)).toBe(true);
    warn.mockRestore();
    // Each group's list was let off once, and nothing after that.
    expect(asked).toHaveLength(3 + 2);
  });

  it("pings, so a proxy does not take a quiet relay for a dead one", async () => {
    process.env.INGEST_PING_MS = "20";
    let pings = 0;
    const relay = await localRelay((_req, res) => res.end("{}"), (socket) => socket.on("ping", () => pings++));
    try {
      await registerRelay("spaceA", `ws://127.0.0.1:${relay.port}`);
      startReal({ dialGuard: allowAll });
      expect(await waitUntil(() => pings >= 2, 5000)).toBe(true);
    } finally {
      delete process.env.INGEST_PING_MS;
      await stopFn?.();
      stopFn = null;
      await relay.close();
    }
  });

  it("accepts a frame of exactly the cap", async () => {
    const r = await sending(MAX_EXTERNAL_FRAME_BYTES);
    try {
      expect(await waitUntil(r.answered, 5000)).toBe(true); // it went on to subscribe
      await tick(50);
      expect(r.closedWith()).toBeUndefined();
      expect((await relayRow(r.url)).lastError).toBeNull();
    } finally {
      await stopFn?.();
      stopFn = null;
      await r.relay.close();
    }
  });
});
