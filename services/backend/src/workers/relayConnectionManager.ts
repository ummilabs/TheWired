import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { WebSocket } from "ws";
import { config } from "../config.js";
import { db } from "../db/connection.js";
import { spaceRelays } from "../db/schema/relays.js";
import { spaces } from "../db/schema/spaces.js";
import { getRedis } from "../lib/redis.js";
import { and, eq, ne, sql } from "drizzle-orm";
import { finalizeEvent, getPublicKey, nip19 } from "nostr-tools";
import { hexToBytes } from "@noble/hashes/utils";
import { processEvent, type NostrEvent } from "./ingestHandlers.js";
import { checkDialTarget, pinnedLookup, type RelayUrlCheck, type VettedAddress } from "../lib/relayUrlGuard.js";
import {
  ingestOwnRelayAuthenticated,
  ingestRelayConnects,
  ingestRelayReconnects,
  ingestRelaysConfigured,
  ingestRelaysConnected,
  type RelayScope,
} from "../lib/metrics/index.js";

/**
 * Multi-relay ingestion manager (Decentralized Spaces, M3).
 *
 * Maintains one outbound WebSocket per distinct relay:
 *  - our own platform relay (config.relayUrl) — subscribed to ALL kinds exactly
 *    as the single-relay ingester always was (behavior-preserving: when no
 *    external relays are registered this is the *only* connection and acts
 *    identically to before);
 *  - each external relay listed in `app.space_relays` (status=approved, for a
 *    space whose ingestion_tier <> 'none') — subscribed ONLY to the chat +
 *    metadata of the spaces registered to it (collapsed into one connection).
 *
 * Trust: external connections carry an `allowedSpaceIds` set so a relay can only
 * affect spaces registered to it, and global kinds (profiles/music/zaps) and
 * app.space_members writes are accepted from the own relay only (ingestHandlers).
 * The connection itself is bounded: it is opened only to an address the dial
 * guard vetted, every frame counts against a rate cap and has a size cap, and
 * a relay that keeps failing or misbehaving is paused (scheduleReconnect).
 *
 * Only one backend may run this at a time: start it through
 * startSingleIngester (ingesterLock.ts).
 */

const RECONNECT_MAX_MS = 60_000;

/** WebSocket.OPEN */
const WS_OPEN = 1;

/** Largest frame accepted from an EXTERNAL relay: 128 KiB, the largest message
 *  our own relay software takes in, plus room for the subscription id it adds
 *  when it passes an event on. Without that room, an event a relay just barely
 *  accepted would cut the ingester off. Enforced by the socket from the length
 *  in the frame header, before the payload is buffered. The own relay is
 *  exempt, like the rate cap. */
export const MAX_EXTERNAL_FRAME_BYTES = 128 * 1024 + 256;

/** Largest NIP-11 document read from an external relay. */
export const MAX_NIP11_BYTES = 1024 * 1024;

const CONNECT_TIMEOUT_MS = 10_000;
const NIP11_TIMEOUT_MS = 5_000;
/** How long stop() waits for events already being handled. */
const STOP_DRAIN_MS = 5_000;

/** The part of a WebSocket the manager uses; tests pass a fake. */
export interface IngestSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  ping?(): void;
  addEventListener(type: "open" | "close", cb: () => void): void;
  addEventListener(type: "message", cb: (ev: { data: unknown }) => void): void;
  addEventListener(type: "error", cb: (ev: { error?: unknown }) => void): void;
}

/** What an external relay's socket is limited to; null for the own relay. */
export interface ExternalDial {
  /** Where the socket may go: what the dial guard vetted. */
  addresses: readonly VettedAddress[];
}

/** Open a socket. Redirects are not followed (`ws` default). */
function openSocket(url: string, external: ExternalDial | null): IngestSocket {
  if (!external) return new WebSocket(url, { handshakeTimeout: CONNECT_TIMEOUT_MS }) as IngestSocket;
  return new WebSocket(url, {
    handshakeTimeout: CONNECT_TIMEOUT_MS,
    maxPayload: MAX_EXTERNAL_FRAME_BYTES,
    // No inflating on a stranger's behalf.
    perMessageDeflate: false,
    lookup: pinnedLookup(external.addresses),
  }) as IngestSocket;
}

/**
 * The relay's NIP-11 document, for its signing key (39000/39002 trust). The
 * relay is attacker-registered: the request goes to a vetted address only,
 * redirects are NOT followed (a 3xx to an internal address would otherwise be
 * fetched) and the body is capped. Undefined on any failure — the key is
 * optional.
 */
