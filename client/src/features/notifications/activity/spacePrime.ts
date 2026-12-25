import { store } from "@/store";
import { fetchPages } from "@/lib/nostr/relayFetch";
import { relayManager } from "@/lib/nostr/relayManager";
import { markSpacePostsSeen } from "@/store/slices/notificationSlice";
import type { NostrFilter } from "@/types/nostr";
import { SPACE_MUSIC_KINDS, spacePostAddress, spaceWantsPosts } from "./spacePosts";

/**
 * Remember the music a space set to "all" already holds before judging its
 * posts. A track carries only the time of its latest version and a relay
 * keeps only that version, so an edit of an old track looks like a new post
 * unless its address was remembered before the edit came. Each space with a
 * music channel set to "all" is asked (its host relay, paged) when the
 * session starts or the space is set to "all": the first time for all of
 * it, later only for what changed since shortly before its last complete
 * prime. Only versions from before the prime started are remembered; a later
 * one cannot be told from a new post. Posts that arrive meanwhile wait for
 * it (`afterSpacePrime`). Articles need none: they keep `published_at`.
 */

const PAGE_LIMIT = 500;
const PAGES = 6;
const WAIT_MS = 10_000;
/** How far before the last complete prime a later one starts (clock skew,
 *  late relays). */
const OVERLAP_SEC = 600;

interface Prime {
  stop(): void;
  waiting: Array<() => void>;
}

const priming = new Map<string, Prime>();
/** Spaces asked since they were last set to "all" this session. */
const asked = new Set<string>();

/** Run `then` once the space's prime ends; false when none is running. */
export function afterSpacePrime(spaceId: string, then: () => void): boolean {
  const prime = priming.get(spaceId);
  if (!prime) return false;
  prime.waiting.push(then);
  return true;
}

export function primeSpacePosts(spaceId: string, host: string): void {
  if (asked.has(spaceId)) return;
  asked.add(spaceId);
  const startedAt = Math.floor(Date.now() / 1000);
  const primedAt = store.getState().notifications.spacePostsSeen[spaceId]?.primedAt;
  let stopped = false;
  let current: string | null = null;
  const prime: Prime = {
    stop: () => {
      stopped = true;
      if (current) relayManager.closeSubscription(current);
    },
    waiting: [],
  };
  priming.set(spaceId, prime);

  const filter: NostrFilter = { kinds: [...SPACE_MUSIC_KINDS], "#h": [spaceId], limit: PAGE_LIMIT };
  if (primedAt) filter.since = primedAt - OVERLAP_SEC;
  // Written once, oldest first, so the space's newest tracks (the likeliest
  // to be edited) are the last its memory lets go.
  const known: Array<[number, string]> = [];
  void fetchPages(filter, [host], {
    pages: PAGES,
    waitMs: WAIT_MS,
    onSub: (id) => (current = id),
    stopped: () => stopped,
    onPage: (events) => {
      for (const e of events) {
        if (e.created_at >= startedAt || !e.tags.some((t) => t[0] === "h" && t[1] === spaceId)) continue;
        const address = spacePostAddress(e);
        if (address) known.push([e.created_at, address]);
      }
    },
  })
    .then((complete) => {
      if (complete === null) return;
      known.sort((a, b) => a[0] - b[0]);
      store.dispatch(
        markSpacePostsSeen({
          spaceId,
          addresses: known.map(([, address]) => address),
          ...(complete ? { primedAt: startedAt } : null),
        }),
      );
    })
    .finally(() => {
      // Stopped (sign-out): the waiting posts belong to an account that left.
      if (priming.get(spaceId) !== prime) return;
      priming.delete(spaceId);
      for (const then of prime.waiting) then();
    });
}

/** Prime the space if it was not asked since it last listed posts (a mute
 *  that ran out, or a post during the feed's debounce, changes nothing the
 *  feed watches). */
export function ensureSpacePrimed(spaceId: string): void {
  const space = store.getState().spaces.list.find((s) => s.id === spaceId);
  if (space?.hostRelay) primeSpacePosts(space.id, space.hostRelay);
}

/**
 * Prime every joined space with a music channel set to "all" that was not
 * asked since it was set so. A space that stops listing posts is forgotten
 * here, so setting it back asks again (from its last complete prime).
 */
export function primeSpacesThatListPosts(): void {
  const state = store.getState();
  for (const space of state.spaces.list) {
    if (!space.hostRelay || !spaceWantsPosts(state, space.id, ["music"])) {
      if (!priming.has(space.id)) asked.delete(space.id);
      continue;
    }
    primeSpacePosts(space.id, space.hostRelay);
  }
}

/** Stop every prime and forget this session's (sign-out, account switch). */
export function stopSpacePrimes(): void {
  for (const prime of priming.values()) prime.stop();
  priming.clear();
  asked.clear();
}
