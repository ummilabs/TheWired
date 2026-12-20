import { store } from "@/store";
import {
  followedThreads,
  markReleasesSeen,
  setActivitySeenAt,
  type WatchEntry,
} from "@/store/slices/notificationSlice";
import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import type { StampMap } from "@ishtarservices/core";
import { subscriptionManager, type EoseInfo } from "@/lib/nostr/subscriptionManager";
import { EVENT_KINDS, type NostrEvent, type NostrFilter } from "@/types/nostr";
import { RELEASE_KINDS, releaseAddress } from "./classify";
import { closeFeedWindow, markFeedCaughtUp, openFeedWindow } from "./feedWindow";
import { replayEarly, resetActivity } from "./activityNotifications";
import { startSubscriptionSync } from "../subscriptions/subscriptionSync";
import { startThreadSubsSync } from "../subscriptions/threadSubsSync";

/**
 * The subscriptions that bring in activity on the account: replies and
 * mentions, reactions, reposts and zap receipts that tag it; and the posts
 * and releases of the people it subscribes to. Started after sign-in
 * (performLogin loads this chunk), stopped on sign-out or account switch,
 * together with the sync of the subscription list. Events reach the
 * evaluator through the normal pipeline (verify → dedup → index →
 * evaluateNotification); this module only decides what to ask relays for and
 * from when.
 */

/** First run on a device: how far back to list (as read). */
export const FIRST_RUN_LOOKBACK_SEC = 2 * 24 * 60 * 60;
/** Overlap with the last session, for events relays received late. */
export const OVERLAP_SEC = 10 * 60;
/** The furthest back a catch-up goes after a long time away. */
export const MAX_CATCH_UP_SEC = 14 * 24 * 60 * 60;
const CATCH_UP_LIMIT = 300;
/** Authors (or thread roots) per filter of the people and thread subscriptions. */
export const WATCHED_AUTHORS_PER_FILTER = 250;
const WATCHED_LIMIT = 200;
const RESUBSCRIBE_DEBOUNCE_MS = 1_000;

export const WATCHED_FILTER_KINDS = [EVENT_KINDS.SHORT_TEXT, 31683, 33123];

/** What is addressed to me (replies, mentions, zaps) and what only lists
 *  quietly (reactions, reposts) are asked for separately, so a popular
 *  note's reactions cannot use up the catch-up limit of its replies. */
export const ADDRESSED_KINDS = [EVENT_KINDS.SHORT_TEXT, EVENT_KINDS.ZAP_RECEIPT];
export const QUIET_KINDS = [EVENT_KINDS.REPOST, EVENT_KINDS.REACTION, 16];

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function activityFilters(pubkey: string, since: number): NostrFilter[] {
  return [
    { kinds: ADDRESSED_KINDS, "#p": [pubkey], since, limit: CATCH_UP_LIMIT },
    { kinds: QUIET_KINDS, "#p": [pubkey], since, limit: CATCH_UP_LIMIT },
  ];
}

/** Only an answer from every relay asked says everything is in. */
/** Did every relay the request reached answer? A relay that was down never
 *  got it (it is not counted in `sentTo`), so it does not hold the answer
 *  back; one that got it and stayed silent past the wait does. */
export function isCompleteAnswer(info: EoseInfo): boolean {
  if (info.reason === "all-eose") return info.sentTo === undefined || info.sentTo > 0;
  return info.reason === "timeout" && info.sentTo !== undefined && info.sentTo > 0 && info.silent === 0;
}

/** How long a catch-up waits for slow relays before judging the answer. */
const CATCH_UP_WAIT_MS = 20_000;

/** What to ask for the people I subscribe to: their notes and releases,
 *  from the later of the window's floor and when I subscribed to them. */
export function watchedFilters(watched: Record<string, WatchEntry>, floor: number): NostrFilter[] {
  const authors = Object.keys(watched).sort();
  const filters: NostrFilter[] = [];
  for (let i = 0; i < authors.length; i += WATCHED_AUTHORS_PER_FILTER) {
    const chunk = authors.slice(i, i + WATCHED_AUTHORS_PER_FILTER);
    const since = Math.max(floor, Math.min(...chunk.map((a) => watched[a].since)));
    filters.push({ kinds: WATCHED_FILTER_KINDS, authors: chunk, since, limit: WATCHED_LIMIT });
  }
  return filters;
}


