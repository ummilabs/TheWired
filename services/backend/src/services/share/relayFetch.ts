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
 *    what was asked for, it passes the public gate (kind allowlist, no `h`,
 *    no `visibility`, not expired, not ciphertext, author not suspended), and
 *    EVERY relay asked has answered, to EOSE, that it holds no deletion of it
 *    from its author. A relay that held the deletion has usually dropped the
 *    event itself, so the relays that returned the event are not enough; a
 *    relay that doesn't answer in time counts as a deletion. An address has
 *    versions, so there every relay must also have said which one it holds:
 *    the newest decides, and it may be one that isn't public. Deletions are
 *    asked for by author (`authors: [pubkey]`), so other people's kind 5s
 *    can't crowd the real one out of a relay's `limit`: in the first request
 *    when the link names the author, otherwise in a second one once any
 *    relay has returned the event.
 *  - Callers check what the database knows about the version found
 *    (`hasLocalTraceOf`), so a copy elsewhere never undoes a deletion here.
 *  - Results are cached in memory: hits for 10 minutes, misses for 1 minute,
 *    8 MB in all, and concurrent lookups for the same thing share one fetch.
 *    What can change here within that time (expiry, a suspended author) is
 *    checked on every use.
 *
 * Fetched events are never written to the relay's tables.
 */
import { config } from "../../config.js";
import { createByteCache } from "../../lib/byteCache.js";
import { checkDialTarget } from "../../lib/relayUrlGuard.js";
import { verifyEvent } from "../../lib/nostr/eventVerifier.js";
import { createSingleFlight } from "../../lib/singleFlight.js";
import { noteStopgap } from "../../lib/stopgap.js";
import { trimTrailing } from "../../lib/trimTrailing.js";
import { passesCodeGate, type PublicEvent } from "../publicEvents.js";
import { suspensionService } from "../suspensionService.js";

export type FetchTarget =
  | { type: "event"; id: string; relays?: string[]; author?: string }
  /** `inHand` is a version found another way, its signature checked. It counts
   *  as one of the answers. */
  | { type: "address"; kind: number; pubkey: string; d: string; relays?: string[]; inHand?: PublicEvent };

const BUDGET_MS = 2000;
/** The first request (find the event) ends by here, so the second one (its
 *  author's deletions, from every relay) always has some of the budget. */
const FIND_MS = 1300;
const MAX_RELAYS = 3;
/** The longest relay hint read. A hint can come from an event's tags, which
 *  set no limit of their own. */
const MAX_HINT_CHARS = 200;
const MAX_MESSAGE_CHARS = 256 * 1024;
const MAX_EVENTS_PER_RELAY = 20;
const HIT_TTL_MS = 10 * 60_000;
const MISS_TTL_MS = 60_000;
/** An event can be 256 K characters, so the cache is bounded by size. */
export const CACHE_BYTES = 8 * 1024 * 1024;
/** Lookups running at once, across all requests. Past it a miss is answered
 *  as not found (and not cached), so a flood of share links for unknown ids
 *  can't make this server hold open thousands of relay sockets. */
const MAX_LOOKUPS = 16;
let lookups = 0;
const BUSY = new Error("share fetch-on-miss: too many lookups");

/** What was found, as JSON (its size is known, a parsed event's isn't), or
 *  null for a miss. */
const cache = createByteCache<string | null>(CACHE_BYTES);
const flight = createSingleFlight<string>();

/** Whether a lookup started now would be turned away. */
export function relaysBusy(): boolean {
  return config.shareFetchOnMiss && lookups >= MAX_LOOKUPS;
}

function keyOf(t: FetchTarget): string {
  if (t.type === "event") return `e:${t.id}`;
  // A version in hand can be newer than the answer kept for its address.
  return t.inHand ? `v:${t.inHand.id}` : `a:${t.kind}:${t.pubkey}:${t.d}`;
}

function remember(key: string, event: PublicEvent | null): void {
  const json = event && JSON.stringify(event);
  cache.set(key, json, json ? json.length * 2 : 0, json ? HIT_TTL_MS : MISS_TTL_MS);
}

function normalizeRelay(url: string): string {
  return trimTrailing(url.trim(), "/").toLowerCase();
}

/** The relays to ask: hints that are on the allowlist first, then the rest. */
export function relaysFor(hints: string[] = []): string[] {
  const allow = config.shareFetchRelays.map(normalizeRelay);
  const allowed = new Set(allow);
  const hinted = hints
    .filter((h) => h.length <= MAX_HINT_CHARS)
    .map(normalizeRelay)
    .filter((h) => allowed.has(h));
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
  /** Verified events the relay sent for the request. */
  events: PublicEvent[];
  /** Whether the relay ended the request with EOSE (not CLOSED, not silence)
   *  and everything before it was read. */
  complete: boolean;
}

const UNANSWERED: RelayAnswer = { events: [], complete: false };

/** One request to one relay: what it sent before EOSE, the deadline or a
 *  close. Never rejects. */