export async function fetchRelayPubkey(
  url: string,
  addresses: readonly VettedAddress[],
): Promise<string | undefined> {
  try {
    const body = await readNip11(new URL(url.replace(/^ws/, "http")), addresses);
    const info = body === undefined ? undefined : (JSON.parse(body) as { pubkey?: unknown } | null);
    return typeof info?.pubkey === "string" ? info.pubkey : undefined;
  } catch {
    return undefined;
  }
}

/** GET with a byte cap on the stream; undefined when over it or not a 2xx. */
function readNip11(url: URL, addresses: readonly VettedAddress[]): Promise<string | undefined> {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        headers: { Accept: "application/nostr+json" },
        lookup: pinnedLookup(addresses),
        // A socket of its own: a pooled one was opened for another check.
        agent: false,
        signal: AbortSignal.timeout(NIP11_TIMEOUT_MS),
      },
      (res) => {
        const giveUp = () => {
          resolve(undefined);
          res.destroy();
        };
        res.on("error", reject);
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 299) return giveUp();
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_NIP11_BYTES) return giveUp();
          chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      },
    );
    req.on("error", reject);
    // Some endings are neither a response nor an error (a 101 answer to this
    // plain GET). After one of those two, this does nothing.
    req.on("close", () => resolve(undefined));
    req.end();
  });
}

/** NIP-59 gift wraps randomize created_at up to 2 days into the past, so the
 *  shared max-created_at `since` cursor would filter nearly all of them out.
 *  Their REQ looks back this far instead (2 days + slack); the replay this
 *  causes on every (re)connect is absorbed by the per-wrap dedupe in
 *  notificationEnqueue. */
export const WRAP_LOOKBACK_SEC = 2 * 24 * 3600 + 3600;

/** The ingest-role key as bytes, or null when unset/invalid. Accepts 64-hex or
 *  `nsec1…`. */
export function ingestSecretKeyBytes(raw: string = config.ingestSecretKey): Uint8Array | null {
  const v = raw.trim();
  if (!v) return null;
  try {
    if (/^[0-9a-f]{64}$/i.test(v)) return hexToBytes(v.toLowerCase());
    if (v.startsWith("nsec1")) {
      const d = nip19.decode(v);
      if (d.type === "nsec") return d.data as Uint8Array;
    }
  } catch {
    // fall through
  }
  return null;
}

/** The ingest-role pubkey (hex) — the value to put in the relay's
 *  RELAY_INGEST_PUBKEYS. Null when no key is configured. */
export function ingestPubkey(): string | null {
  const sk = ingestSecretKeyBytes();
  return sk ? getPublicKey(sk) : null;
}

/** Sign the NIP-42 kind-22242 answer to `challenge`. The `relay` tag carries
 *  the relay's PUBLIC URL (what the relay's RELAY_URL names), not the internal
 *  address we dial. */
export function buildAuthEvent(challenge: string, sk: Uint8Array, relayUrl: string = config.publicRelayUrl): NostrEvent {
  return finalizeEvent(
    {
      kind: 22242,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["relay", relayUrl],
        ["challenge", challenge],
      ],
      content: "",
    },
    sk,
  ) as unknown as NostrEvent;
}

function wrapsReq(): string {
  return JSON.stringify([
    "REQ",
    "ingester-wraps",
    { kinds: [1059], since: Math.floor(Date.now() / 1000) - WRAP_LOOKBACK_SEC },
  ]);
}

/** Reports (kind 1984) are served only to their author and the ingest role
 *  (relay nostr/report_gate.rs), so like wraps they wait for the AUTH OK.
 *  They look back an hour past the shared cursor: a report published while the
 *  ingester was reconnecting must still reach the queue, and a replay is
 *  absorbed by app.reports.report_event_id being unique. */
/** The kinds the ingester asks its own relay for on the main subscription
 *  (gift wraps and reports have their own gated REQs below).
 *
 *  A kind that is not listed here never reaches `processEvent`, whatever
 *  the indexers or the push planner say about it: reposts (6, 16) were
 *  planned as pushes and listed as notifying kinds while this list left
 *  them out, so no repost was ever pushed. The planner's kinds are checked
 *  against this list in test/workers/ingestKinds.test.ts. */
export const OWN_RELAY_INGEST_KINDS: readonly number[] = [
  0, 1, 5, 6, 7, 9, 16, 22, 30023, 34236, 31683, 33123, 30119, 31685, 9735, 9021, 9022, 39000,
];

export const REPORT_LOOKBACK_SEC = 3600;