/** Replies in the threads I follow, from when I began following each. */
export function threadFilters(subs: StampMap, floor: number): NostrFilter[] {
  const roots = followedThreads(subs).sort();
  const filters: NostrFilter[] = [];
  for (let i = 0; i < roots.length; i += WATCHED_AUTHORS_PER_FILTER) {
    const chunk = roots.slice(i, i + WATCHED_AUTHORS_PER_FILTER);
    const since = Math.max(floor, Math.min(...chunk.map((r) => subs[r])));
    filters.push({ kinds: [EVENT_KINDS.SHORT_TEXT], "#e": chunk, since, limit: WATCHED_LIMIT });
  }
  return filters;
}

/** How long one page of a release prime waits for relays. */
const PRIME_WAIT_MS = 10_000;
/** Releases asked per page, and pages asked per author chunk at most. */
const PRIME_LIMIT = 500;
const PRIME_PAGES = 6;

/** The mark a fully primed author leaves among the remembered addresses. */
export const primedMark = (pubkey: string) => `primed:${pubkey}`;

/** People whose releases were never fully remembered. */
export function unprimedAuthors(authors: string[], seen: Record<string, true>): string[] {
  return authors.filter((a) => !Object.prototype.hasOwnProperty.call(seen, primedMark(a)));
}

/** One page from the read relays: what came, and whether every relay that
 *  got the request answered within the wait. */
function fetchPage(
  filter: NostrFilter,
  urls: string[],
  onSub: (id: string | null) => void,
): Promise<{ events: NostrEvent[]; complete: boolean }> {
  return new Promise((resolve) => {
    const events = new Map<string, NostrEvent>();
    const pending = new Set(urls.map((u) => normalizeRelayUrl(u) ?? u));
    let subId: string | null = null;
    let finished = false;
    const done = (complete: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (subId) relayManager.closeSubscription(subId);
      onSub(null);
      resolve({ events: [...events.values()], complete });
    };
    const timer = setTimeout(() => done(false), PRIME_WAIT_MS);
    subId = relayManager.subscribe({
      filters: [filter],
      relayUrls: urls,
      onEvent: (event) => {
        const e = event as NostrEvent;
        events.set(e.id, e);
      },
      onEOSE: (_id, relayUrl) => {
        pending.delete(normalizeRelayUrl(relayUrl) ?? relayUrl);
        if (pending.size === 0) done(true);
      },
    });
    onSub(subId);
  });
}

/**
 * Remember the releases people already had when they were subscribed to: a
 * track's `created_at` is its latest edit, so without this an edit of an old
 * track would be announced as a release. Only versions from before the
 * subscription are remembered (a later one cannot be told from a new
 * release). Asked of the relays directly (the pipeline would drop events
 * this session already met), paged for large catalogues; an author counts as
 * primed only when every relay answered. Returns stop.
 */
export function primeReleases(authors: string[]): () => void {
  const urls = relayManager.getReadRelays().map((c) => c.url);
  if (authors.length === 0 || urls.length === 0) return () => {};
  let stopped = false;
  let current: string | null = null;

  const primeChunk = async (chunk: string[]): Promise<string[] | null> => {
    const sinceOf = (pubkey: string) => store.getState().notifications.watched[pubkey]?.since;
    const found = new Set<string>();
    let until: number | undefined;
    for (let page = 0; page < PRIME_PAGES; page++) {
      const filter: NostrFilter = { kinds: [...RELEASE_KINDS], authors: chunk, limit: PRIME_LIMIT };
      if (until !== undefined) filter.until = until;
      const { events, complete } = await fetchPage(filter, urls, (id) => (current = id));
      if (stopped) return null;
      for (const e of events) {
        const since = chunk.includes(e.pubkey) ? sinceOf(e.pubkey) : undefined;
        const address = releaseAddress(e);
        if (address && since !== undefined && e.created_at < since) found.add(address);
      }
      if (!complete) {
        if (found.size) store.dispatch(markReleasesSeen([...found]));
        return null;
      }
      if (events.length < PRIME_LIMIT) break;
      until = Math.min(...events.map((e) => e.created_at)) - 1;
    }
    return [...found, ...chunk.map(primedMark)];
  };

  void (async () => {
    for (let i = 0; i < authors.length && !stopped; i += WATCHED_AUTHORS_PER_FILTER) {
      const remembered = await primeChunk(authors.slice(i, i + WATCHED_AUTHORS_PER_FILTER));
      if (!stopped && remembered?.length) store.dispatch(markReleasesSeen(remembered));
    }
  })();

  // Stopped early (sign-out): nothing more is remembered for the next account.
  return () => {
    stopped = true;
    if (current) relayManager.closeSubscription(current);
  };
}

/** Where to start asking from, given the account's activity mark. */
export function feedStart(seenAt: number, now: number): { floor: number; firstRun: boolean } {
  if (seenAt <= 0) return { floor: now - FIRST_RUN_LOOKBACK_SEC, firstRun: true };
  return { floor: Math.max(seenAt - OVERLAP_SEC, now - MAX_CATCH_UP_SEC), firstRun: false };
}