function askRelay(url: string, filters: Array<Record<string, unknown>>, deadline: number): Promise<RelayAnswer> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = openSocket(url);
    } catch {
      resolve(UNANSWERED);
      return;
    }
    const sub = `share-${Math.random().toString(36).slice(2, 10)}`;
    const events: PublicEvent[] = [];
    let complete = false;
    let subscribed = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (subscribed && !complete && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(["CLOSE", sub]));
        ws.close();
      } catch {
        // already closed
      }
      resolve({ events, complete });
    };
    const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
    ws.onopen = () => {
      try {
        ws.send(JSON.stringify(["REQ", sub, ...filters]));
        subscribed = true;
      } catch {
        finish();
      }
    };
    ws.onerror = () => finish();
    ws.onclose = () => finish();
    ws.onmessage = (msg: MessageEvent) => {
      if (done) return;
      // Left unread, so what this relay holds stays unknown.
      if (typeof msg.data !== "string" || msg.data.length > MAX_MESSAGE_CHARS) {
        finish();
        return;
      }
      let data: unknown;
      try {
        data = JSON.parse(msg.data);
      } catch {
        return;
      }
      if (!Array.isArray(data) || data[1] !== sub) return;
      if (data[0] === "EOSE") {
        complete = true;
        finish();
        return;
      }
      if (data[0] === "CLOSED") {
        finish();
        return;
      }
      if (data[0] !== "EVENT" || events.length >= MAX_EVENTS_PER_RELAY) return;
      const ev = data[2];
      if (isEventShape(ev) && verifyEvent(ev)) events.push(ev);
    };
  });
}

async function dialable(url: string): Promise<boolean> {
  if (!config.isProduction) return true;
  if (!url.startsWith("wss://")) return false;
  const check = await checkDialTarget(url);
  return check.ok;
}

/** `askRelay` behind the dial check, which counts against the same deadline
 *  (a DNS lookup that hangs must not hold the request past its budget). */
async function ask(url: string, filters: Array<Record<string, unknown>>, deadline: number): Promise<RelayAnswer> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return UNANSWERED;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ok = await Promise.race([
    dialable(url).catch(() => false),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), remaining);
    }),
  ]);
  clearTimeout(timer);
  return ok ? askRelay(url, filters, deadline) : UNANSWERED;
}

async function lookup(t: FetchTarget): Promise<PublicEvent | null> {
  const started = Date.now();
  const deadline = started + BUDGET_MS;
  const relays = relaysFor(t.relays);
  if (relays.length === 0) return null;

  // 1. The event (and its author's deletions, when the link names the author).
  const first = await Promise.all(relays.map((url) => ask(url, filtersFor(t), started + FIND_MS)));
  if (t.type === "address" && first.some((a) => !a.complete)) return null;
  let best: PublicEvent | null = (t.type === "address" && t.inHand) || null;
  for (const { events } of first) {
    for (const ev of events) {
      if (ev.kind !== 5 && matches(t, ev) && (!best || ev.created_at > best.created_at)) best = ev;
    }
  }
  if (!best || !passesCodeGate(best)) return null;
  const target = best;

  // 2. Every relay says which deletions of it it holds from its author. A
  //    relay whose first answer already covered that author is not asked
  //    again; any relay that doesn't answer to EOSE counts as a deletion.
  //    For an address, the found version's id is new information: its
  //    author may have deleted that version by `e` tag, so always ask.
  const askedFirst = t.type === "event" && askedDeletionsOf(t) === target.pubkey;
  const secondFilters =
    t.type === "event"
      ? [deletionFilter(t, target.pubkey)]
      : [deletionFilter(t, target.pubkey), { kinds: [5], authors: [target.pubkey], "#e": [target.id], limit: 10 }];
  const deletionAnswers = await Promise.all(
    relays.map((url, i) => (askedFirst && first[i].complete ? first[i] : ask(url, secondFilters, deadline))),
  );
  if (deletionAnswers.some((a) => !a.complete)) return null;
  if (deletionAnswers.some((a) => a.events.some((d) => deletes(t, target, d)))) return null;
  return { ...target, created_at: Number(target.created_at) };
}

/** A public event from the allowlisted relays, or null. Never throws. */
export async function fetchPublicFromRelays(t: FetchTarget): Promise<PublicEvent | null> {
  if (!config.shareFetchOnMiss) return null;
  const event = await cachedLookup(t);
  if (!event || !passesCodeGate(event) || (await suspensionService.isSuspended(event.pubkey))) return null;
  return event;
}

async function cachedLookup(t: FetchTarget): Promise<PublicEvent | null> {
  const key = keyOf(t);
  const hit = cache.get(key);
  if (hit !== undefined) return hit === null ? null : (JSON.parse(hit) as PublicEvent);
  try {
    const event = await flight.run(key, async () => {
      if (relaysBusy()) throw BUSY;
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
    if (err === BUSY) noteStopgap();
    else remember(key, null);
    return null;
  }
}