function reportsReq(since: number): string {
  return JSON.stringify(["REQ", "ingester-reports", { kinds: [1984], since: since - REPORT_LOOKBACK_SEC }]);
}

/** The REQs the relay serves only to an authenticated ingest-role socket. */
const GATED_SUBS = new Set(["ingester-wraps", "ingester-reports"]);

/** Tunables (env-overridable so tests can shrink intervals/caps). */
function tunables() {
  return {
    reconnectBaseMs: Number(process.env.INGEST_RECONNECT_MS) || 5000,
    refreshIntervalMs: Number(process.env.INGEST_REFRESH_MS) || 60_000,
    /** Per-external-relay frame cap per window before we drop the connection.
     *  Every frame counts, whatever is in it. */
    rateWindowMs: Number(process.env.INGEST_RATE_WINDOW_MS) || 10_000,
    rateMaxFrames: Number(process.env.INGEST_RATE_MAX) || 2000,
    /** How long a connection has to last to count as a good one. */
    stableMs: Number(process.env.INGEST_STABLE_MS) || 60_000,
    /** Failures in a row before an external relay is paused, and for how long.
     *  With the backoff above, 8 failures take about 4 minutes. */
    breakerFailures: Number(process.env.INGEST_BREAKER_FAILURES) || 8,
    breakerMs: Number(process.env.INGEST_BREAKER_MS) || 30 * 60_000,
    /** External sockets are pinged this often, so a proxy in front of a quiet
     *  relay does not close them as idle (which would count as failures). */
    pingMs: Number(process.env.INGEST_PING_MS) || 25_000,
    // How long an external relay may take for the member list of one group,
    // while the lists are asked for one by one (Conn.lists).
    listMs: Number(process.env.INGEST_LIST_MS) || 10_000,
  };
}

interface Conn {
  ws: IngestSocket | null;
  /** Space ids this external relay serves (empty/ignored for the own relay). */
  spaceIds: Set<string>;
  relayPubkey?: string;
  /** Own relay only: id of the kind-22242 AUTH we sent, until its OK lands. */
  pendingAuthId?: string;
  /** Own relay only: NIP-42 completed on this socket. */
  authed: boolean;
  /** Own relay only: the gated REQs (wraps, reports) wait for AUTH to
   *  complete — never sent yet, or CLOSED auth-required. */
  gatedPendingAuth: Set<string>;
  /** Own relay only: gated REQs already sent on this socket. */
  gatedSent: Set<string>;
  /** Own relay only: the cursor the reports REQ starts from. */
  reportsSince: number;
  /** `reportsSince` has been read for this socket. */
  sinceReady: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
  /** When the current socket opened; 0 while it has not. */
  openedAt: number;
  /** Connections in a row that were refused, short-lived or misbehaving. */
  failures: number;
  /** Set once a frame was over the size cap. Usually that is the member list
   *  of a very large group, and it is refused before anybody can read whose.
   *  From then on a connection starts with the lists, one group at a time, so
   *  the next such frame is the list just asked for. That one is left out
   *  until a restart. */
  lists?: { waiting: string[]; leftOut: Set<string> };
  /** The current socket is being closed for something the relay did. */
  misbehaved: boolean;
  /** The current socket is being closed by us, to subscribe again. */
  resubscribing: boolean;
  /** External only: counts dial attempts, so a guard result that lands after
   *  the connection was closed or re-opened is ignored. */
  dialSeq: number;
  maxSeen: number;
  windowStart: number;
  windowCount: number;
}

export interface RelayIngesterOptions {
  /** Connect-time check run on every EXTERNAL relay URL right before it is
   *  dialled (default: checkDialTarget — resolve + refuse private addresses).
   *  Tests inject one; the own relay never goes through it. */
  dialGuard?: (url: string) => Promise<RelayUrlCheck>;
  /** How a socket is opened (tests). */
  openSocket?: (url: string, external: ExternalDial | null) => IngestSocket;
  /** How an external relay's signing key is read (tests). */
  fetchPubkey?: typeof fetchRelayPubkey;
}