/**
 * A subscription over a list the person edits (people, threads): asked
 * again, once the edits settle, when the list's keys change. Its first
 * complete answer, whichever subscription brings it, counts toward the
 * feed's catch-up.
 */
function listSubscription<T>(opts: {
  select: () => T;
  keysOf: (list: T) => string[];
  filtersOf: (list: T) => NostrFilter[];
  onCaughtUp: (info: EoseInfo) => void;
  live: () => boolean;
}): () => void {
  let subId: string | null = null;
  let caughtUp = false;
  const answered = (info: EoseInfo) => {
    if (caughtUp || !isCompleteAnswer(info)) return;
    caughtUp = true;
    opts.onCaughtUp(info);
  };
  let lastKeys = opts.keysOf(opts.select()).sort().join(",");
  const subscribe = () => {
    if (subId) subscriptionManager.close(subId);
    subId = null;
    const list = opts.select();
    lastKeys = opts.keysOf(list).sort().join(",");
    const filters = opts.filtersOf(list);
    if (filters.length === 0) {
      answered({ reason: "all-eose" });
      return;
    }
    subId = subscriptionManager.subscribe({ filters, onEOSE: answered, timeoutMs: CATCH_UP_WAIT_MS });
  };
  subscribe();

  let last = opts.select();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stopStore = store.subscribe(() => {
    const list = opts.select();
    if (list === last) return;
    last = list;
    if (opts.keysOf(list).sort().join(",") === lastKeys) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (opts.live()) subscribe();
    }, RESUBSCRIBE_DEBOUNCE_MS);
  });

  return () => {
    stopStore();
    if (timer) clearTimeout(timer);
    if (subId) subscriptionManager.close(subId);
    subId = null;
  };
}

export function startNotificationFeed(pubkey: string): () => void {
  if (store.getState().identity.pubkey !== pubkey) return () => {};

  const liveFrom = nowSec();
  const { floor, firstRun } = feedStart(store.getState().notifications.activitySeenAt, liveFrom);
  openFeedWindow({ pubkey, floor, liveFrom, firstRun });

  let stopped = false;
  const current = () => !stopped && store.getState().identity.pubkey === pubkey;

  // Activity met before the window opened (other subscriptions run first).
  replayEarly(pubkey);

  // The activity mark moves to the session start once every subscription
  // has had a complete answer: the next sign-in starts from there. An
  // incomplete one (a relay that never answered, no relay connected) leaves
  // the mark where it was, and the next sign-in asks again from there.
  let catchUps = 3;
  const caughtUp = (info: EoseInfo) => {
    if (!isCompleteAnswer(info) || !current()) return;
    if (--catchUps > 0) return;
    store.dispatch(setActivitySeenAt(liveFrom - 60));
    markFeedCaughtUp(pubkey);
  };

  const activitySub = subscriptionManager.subscribe({
    filters: activityFilters(pubkey, floor),
    onEOSE: caughtUp,
    timeoutMs: CATCH_UP_WAIT_MS,
  });

  // Their releases as they stand, remembered before any can be announced.
  // (Run each time the list is asked for: at the start and after an edit.)
  const primes: Array<() => void> = [];
  const primed = new Set<string>();
  const prime = () => {
    const { watched, releasesSeen } = store.getState().notifications;
    const authors = unprimedAuthors(Object.keys(watched), releasesSeen).filter((a) => !primed.has(a));
    for (const a of authors) primed.add(a);
    if (authors.length) primes.push(primeReleases(authors));
  };

  // People I subscribe to; a removed author's late events are dropped by
  // the classifier anyway.
  const stopWatched = listSubscription({
    select: () => store.getState().notifications.watched,
    keysOf: (watched) => Object.keys(watched),
    filtersOf: (watched) => {
      prime();
      return watchedFilters(watched, floor);
    },
    onCaughtUp: caughtUp,
    live: current,
  });

  // Threads I follow.
  const stopThreads = listSubscription({
    select: () => store.getState().notifications.threadSubs,
    keysOf: followedThreads,
    filtersOf: (subs) => threadFilters(subs, floor),
    onCaughtUp: caughtUp,
    live: current,
  });

  const stopSync = startSubscriptionSync(pubkey);
  const stopThreadSync = startThreadSubsSync(pubkey);

  return () => {
    stopped = true;
    subscriptionManager.close(activitySub);
    stopWatched();
    for (const stop of primes) stop();
    stopThreads();
    stopSync();
    stopThreadSync();
    closeFeedWindow(pubkey);
    resetActivity();
  };
}
