/**
 * Fetch-on-miss: when a share link names an event this server has never seen
 * (a link made by another nostr client), ask a few public relays for it.
 *
 * Safe by construction:
 *  - Only relays on the operator's allowlist (`SHARE_FETCH_RELAYS`) are
 *    dialed. A link's relay hints only pick among those; a hint that is not
 *    on the list is never dialed, so a link cannot aim this server at a host.
 *    In production each dial also passes the SSRF guard (DNS resolved, no
 *    private, loopback or metadata address) and must be `wss://`.
 *  - The whole lookup has a 2 s budget; each socket is closed at the end.
 *  - An event is accepted only if its id and signature verify, it is exactly
 *    what was asked for, none of the relays holds a deletion for it from its
 *    author, and it passes the public gate (kind allowlist, no `h`, no
 *    `visibility`, not expired, not ciphertext, author not suspended).
 *    Deletions are asked for by author (`authors: [pubkey]`), up front when
 *    the link names the author and otherwise in a second request once the
 *    event is in, so other people's kind 5s can't crowd the real one out of
 *    a relay's `limit`.
 *  - Callers only fetch when the database holds no trace of the event
 *    (`hasLocalTrace`), so a copy elsewhere never undoes a deletion here.
 *  - Results are cached in memory: hits for 10 minutes, misses for 1 minute,
 *    and concurrent lookups for the same thing share one fetch.
 *
 * Fetched events are never written to the relay's tables.
 */
import { config } from "../../config.js";
import { checkDialTarget } from "../../lib/relayUrlGuard.js";
import { verifyEvent } from "../../lib/nostr/eventVerifier.js";
import { createSingleFlight } from "../../lib/singleFlight.js";
import { passesCodeGate, type PublicEvent } from "../publicEvents.js";
import { suspensionService } from "../suspensionService.js";

export type FetchTarget =
  | { type: "event"; id: string; relays?: string[]; author?: string }
  | { type: "address"; kind: number; pubkey: string; d: string; relays?: string[] };

const BUDGET_MS = 2000;
const MAX_RELAYS = 3;
const MAX_MESSAGE_CHARS = 256 * 1024;
const MAX_EVENTS_PER_RELAY = 20;
const HIT_TTL_MS = 10 * 60_000;
const MISS_TTL_MS = 60_000;
const CACHE_MAX = 500;
/** Lookups running at once, across all requests. Past it a miss is answered
 *  as not found (and not cached), so a flood of share links for unknown ids
 *  can't make this server hold open thousands of relay sockets. */
const MAX_LOOKUPS = 16;
let lookups = 0;
const BUSY = new Error("share fetch-on-miss: too many lookups");

interface CacheEntry {
  event: PublicEvent | null;
  at: number;
}

const cache = new Map<string, CacheEntry>();
const flight = createSingleFlight<string>();

function keyOf(t: FetchTarget): string {
  return t.type === "event" ? `e:${t.id}` : `a:${t.kind}:${t.pubkey}:${t.d}`;
}