export function startRelayIngester(opts: RelayIngesterOptions = {}): { stop: () => Promise<void> } {
  const redis = getRedis();
  const cfg = tunables();
  const dialGuard = opts.dialGuard ?? checkDialTarget;
  const connect = opts.openSocket ?? openSocket;
  const fetchPubkey = opts.fetchPubkey ?? fetchRelayPubkey;
  const connections = new Map<string, Conn>();
  let stopped = false;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  // The reconcile in flight, if any: stop() waits for it so no query outlives
  // the manager, and a slow query doesn't stack another reconcile behind it.
  let refreshing: Promise<void> | null = null;
  // Writes started from a socket's callbacks. stop() waits for them, for the
  // same reason; none of them may reject.
  const inFlight = new Set<Promise<void>>();
  function track(work: Promise<void>): void {
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  }

  const isOwn = (url: string) => url === config.relayUrl;
  const scopeOf = (url: string): RelayScope => (isOwn(url) ? "own" : "external");

  /** Republish the connection gauges from the live map. Called on every
   *  change to it or to a socket's state; labelled by scope only — a relay
   *  URL is operator- and user-supplied, never a label. */
  function publishConnectionGauges(): void {
    const configured: Record<RelayScope, number> = { own: 0, external: 0 };
    const connected: Record<RelayScope, number> = { own: 0, external: 0 };
    let ownAuthed = 0;
    for (const [url, conn] of connections) {
      const scope = scopeOf(url);
      configured[scope] += 1;
      if (conn.ws?.readyState === WS_OPEN) {
        connected[scope] += 1;
        if (scope === "own" && conn.authed) ownAuthed = 1;
      }
    }
    for (const scope of ["own", "external"] as const) {
      ingestRelaysConfigured.set({ scope }, configured[scope]);
      ingestRelaysConnected.set({ scope }, connected[scope]);
    }
    ingestOwnRelayAuthenticated.set(ownAuthed);
  }

  function sinceKey(url: string): string {
    return isOwn(url)
      ? "ingester:last_seen" // preserve the original key for the platform relay
      : `ingester:last_seen:${Buffer.from(url).toString("base64url")}`;
  }
  async function getSince(url: string): Promise<number> {
    const v = await redis.get(sinceKey(url));
    const now = Math.floor(Date.now() / 1000);
    // A cursor stored in the future (before the write side was clamped) would
    // otherwise ask the relay for nothing until that time.
    return v ? Math.min(parseInt(v, 10), now) : now - 3600;
  }

  async function recordRelayError(url: string, message: string): Promise<void> {
    try {
      await db
        .update(spaceRelays)
        .set({ errorCount: sql`${spaceRelays.errorCount} + 1`, lastError: message })
        .where(eq(spaceRelays.relayUrl, url));
    } catch {
      // best-effort health bookkeeping
    }
  }

  function newConn(spaceIds: Set<string>): Conn {
    return {
      ws: null,
      spaceIds,
      reconnectTimer: null,
      backoffMs: cfg.reconnectBaseMs,
      openedAt: 0,
      failures: 0,
      misbehaved: false,
      resubscribing: false,
      dialSeq: 0,
      maxSeen: 0,
      windowStart: Date.now(),
      windowCount: 0,
      authed: false,
      gatedPendingAuth: new Set(),
      gatedSent: new Set(),
      reportsSince: 0,
      sinceReady: false,
    };
  }

  /** Is the relay within its frame budget? */
  function rateOk(conn: Conn): boolean {
    const now = Date.now();
    if (now - conn.windowStart > cfg.rateWindowMs) {
      conn.windowStart = now;
      conn.windowCount = 0;
    }
    conn.windowCount += 1;
    return conn.windowCount <= cfg.rateMaxFrames;
  }

  /**
   * Arm one reconnect. `ws` is the socket (or null) the caller believes is
   * current: a stale socket's close/error, or a guard result for a dial since
   * superseded, arms nothing.
   *
   * The wait doubles with every failure and starts over only after a
   * connection that lasted (`stableMs`) and did not end in misbehaviour: a
   * relay that accepts the socket and then floods or drops it is a failing
   * relay, not a healthy one. An external relay that fails `breakerFailures`
   * times in a row is paused; each attempt after a pause is one more chance,
   * and the next failure pauses it again. The own relay is never paused.
   */
  function scheduleReconnect(conn: Conn, url: string, ws: IngestSocket | null): void {
    if (stopped || connections.get(url) !== conn || conn.ws !== ws || conn.reconnectTimer) return;
    const lasted = conn.openedAt > 0 && Date.now() - conn.openedAt >= cfg.stableMs;
    let wait: number;
    if (conn.resubscribing && !conn.misbehaved) {
      wait = cfg.reconnectBaseMs;
    } else {
      if (lasted && !conn.misbehaved) {
        conn.backoffMs = cfg.reconnectBaseMs;
        conn.failures = 0;
      }
      conn.failures += 1;
      if (!isOwn(url) && conn.failures >= cfg.breakerFailures) {
        wait = cfg.breakerMs;
        if (conn.failures === cfg.breakerFailures) {
          console.warn(`[ingester] pausing relay ${url}: ${conn.failures} failed connections in a row`);
          track(recordRelayError(url, `paused after ${conn.failures} failed connections`));
        }
      } else {
        wait = conn.backoffMs;
        conn.backoffMs = Math.min(conn.backoffMs * 2, RECONNECT_MAX_MS);
      }
    }
    conn.openedAt = 0;
    conn.misbehaved = false;
    conn.resubscribing = false;
    // Half fixed, half random: sockets a restart dropped together do not all
    // come back in the same instant.
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      open(url);
    }, wait / 2 + Math.random() * (wait / 2));
    ingestRelayReconnects.inc({ scope: scopeOf(url) });
  }

  function open(url: string): void {
    if (stopped) return;
    const conn = connections.get(url);
    if (!conn) return;
    if (isOwn(url)) {
      dial(url, conn, null);
      return;
    }
    // External relay: the registry is attacker-influenced, so the target is
    // resolved and re-checked right before every connect (lib/relayUrlGuard
    // checkDialTarget — DNS rebinding), and the socket goes to the addresses
    // that check saw. A refusal is treated like a failed
    // connect: recorded on the relay row and retried with backoff, since a
    // DNS answer can change either way.
    const attempt = ++conn.dialSeq;
    const current = conn.ws;
    void dialGuard(url).then(
      (check) => {
        if (stopped || connections.get(url) !== conn || conn.dialSeq !== attempt) return;
        if (!check.ok) {
          track(recordRelayError(url, `dial refused: ${check.reason ?? "unsafe target"}`));
          scheduleReconnect(conn, url, current);
          return;
        }
        dial(url, conn, { addresses: check.addresses ?? [] });
      },
      () => {
        if (stopped || connections.get(url) !== conn || conn.dialSeq !== attempt) return;
        track(recordRelayError(url, "dial refused: guard failed"));
        scheduleReconnect(conn, url, current);
      },
    );
  }

  function dial(url: string, conn: Conn, external: ExternalDial | null): void {
    let ws: IngestSocket;
    try {
      ws = connect(url, external);
    } catch (err) {
      // A URL the client refuses outright.
      if (external) track(recordRelayError(url, `dial failed: ${(err as Error).message}`));
      scheduleReconnect(conn, url, conn.ws);
      return;
    }
    conn.ws = ws;
    /** Still the socket this relay is served by? Not after stop(), a removed
     *  registration or a redial, when late callbacks must do nothing. */
    const current = () => !stopped && connections.get(url) === conn && conn.ws === ws;
    let pinger: ReturnType<typeof setInterval> | undefined;
    let dropped = false;
    /** End this socket at once. Not close(): that waits for the other side
     *  while it goes on sending. */
    const cut = (reason: string) => {
      dropped = true;
      track(recordRelayError(url, reason));
      if (ws.terminate) ws.terminate();
      else ws.close();
    };
    /** Cut off a relay that broke a limit. */
    const drop = (reason: string) => {
      conn.misbehaved = true;
      cut(reason);
    };
    /** The group whose member list is asked for right now, on its own. */
    let asking: { group: string; end: () => void } | undefined;
    let listTimer: ReturnType<typeof setTimeout> | undefined;
    /** Ask for one group's member list, and wait until it is through. */
    const listOf = (group: string) =>
      new Promise<void>((resolve) => {
        const end = () => {
          clearTimeout(listTimer);
          asking = undefined;
          resolve();
        };
        asking = { group, end };
        listTimer = setTimeout(() => {
          if (current() && ws.readyState === WS_OPEN) leaveOut(group, "did not come in time");
        }, cfg.listMs);
        ws.send(JSON.stringify(["REQ", "ext-lists", { kinds: [39002], "#d": [group] }]));
      });
    /** Go on without a list, on a new connection: this one may still bring it.
     *  We asked for it and a large group is not the relay's fault, so it is
     *  not held against the relay. Each group is let off once, so a relay that
     *  only sends frames over the cap still ends up paused. */
    const leaveOut = (group: string, why: string) => {
      conn.lists?.leftOut.add(group);
      conn.resubscribing = true;
      cut(`member list of ${group} ${why}`);
    };

    const onOpen = async () => {
      conn.openedAt = Date.now();
      conn.windowStart = Date.now();
      conn.windowCount = 0;
      conn.authed = false;
      if (external) pinger = setInterval(() => ws.ping?.(), cfg.pingMs);
      ingestRelayConnects.inc({ scope: scopeOf(url) });
      publishConnectionGauges();
      conn.pendingAuthId = undefined;
      conn.sinceReady = false;
      conn.gatedSent.clear();
      // Armed BEFORE the first await: the relay sends its AUTH challenge on
      // connect, so the OK can land while getSince is still reading Redis. An
      // OK that found nothing armed used to strand the gated REQs (no wraps,
      // so no dm pushes) for the life of the socket.
      const gated = isOwn(url) && ingestSecretKeyBytes() !== null;
      conn.gatedPendingAuth = gated ? new Set(GATED_SUBS) : new Set();
      const since = await getSince(url);
      // Closed and redialled while the cursor was read: the new socket's own
      // open handler owns the connection state now.
      if (!current()) return;
      conn.reportsSince = since;
      conn.sinceReady = true;
      // One line per (re)connect: a relay restart that leaves the ingester
      // silently disconnected is visible as its absence.
      console.log(`[ingester] connected to ${isOwn(url) ? "own relay" : "relay"} ${url}`);

      if (isOwn(url)) {
        // Behavior-preserving: identical to the original single-relay ingester.
        // The space-scoped kinds here (9, 7, 9021, 9022) only arrive because the
        // relay grants the ingest role every space (ReadCtx::serve_all_spaces);
        // without the role this socket is a non-member and never sees them.
        ws.send(JSON.stringify(["REQ", "ingester", { kinds: OWN_RELAY_INGEST_KINDS, since }]));
        ws.send(JSON.stringify(["REQ", "ingester-music-backfill", { kinds: [31683, 33123] }]));
        // 1059 (NIP-59 gift wraps) is ingested for ONE reason: a content-free
        // "new message" push to the `p` recipient. Never indexed. Separate REQ:
        // wraps backdate created_at, so the shared cursor would drop them.
        // 1984 (NIP-56 reports) go to the moderation queue (app.reports).
        // The relay serves both only to an authenticated ingest-role socket
        // (docs/DM_WIRE_CONTRACT.md §7.1–7.2, relay report_gate): with a key
        // configured the REQs wait for the AUTH OK (see the message handler)
        // — or go now if that OK already landed during the await above;
        // without one they are sent now (dev, or a relay whose gates are off).
        if (gated) {
          const sent = flushGated(conn, ws);
          if (sent.length > 0) console.log(`[ingester] sent gated REQs (${sent.join(", ")}) after AUTH`);
        } else {
          ws.send(wrapsReq());
          ws.send(reportsReq(since));
        }
        return;
      }

      // External relay: learn its signing key (for 39000/39002 trust) and
      // subscribe ONLY to the registered spaces' chat + metadata.
      if (conn.relayPubkey === undefined) conn.relayPubkey = await fetchPubkey(url, external?.addresses ?? []);
      if (!current()) return;
      const ids = [...conn.spaceIds];
      if (ids.length === 0) return;
      // Nothing else is asked for until the lists are through: a frame over
      // the cap is then one of them. The chat's cursor brings what came
      // meanwhile.
      for (let id = conn.lists?.waiting.shift(); id !== undefined; id = conn.lists?.waiting.shift()) {
        await listOf(id);
        if (!current()) return;
      }
      ws.send(JSON.stringify(["REQ", "ext-chat", { kinds: [9, 7], "#h": ids, since }]));
      const metaKinds = conn.lists ? [39000] : [39000, 39002];
      ws.send(JSON.stringify(["REQ", "ext-meta", { kinds: metaKinds, "#d": ids }]));
      // The lists that fit, together, to hear of changes.
      const fitting = ids.filter((id) => !conn.lists?.leftOut.has(id));
      if (conn.lists && fitting.length > 0) {
        ws.send(JSON.stringify(["REQ", "ext-lists", { kinds: [39002], "#d": fitting }]));
      }
    };

    ws.addEventListener("open", () => {
      onOpen().catch((err) => {
        // Usually Redis, for the cursor. A socket with no subscription would
        // look connected and deliver nothing, so start over.
        console.error(`[ingester] could not subscribe on ${url}:`, (err as Error).message);
        if (current()) ws.close();
      });
    });

    ws.addEventListener("message", (ev) => {
      if (dropped || !current()) return;
      // Before parsing: a flood of anything is a flood.
      if (external && !rateOk(conn)) {
        drop("frame rate cap exceeded");
        return;
      }
      try {
        const msg = JSON.parse(String(ev.data));
        if (isOwn(url) && handleOwnRelayControl(conn, ws, msg)) return;
        // CLOSED: the relay does not serve this one.
        if ((msg[0] === "EOSE" || msg[0] === "CLOSED") && msg[1] === "ext-lists") asking?.end();
        if (msg[0] !== "EVENT" || !msg[2]) return;
        const event = msg[2] as NostrEvent;
        const ctx = {
          relayUrl: url,
          isOwnRelay: isOwn(url),
          allowedSpaceIds: isOwn(url) ? null : conn.spaceIds,
          relayPubkey: conn.relayPubkey,
        };
        // A throw is counted inside processEvent (ingest_handler_errors).
        track(
          processEvent(event, ctx).catch((err) => {
            console.error("[ingester] Error processing event:", (err as Error).message);
          }),
        );
        // On an external relay only the chat starts at the cursor. A group's
        // list or name is often newer than chat that has not come yet.
        if (external && msg[1] !== "ext-chat") return;
        // Never past now: relays accept times a little in the future, and a
        // cursor pushed ahead would skip what arrives meanwhile on reconnect.
        const seen = Math.min(event.created_at, Math.floor(Date.now() / 1000));
        if (seen > conn.maxSeen) {
          conn.maxSeen = seen;
          // A cursor that is not saved only means more is replayed later.
          track(redis.set(sinceKey(url), String(seen)).then(() => undefined, () => undefined));
        }
      } catch {
        // ignore parse errors
      }
    });

    // Reconnect from BOTH close and error. Not every WebSocket client fires
    // `close` when the connect itself is refused (Node's built-in one does
    // not), and a close-only reconnect then gives up for good the first time a
    // retry lands while the relay is down. The guard in scheduleReconnect
    // makes the pair idempotent when a socket errors and then closes.
    const reconnect = () => {
      clearInterval(pinger);
      clearTimeout(listTimer);
      publishConnectionGauges();
      scheduleReconnect(conn, url, ws);
    };
    ws.addEventListener("close", reconnect);
    ws.addEventListener("error", (ev) => {
      if ((ev?.error as { code?: string } | undefined)?.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" && current()) {
        if (asking) {
          leaveOut(asking.group, "is over the size cap");
        } else {
          const leftOut = conn.lists?.leftOut ?? new Set<string>();
          conn.lists = { leftOut, waiting: [...conn.spaceIds].filter((id) => !leftOut.has(id)) };
          drop("frame over size cap");
        }
      }
      reconnect();
    });
  }

  function sendGated(conn: Conn, ws: IngestSocket, subId: string): void {
    ws.send(subId === "ingester-reports" ? reportsReq(conn.reportsSince) : wrapsReq());
    conn.gatedSent.add(subId);
  }

  /** Send the gated REQs that are waiting — plus any never sent on this
   *  socket, so an AUTH OK always yields them once — when AUTH has completed
   *  AND the reports cursor is known. Whichever of the two lands last sends.
   *  Returns the sub ids sent. */
  function flushGated(conn: Conn, ws: IngestSocket): string[] {
    if (!conn.authed || !conn.sinceReady) return [];
    const sent: string[] = [];
    for (const subId of GATED_SUBS) {
      if (conn.gatedPendingAuth.delete(subId) || !conn.gatedSent.has(subId)) {
        sendGated(conn, ws, subId);
        sent.push(subId);
      }
    }
    return sent;
  }

  /** NIP-42 on the own relay: answer AUTH challenges with the ingest key,
   *  send the gated REQs (wraps, reports) once the AUTH is acknowledged, and
   *  re-send one when the relay CLOSED it as auth-required. Returns true when
   *  the frame was a control frame (not an EVENT). */
  function handleOwnRelayControl(conn: Conn, ws: IngestSocket, msg: unknown[]): boolean {
    const type = msg[0];
    if (type === "AUTH" && typeof msg[1] === "string") {
      const sk = ingestSecretKeyBytes();
      if (!sk) return true;
      const auth = buildAuthEvent(msg[1], sk);
      conn.pendingAuthId = auth.id;
      ws.send(JSON.stringify(["AUTH", auth]));
      return true;
    }
    if (type === "OK" && typeof msg[1] === "string" && msg[1] === conn.pendingAuthId) {
      conn.pendingAuthId = undefined;
      if (msg[2] === true) {
        conn.authed = true;
        publishConnectionGauges();
        // The relay accepted the key — but only RELAY_INGEST_PUBKEYS makes it
        // the ingest ROLE; an unlisted key is an ordinary authed user and the
        // wraps/reports REQs below come back empty (relay logs a warning).
        const sent = flushGated(conn, ws);
        console.log(
          `[ingester] ingest AUTH accepted by ${config.relayUrl}; ` +
            (sent.length > 0 ? `sent gated REQs (${sent.join(", ")})` : "gated REQs follow once the cursor is read"),
        );
      } else {
        console.warn(`[ingester] relay rejected ingest AUTH: ${String(msg[3] ?? "")}`);
      }
      return true;
    }
    if (type === "CLOSED" && typeof msg[1] === "string" && GATED_SUBS.has(msg[1])) {
      const subId = msg[1];
      const reason = String(msg[2] ?? "");
      if (reason.startsWith("auth-required")) {
        // Sent before AUTH completed: retry after the OK (or immediately if
        // we are already authenticated on this socket).
        conn.gatedPendingAuth.add(subId);
        flushGated(conn, ws);
      } else {
        console.warn(`[ingester] ${subId} subscription closed: ${reason}`);
      }
      return true;
    }
    return type !== "EVENT";
  }

  function closeConnection(url: string): void {
    const conn = connections.get(url);
    if (!conn) return;
    connections.delete(url);
    if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
    try {
      conn.ws?.close();
    } catch {
      /* ignore */
    }
    publishConnectionGauges();
  }

  function setEq(a: Set<string>, b: Set<string>): boolean {
    return a.size === b.size && [...a].every((x) => b.has(x));
  }

  /** Reconcile live connections against the registered, approved external relays. */
  async function refresh(): Promise<void> {
    if (stopped) return;
    let desired = new Map<string, Set<string>>();
    try {
      const rows = await db
        .select({ relayUrl: spaceRelays.relayUrl, spaceId: spaceRelays.spaceId })
        .from(spaceRelays)
        .innerJoin(spaces, eq(spaces.id, spaceRelays.spaceId))
        .where(and(eq(spaceRelays.status, "approved"), ne(spaces.ingestionTier, "none")));
      for (const r of rows) {
        if (isOwn(r.relayUrl)) continue; // own relay is managed separately
        const set = desired.get(r.relayUrl) ?? new Set<string>();
        set.add(r.spaceId);
        desired.set(r.relayUrl, set);
      }
    } catch (err) {
      console.error("[ingester] refresh query failed:", (err as Error).message);
      return;
    }
    // Stopped while the query ran: open nothing.
    if (stopped) return;

    // Enforce the global cap on distinct external relays.
    if (desired.size > config.maxIngestRelays) {
      desired = new Map([...desired].slice(0, config.maxIngestRelays));
      console.warn(`[ingester] capped external relays at ${config.maxIngestRelays}`);
    }

    // Close connections no longer desired.
    for (const url of connections.keys()) {
      if (isOwn(url)) continue;
      if (!desired.has(url)) closeConnection(url);
    }

    // Open new / re-subscribe changed.
    for (const [url, ids] of desired) {
      const existing = connections.get(url);
      if (!existing) {
        connections.set(url, newConn(ids));
        publishConnectionGauges();
        open(url);
      } else if (!setEq(existing.spaceIds, ids)) {
        existing.spaceIds = ids;
        // NIP-01 has no edit-REQ; bounce the socket to re-subscribe with the
        // new set. Between connections there is nothing to bounce: the next
        // one reads the set when it opens.
        if (existing.ws?.readyState === WS_OPEN) {
          existing.resubscribing = true;
          existing.ws.close();
        }
      }
    }
  }

  // Always connect the own relay first (unchanged single-relay behavior).
  const ingestPk = ingestPubkey();
  if (ingestPk) {
    console.log(`[ingester] NIP-42 ingest role enabled (pubkey ${ingestPk.slice(0, 12)}…)`);
  } else if (config.ingestSecretKey) {
    console.warn("[ingester] INGEST_SECRET_KEY is set but not a valid hex/nsec key — wraps REQ will be unauthenticated");
  }
  connections.set(config.relayUrl, newConn(new Set()));
  publishConnectionGauges();
  open(config.relayUrl);
  // Then reconcile external relays now and on an interval.
  const scheduleRefresh = () => {
    if (refreshing) return;
    refreshing = refresh().finally(() => {
      refreshing = null;
    });
  };
  scheduleRefresh();
  refreshTimer = setInterval(scheduleRefresh, cfg.refreshIntervalMs);

  return {
    stop: async () => {
      stopped = true;
      if (refreshTimer) clearInterval(refreshTimer);
      for (const url of [...connections.keys()]) closeConnection(url);
      // Bounded: a handler stuck on a dependency must not keep the ingester
      // from being stopped (or, after a lost lock, from standing by).
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([refreshing, ...inFlight]),
        new Promise((resolve) => {
          timer = setTimeout(resolve, STOP_DRAIN_MS);
        }),
      ]);
      clearTimeout(timer);
      console.log("[ingester] Stopped");
    },
  };
}
