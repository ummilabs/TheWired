import type { NostrEvent, NostrFilter } from "../../types/nostr";
import { MAX_FUTURE_S, isValidEventStructure } from "./validation";

/**
 * How far one relay has answered one filter of a feed: the arithmetic behind
 * "Load more" (feedPager.ts), without relays and without the store.
 *
 * Relays hold different parts of a feed, so each one has its own next page,
 * which starts where its own last answer ended. Times are `created_at` seconds.
 */
export interface Position {
  /** The newest post it has sent. */
  newest: number;
  /** Its next page starts at this second and includes it, because a page can end
   *  in the middle of one. */
  next: number;
  /** How many posts of that second it has sent. They come again. */
  again: number;
  /** The newest post its last page added. */
  pageTop: number;
  /** It has nothing older. */
  done: boolean;
  /** What it had sent before, when more was posted since than one page holds: it
   *  has not sent what lies in between yet. */
  below?: Position;
}

const NOTHING: Position = { newest: 0, next: 0, again: 0, pageTop: 0, done: true };

function bottomOf(times: number[]): Pick<Position, "next" | "again"> {
  const next = Math.min(...times);
  return { next, again: times.filter((t) => t === next).length };
}

/** Nothing is missing in between any more once the relay has sent something
 *  older than the newest post from before. The same second is not enough: the
 *  page may have ended in it. */
function join(p: Position): Position {
  const { below } = p;
  if (!below || (p.next >= below.newest && p.next > below.next)) return p;
  const deeper = p.next < below.next ? p : below;
  return { ...deeper, newest: Math.max(p.newest, below.newest), below: undefined };
}

/** After an answer that starts with the newest posts: the first one, a refresh,
 *  a reconnect. `times` is empty only if the relay sent nothing at all. */
export function afterTop(was: Position | undefined, times: number[], now: number): Position {
  if (times.length === 0) return was ?? NOTHING;
  const pageTop = Math.max(...times);
  return join({
    ...bottomOf(times),
    pageTop,
    // A post dated ahead of time must not pass for the newest until then.
    newest: Math.min(pageTop, now),
    done: false,
    // One unsent stretch is enough to remember. Below it posts may come again.
    below: was?.newest ? { ...was, below: undefined } : undefined,
  });
}

/** After the page that was asked for with `until: was.next`. An answer shorter
 *  than its limit proves nothing (relays have limits of their own), an empty one
 *  does. */
export function afterPage(was: Position, times: number[]): Position {
  if (times.length === 0) return { ...was, done: true, below: undefined };
  const older = times.filter((t) => t < was.next);
  const known = times.length - older.length <= was.again;
  if (known && older.length === 0) {
    // Only what it had sent of this second: on to the one before. A relay that
    // sends no more at a time would be asked for the same posts for ever.
    return join({ ...was, next: was.next - 1, again: 0, done: was.next <= 0 });
  }
  return join({ ...was, ...bottomOf(times), pageTop: known ? Math.max(...older) : was.next });
}

/** After a post that was published while the subscription was open. */
export function afterLive(was: Position, time: number, now: number): Position {
  return { ...was, newest: Math.max(was.newest, Math.min(time, now)) };
}

/** The request for a relay's next `size` posts, or for its newest ones if it has
 *  not answered yet. Not for posts so far ahead of time that we drop them: a
 *  page full of those would hide the rest. */
export function pageOf(filter: NostrFilter, p: Position | undefined, size: number, now: number): NostrFilter {
  return { ...filter, until: p ? p.next : now + MAX_FUTURE_S, limit: size + (p?.again ?? 0) };
}

/** When the posts that match the request were made. A relay may send anything:
 *  what was not asked for says nothing about how far it got. */
export function timesOf(filter: NostrFilter, events: NostrEvent[]): number[] {
  return events.filter((e) => isValidEventStructure(e) && matches(filter, e)).map((e) => e.created_at);
}

/** Whether a post is what the request asks for. */
export function matches(filter: NostrFilter, e: NostrEvent): boolean {
  if (filter.kinds && !filter.kinds.includes(e.kind)) return false;
  if (filter.authors && !filter.authors.includes(e.pubkey)) return false;
  if (filter.until !== undefined && e.created_at > filter.until) return false;
  return Object.entries(filter).every(
    ([key, values]) => key[0] !== "#" || e.tags.some((t) => t[0] === key.slice(1) && values?.includes(t[1])),
  );
}