function remember(key: string, event: PublicEvent | null): void {
  cache.delete(key);
  cache.set(key, { event, at: Date.now() });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function normalizeRelay(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/** The relays to ask: hints that are on the allowlist first, then the rest. */
export function relaysFor(hints: string[] = []): string[] {
  const allow = config.shareFetchRelays.map(normalizeRelay);
  const allowed = new Set(allow);
  const hinted = hints.map(normalizeRelay).filter((h) => allowed.has(h));
  const ordered = [...new Set([...hinted, ...allow])];
  return ordered
    .filter((u) => (config.isProduction ? u.startsWith("wss://") : /^wss?:\/\//.test(u)))
    .slice(0, MAX_RELAYS);
}

/** Test seam: replace how a socket is opened. */
type SocketFactory = (url: string) => WebSocket;
let openSocket: SocketFactory = (url) => new WebSocket(url);
export function __setSocketFactoryForTests(factory: SocketFactory | null): void {
  openSocket = factory ?? ((url) => new WebSocket(url));
}
export function __clearRelayFetchCache(): void {
  cache.clear();
  flight.clear();
}

const HEX64 = /^[0-9a-f]{64}$/;

/** The author's deletions of the target. */
function deletionFilter(t: FetchTarget, author: string): Record<string, unknown> {
  return t.type === "event"
    ? { kinds: [5], authors: [author], "#e": [t.id], limit: 10 }
    : { kinds: [5], authors: [author], "#a": [`${t.kind}:${t.pubkey}:${t.d}`], limit: 10 };
}

/** The first request: the target, plus its author's deletions when the
 *  author is known before the event arrives. */
function filtersFor(t: FetchTarget): Array<Record<string, unknown>> {
  if (t.type === "event") {
    const author = t.author && HEX64.test(t.author) ? t.author : null;
    return author ? [{ ids: [t.id], limit: 1 }, deletionFilter(t, author)] : [{ ids: [t.id], limit: 1 }];
  }
  return [{ kinds: [t.kind], authors: [t.pubkey], "#d": [t.d], limit: 1 }, deletionFilter(t, t.pubkey)];
}

/** Whose deletions the first request already asked for. */
function askedDeletionsOf(t: FetchTarget): string | null {
  if (t.type === "address") return t.pubkey;
  return t.author && HEX64.test(t.author) ? t.author : null;
}

function matches(t: FetchTarget, ev: PublicEvent): boolean {
  if (t.type === "event") return ev.id === t.id;
  return (
    ev.kind === t.kind &&
    ev.pubkey === t.pubkey &&
    (ev.tags.find((x) => x[0] === "d")?.[1] ?? "") === t.d
  );
}

function deletes(t: FetchTarget, target: PublicEvent, del: PublicEvent): boolean {
  if (del.kind !== 5 || del.pubkey !== target.pubkey) return false;
  if (del.tags.some((x) => x[0] === "e" && x[1] === target.id)) return true;
  if (t.type === "address") {
    const coord = `${t.kind}:${t.pubkey}:${t.d}`;
    return del.created_at >= target.created_at && del.tags.some((x) => x[0] === "a" && x[1] === coord);
  }
  return false;
}

function isEventShape(v: unknown): v is PublicEvent {
  const e = v as PublicEvent;
  return (
    !!e &&
    typeof e === "object" &&
    typeof e.id === "string" &&
    typeof e.pubkey === "string" &&
    typeof e.sig === "string" &&
    typeof e.content === "string" &&
    Number.isInteger(e.kind) &&
    Number.isInteger(e.created_at) &&
    Array.isArray(e.tags) &&
    e.tags.every((t) => Array.isArray(t) && t.every((s) => typeof s === "string"))
  );
}

interface RelayAnswer {
  found: PublicEvent | null;
  deletions: PublicEvent[];
}

const NOTHING: RelayAnswer = { found: null, deletions: [] };

/**
 * Ask one relay; resolves with what it returned before EOSE or the deadline.
 * When the first request didn't already ask for the found event's author's
 * deletions, a second request does, before the socket closes.
 */
function askRelay(url: string, t: FetchTarget, deadline: number): Promise<RelayAnswer> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = openSocket(url);
    } catch {
      resolve(NOTHING);
      return;
    }
    const tag = Math.random().toString(36).slice(2, 10);
    const firstSub = `share-${tag}`;
    const deletionSub = `share-${tag}-del`;
    const open = new Set<string>();
    const asked = askedDeletionsOf(t);
    let found: PublicEvent | null = null;
    const deletions: PublicEvent[] = [];
    let seen = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (ws.readyState === WebSocket.OPEN) for (const sub of open) ws.send(JSON.stringify(["CLOSE", sub]));
        ws.close();
      } catch {
        // already closed
      }
      resolve({ found, deletions });
    };
    const send = (sub: string, filters: Array<Record<string, unknown>>) => {
      open.add(sub);
      ws.send(JSON.stringify(["REQ", sub, ...filters]));
    };
    const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
    ws.onopen = () => {
      try {
        send(firstSub, filtersFor(t));
      } catch {
        finish();
      }
    };
    ws.onerror = () => finish();
    ws.onclose = () => finish();
    ws.onmessage = (msg: MessageEvent) => {
      if (done || typeof msg.data !== "string" || msg.data.length > MAX_MESSAGE_CHARS) return;
      let data: unknown;
      try {
        data = JSON.parse(msg.data);
      } catch {
        return;
      }
      if (!Array.isArray(data) || typeof data[1] !== "string" || !open.has(data[1])) return;
      const sub = data[1];
      if (data[0] === "EOSE" || data[0] === "CLOSED") {
        open.delete(sub);
        if (sub === firstSub && found && found.pubkey !== asked) {
          try {
            send(deletionSub, [deletionFilter(t, found.pubkey)]);
            return;
          } catch {
            // fall through: finish with what we have
          }
        }
        if (open.size === 0) finish();
        return;
      }
      if (data[0] !== "EVENT" || ++seen > MAX_EVENTS_PER_RELAY) return;
      const ev = data[2];
      if (!isEventShape(ev) || !verifyEvent(ev)) return;
      if (ev.kind === 5) {
        deletions.push(ev);
        return;
      }
      if (sub !== firstSub || !matches(t, ev)) return;
      if (!found || ev.created_at > found.created_at) found = ev;
    };
  });
}

async function dialable(url: string): Promise<boolean> {
  if (!config.isProduction) return true;
  if (!url.startsWith("wss://")) return false;
  const check = await checkDialTarget(url);
  return check.ok;
}

async function lookup(t: FetchTarget): Promise<PublicEvent | null> {
  const deadline = Date.now() + BUDGET_MS;
  const relays = relaysFor(t.relays);
  const asks = relays.map(async (url) => ((await dialable(url)) ? askRelay(url, t, deadline) : NOTHING));
  const answers = await Promise.all(asks);
  let best: PublicEvent | null = null;
  for (const { found } of answers) {
    if (found && (!best || found.created_at > best.created_at)) best = found;
  }
  if (!best || !passesCodeGate(best)) return null;
  const target = best;
  // A deletion any of the relays holds from the author wins.
  if (answers.some((a) => a.deletions.some((d) => deletes(t, target, d)))) return null;
  if (await suspensionService.isSuspended(best.pubkey)) return null;
  return { ...best, created_at: Number(best.created_at) };
}

/** A public event from the allowlisted relays, or null. Never throws. */
export async function fetchPublicFromRelays(t: FetchTarget): Promise<PublicEvent | null> {
  if (!config.shareFetchOnMiss) return null;
  const key = keyOf(t);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.event ? HIT_TTL_MS : MISS_TTL_MS)) {
    return hit.event && passesCodeGate(hit.event) ? hit.event : null;
  }
  try {
    const event = await flight.run(key, async () => {
      if (lookups >= MAX_LOOKUPS) throw BUSY;
      lookups += 1;
      try {
        return await lookup(t);
      } finally {
        lookups -= 1;
      }
    });
    remember(key, event);
    return event;
  } catch (err) {
    if (err !== BUSY) remember(key, null);
    return null;
  }
}
