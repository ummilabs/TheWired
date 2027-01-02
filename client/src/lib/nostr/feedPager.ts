import { LRUCache } from "lru-cache";
import { store } from "../../store";
import { indexSpaceFeeds } from "../../store/slices/eventsSlice";
import { clearFeedMeta, setLoaded, setLoadingMore, setLoadMoreError, setRefreshing, setWaiting } from "../../store/slices/feedSlice";
import { FRIENDS_FEED_ID } from "../../features/friends/friendsFeedConstants";
import type { NostrEvent, NostrFilter } from "../../types/nostr";
import { currentCopies, indexFeedAnswer, processIncomingEvent } from "./eventPipeline";
import { afterLive, afterPage, afterTop, matches, pageOf, timesOf, type Position } from "./feedPosition";
import { INDEXER_URL_SET, relayManager } from "./relayManager";
import { normalizeRelayUrl } from "./relayUrl";
import { subscriptionManager } from "./subscriptionManager";

/**
 * How far every feed has been loaded, relay by relay: the channels of a space,
 * the Friends Feed and the tabs of a profile.
 *
 * Relays hold different parts of a feed and answer a page with what THEY hold.
 * So each relay has its own position in each filter, moved only by its own
 * answers to this feed, and its next page starts there (feedPosition.ts). The
 * list on screen ends where every relay that has more to give has come down to.
 * Posts below that may be in the store already, from a small relay or a quote,
 * but with others missing in between: they show when the reader gets there.
 *
 * A relay can be above the end of the list: it connected late, was silent for a
 * while, or more was posted than one page holds. It comes down by itself, in
 * bigger pages, and the end stays where it is. Only if it answers and still does
 * not get there does the list end at that relay instead.
 *
 * A feed pages through the request it was opened with. With another one
 * (somebody followed, reposts switched on) the positions say nothing: every
 * relay starts at the top again and comes down to where the list ended, so what
 * the change adds is filled in there as well.
 *
 * The positions live here and not in the store, because nothing on screen reads
 * them. The store gets the end of the list and whether there is more.
 */
interface Feed {
  /** Its key in `feed.meta`. */
  key: string;
  questions: { slots: Slot[]; relayUrls?: string[] }[];
  /** Where the list ends. 0: nowhere yet, no relay has sent a post, so what is
   *  known shows. 1: at the bottom. */
  end: number;
  /** Until then a relay's first page can still move the end up. */
  openUntil: number;
  /** Relays that are being asked for older posts, and whether they answered. */
  asking: Map<string, Promise<boolean>>;
  /** Somebody clicked "Load more" when the list ended at `start`. */
  waiting?: { start: number; done: () => void };
  /** See FeedOptions. */
  takes?: (post: NostrEvent) => boolean;
  /** With `takes`: the list is being put together, and no post has to wait. */
  filling: boolean;
  /** Posts that came in live and were not looked at yet, by relay. */
  arrived: Map<string, NostrEvent[]>;
}

export interface FeedOptions {
  /**
   * For a feed without a list of authors: which posts belong in it. The pipeline
   * files posts by author, and here nothing but the answer itself says that a
   * post belongs. So what a relay sends for this feed, and only that, is filed
   * in it. A post from elsewhere is not: it may be on none of these relays.
   *
   * Anybody can post in it at any time. What is newer than the list waits until
   * the reader asks for it, or the list would move under their eyes. That goes
   * for somebody who comes back to it, too.
   */
  takes?: (post: NostrEvent) => boolean;
  /** The reader asks for what is new: nothing has to wait. */
  refresh?: boolean;
}

/** One filter, and how far each relay has answered it: none before it has. */
interface Slot {
  filter: NostrFilter;
  positions: Map<string, Position>;
  /** Relays that may have newer posts than they have sent: their last answer did
   *  not tell. */
  unsure: Set<string>;
}

/** A slot's filter as it was sent. */
interface Asked {
  slot: Slot;
  filter: NostrFilter;
  /** For the newest posts, not for a page further down. */
  top: boolean;
}

/** One REQ of a feed. `limit` is one page. Without `relayUrls` it goes to the
 *  person's own read relays. */
export interface FeedQuestion {
  filters: NostrFilter[];
  relayUrls?: string[];
}

/** Nobody waits longer than this for the other relays once one has answered. */
const SLOW_RELAY_MS = 5_000;
/** A page that takes longer was not answered. */
const PAGE_TIMEOUT_MS = 30_000;
/** How long a page waits for a relay that is reconnecting. */
const RECONNECT_GRACE_MS = 4_000;
/** Page size for a relay that is above the end of the list. */
const CATCH_UP_SIZE = 200;
/** Requests one relay gets in a row to come down to the end of the list. */
const MAX_REQUESTS = 5;
/** How long posts that come in live are collected before they are looked at. */
const ARRIVALS_MS = 500;
/** Feeds whose positions are remembered: mostly profiles that were visited. */
const MAX_FEEDS = 200;

const feeds = new LRUCache<string, Feed>({
  max: MAX_FEEDS,
  dispose: (_feed, key, reason) => {
    if (reason === "evict") store.dispatch(clearFeedMeta(key));
  },
});

const now = () => Math.floor(Date.now() / 1000);

const isOpen = (feed: Feed) => feeds.peek(feed.key) === feed;

const relaysOf = ({ relayUrls }: Feed["questions"][number]) =>
  (relayUrls ?? relayManager.getOwnReadRelays()).filter((url) => !relayManager.isSessionDropped(url));

const isAbove = (feed: Feed, p: Position) => !!feed.end && !p.done && p.next > feed.end && Date.now() >= feed.openUntil;

/** Work out where the list ends, `without` waiting for relays that do not
 *  answer, and tell the store. */
function settle(feed: Feed, without: string[] = []): void {
  if (!isOpen(feed)) return;
  let end = 0;
  let answered = false;
  let hasMore = false;
  /** A relay has not answered yet, or is on its way down to the end. */
  let behind = false;
  /** A relay at the new end is still being asked. */
  let moving = false;
  for (const question of feed.questions) {
    const urls = relaysOf(question);
    // Only these relays have it, as with a space's own. While none of them has
    // answered, nobody can say that this is all.
    if (question.relayUrls && urls.length > 0 && question.slots.some((s) => s.positions.size === 0)) hasMore = true;
    for (const url of urls) {
      for (const { positions } of question.slots) {
        const p = positions.get(url);
        answered ||= !!p;
        if (p ? p.done : !relayManager.isConnected(url)) continue;
        hasMore = true;
        if (without.includes(url)) continue;
        if (!p || isAbove(feed, p)) behind = true;
        else if (p.next >= end) {
          moving = (moving && p.next === end) || feed.asking.has(url);
          end = p.next;
        }
      }
    }
  }
  hasMore ||= !answered;
  if (end && !feed.end) feed.openUntil = Date.now() + SLOW_RELAY_MS;
  // With no relay left at the end, the list goes to the bottom. Not while one is
  // on its way: it may take their place.
  if (end || (answered && !behind)) feed.end = end || Math.min(feed.end, 1);
  store.dispatch(setLoaded({ contextId: feed.key, loadedTo: hasMore ? feed.end : 0, hasMore }));

  const { waiting } = feed;
  if (waiting && (!hasMore || (feed.end !== waiting.start && !moving))) waiting.done();
}

/** Take in one relay's answer to a REQ. False if it says nothing about how far
 *  the relay is.
 *
 *  A relay may send anything. What was not asked for, or is not what its
 *  signature says, counts as not sent, so a relay that lies about its posts
 *  moves only its own position, and one that always adds something still comes
 *  to its end. */
async function take(feed: Feed, url: string, asked: Asked[], events: NostrEvent[]): Promise<boolean> {
  // The subscription has handed them to the pipeline already. Doing it again
  // waits until it is through with them.
  const genuine = await Promise.all(events.map((e) => processIncomingEvent(e, url).catch(() => undefined)));
  if (!isOpen(feed)) return false;
  const posts = events.filter((_, i) => genuine[i]);
  indexFeedAnswer(posts, !feed.takes && feed.key.startsWith(FRIENDS_FEED_ID));
  if (feed.takes) sortIn(feed, belonging(feed, posts));

  // A post we have is dated by our copy: only that one was checked.
  const { entities } = store.getState().events;
  const times = asked.map((a) => timesOf(a.filter, posts.map((e) => entities[e.id] ?? e)));
  const some = times.some((t) => t.length > 0);
  // Some could not be checked, and to go on from here would leave them out. Or the
  // newest posts are all dated far ahead of time, and hide those below.
  const tellsNothing = genuine.includes(undefined) || (events.length > 0 && !some && asked[0].filter.until === undefined);
  asked.forEach(({ slot: { positions, unsure }, filter, top }, i) => {
    // The other filters got posts and this one none: the relay may have cut its
    // answer short. It has to be asked for this one alone before that counts.
    if (tellsNothing || (some && times[i].length === 0)) {
      if (top) unsure.add(url);
      return;
    }
    const p = positions.get(url);
    if (top) {
      unsure.delete(url);
      positions.set(url, afterTop(p, times[i], now()));
    }
    // Otherwise it has moved in the meantime, after a reconnect.
    else if (p?.next === filter.until) positions.set(url, afterPage(p!, times[i]));
  });
  if (tellsNothing) return false;
  settle(feed);
  // So much was posted since that the list ends above what was in it.
  if (feed.takes && feed.end > newestIn(feed)) file(feed, waitingIn(feed));
  return true;
}

/** Those among `posts` that belong in a feed without a list of authors. */
function belonging(feed: Feed, posts: NostrEvent[]): string[] {
  const filters = feed.questions.flatMap((q) => q.slots.map((s) => s.filter));
  return currentCopies(posts)
    .filter((e) => filters.some((f) => matches(f, e)) && feed.takes!(e))
    .map((e) => e.id);
}

const waitingIn = (feed: Feed) => store.getState().feed.meta[feed.key]?.waiting ?? [];

/** Put posts in the list of a feed without a list of authors. */
function file(feed: Feed, ids: string[]): void {
  if (ids.length === 0) return;
  store.dispatch(indexSpaceFeeds(ids.map((eventId) => ({ contextId: feed.key, eventId }))));
  const waiting = waitingIn(feed);
  const left = waiting.filter((id) => !ids.includes(id));
  if (left.length < waiting.length) store.dispatch(setWaiting({ contextId: feed.key, ids: left }));
}

/** When the newest post of the list was made. 0: it is empty. */
function newestIn(feed: Feed): number {
  const { entities, spaceFeeds } = store.getState().events;
  return (spaceFeeds[feed.key] ?? []).reduce((newest, id) => Math.max(newest, entities[id]?.created_at ?? 0), 0);
}

/** Posts of an answer: what is newer than the list waits, unless the list is
 *  only being put together. */
function sortIn(feed: Feed, ids: string[]): void {
  const newest = feed.filling ? 0 : newestIn(feed);
  if (!newest) return file(feed, ids);
  const { entities } = store.getState().events;
  const isNew = (id: string) => entities[id].created_at > newest;
  file(feed, ids.filter((id) => !isNew(id)));
  hold(feed, ids.filter(isNew));
}

/** Let posts wait that are not in the list. The person's own show at once, and
 *  so does any in an empty list. */
function hold(feed: Feed, ids: string[]): void {
  const { events, identity } = store.getState();
  const listed = events.spaceFeeds[feed.key] ?? [];
  const waiting = waitingIn(feed);
  const known = new Set([...listed, ...waiting]);
  const fresh = ids.filter((id) => !known.has(id));
  const wait = listed.length === 0 ? [] : fresh.filter((id) => events.entities[id].pubkey !== identity.pubkey);
  if (wait.length > 0) store.dispatch(setWaiting({ contextId: feed.key, ids: [...waiting, ...wait] }));
  file(feed, fresh.filter((id) => !wait.includes(id)));
}

/** Look at what came in live. */
async function takeArrivals(feed: Feed): Promise<void> {
  const arrived = [...feed.arrived].flatMap(([url, events]) => events.map((event) => ({ url, event })));
  feed.arrived.clear();
  const genuine = await Promise.all(arrived.map(({ url, event }) => processIncomingEvent(event, url).catch(() => undefined)));
  if (!isOpen(feed)) return;
  const ids = belonging(feed, arrived.filter((_, i) => genuine[i]).map((a) => a.event));
  // Two relays may have sent the same.
  hold(feed, [...new Set(ids)]);
}

/** The reader wants to see what came in since. */
export function showWaiting(key: string): void {
  const feed = feeds.get(key);
  if (feed) file(feed, waitingIn(feed));
}

/** Send one REQ to one relay. False if it did not answer. */
async function ask(feed: Feed, url: string, asked: Asked[]): Promise<boolean> {
  let answer: NostrEvent[] | undefined;
  await subscriptionManager.subscribeOnce({
    filters: asked.map((a) => a.filter),
    relayUrls: [url],
    timeoutMs: PAGE_TIMEOUT_MS,
    // The person clicked and waits: on a relay whose cap is full it borrows a slot.
    priority: feed.waiting ? "page" : "view",
    onAnswer: (_url, events) => { answer = events; },
  });
  return !!answer && take(feed, url, asked, answer);
}

/** Ask one relay for what the list needs of it: its newest posts if they are not
 *  known yet, everything down to the end of the list if it is above that, and for
 *  "Load more" the page after the one that reached the end. */
async function pull(feed: Feed, url: string): Promise<boolean> {
  const start = feed.waiting?.start || Infinity;
  const slots = () => feed.questions.filter((q) => relaysOf(q).includes(url)).map((q) => q.slots);
  for (let n = 0; n < MAX_REQUESTS; n++) {
    const requests = slots()
      .map((all) =>
        all.flatMap((slot): Asked[] => {
          const p = slot.positions.get(url);
          const top = !p || slot.unsure.has(url);
          if (top) return [{ slot, top, filter: pageOf(slot.filter, undefined, slot.filter.limit!, now()) }];
          const above = isAbove(feed, p);
          if (p.done || (!above && p.pageTop < start)) return [];
          return [{ slot, top, filter: pageOf(slot.filter, p, above ? CATCH_UP_SIZE : slot.filter.limit!, now()) }];
        }),
      )
      .filter((asked) => asked.length > 0);
    if (requests.length === 0) return true;
    if (n === 0 && !(await relayManager.waitForConnection(url, RECONNECT_GRACE_MS))) return false;
    if ((await Promise.all(requests.map((asked) => ask(feed, url, asked)))).includes(false)) return false;
  }
  for (const { positions } of slots().flat()) {
    const p = positions.get(url);
    if (p && isAbove(feed, p)) feed.end = p.next;
  }
  return true;
}

/** `pull`, one at a time per relay: one that is under way may have been started
 *  for less. */
async function request(feed: Feed, url: string): Promise<boolean> {
  await feed.asking.get(url);
  let run = feed.asking.get(url);
  if (!run) {
    run = pull(feed, url)
      .catch(() => false)
      .finally(() => {
        feed.asking.delete(url);
        settle(feed);
      });
    feed.asking.set(url, run);
  }
  return run;
}

/**
 * Open the live subscriptions behind a feed, one per question, and return their
 * ids. They bring the newest posts, now and after every reconnect, and what is
 * published from then on. Opening it again is a refresh.
 */
export function openFeed(key: string, asked: FeedQuestion[], { takes, refresh }: FeedOptions = {}): string[] {
  const questions = asked.map(({ filters, relayUrls }): Feed["questions"][number] => ({
    slots: filters.map((filter) => ({ filter, positions: new Map(), unsure: new Set() })),
    relayUrls: relayUrls?.map((url) => normalizeRelayUrl(url) ?? url).filter((url) => !INDEXER_URL_SET.has(url)),
  }));
  const filtersOf = (of: Feed["questions"]) => JSON.stringify(of.map((q) => q.slots.map((s) => s.filter)));
  const was = feeds.get(key);
  let feed: Feed;
  if (was && filtersOf(was.questions) === filtersOf(questions)) {
    feed = was;
    feed.questions.forEach((q, i) => { q.relayUrls = questions[i].relayUrls; });
  } else {
    feed = { key, questions, end: was?.end ?? 0, openUntil: was?.openUntil ?? 0, asking: new Map(), filling: false, arrived: new Map() };
    feeds.set(key, feed);
    store.dispatch(setLoadingMore({ contextId: key, value: false }));
  }
  feed.takes = takes;
  if (refresh) showWaiting(key);
  feed.filling = refresh || newestIn(feed) === 0;
  store.dispatch(setRefreshing({ contextId: key, value: true }));
  settle(feed);

  let opening = questions.length;
  const landing: Promise<unknown>[] = [];
  return feed.questions.map(({ slots, relayUrls }) => {
    /** By relay: settles once its last answer has been taken in. */
    const taken = new Map<string, Promise<unknown>>();
    return subscriptionManager.subscribe({
      filters: slots.map((s) => s.filter),
      relayUrls,
      ownRelays: true,
      priority: "view",
      onAnswer: (url, events) => {
        const answer = take(feed, url, slots.map((slot) => ({ slot, filter: slot.filter, top: true })), events).catch(() => false);
        taken.set(url, answer);
        const landed = answer
          .then(() => request(feed, url))
          .then((answered) => {
            // What lies between its newest posts and the rest of the list is missing.
            if (!answered && isOpen(feed)) store.dispatch(setLoadMoreError({ contextId: key, value: noAnswer([url]) }));
          });
        if (opening > 0) landing.push(landed);
      },
      onLive: (url, event) => {
        if (feed.takes) {
          if (feed.arrived.size === 0) setTimeout(() => void takeArrivals(feed), ARRIVALS_MS);
          feed.arrived.set(url, [...(feed.arrived.get(url) ?? []), event]);
        }
        // Not before the answer is in: that one still has to come down to the
        // newest post from before, and this is none.
        void taken.get(url)?.then(() => {
          for (const { filter, positions, unsure } of slots) {
            const p = positions.get(url);
            if (p && !unsure.has(url) && timesOf(filter, [event]).length > 0) positions.set(url, afterLive(p, event.created_at, now()));
          }
        });
      },
      onEOSE: () => {
        if (--opening > 0) return;
        void Promise.all(landing).then(() => {
          store.dispatch(setRefreshing({ contextId: key, value: false }));
          feed.filling = false;
          // Not one relay has answered: that the list is empty says nothing.
          if (isOpen(feed) && feed.questions.every((q) => q.slots.every((s) => s.positions.size === 0 && s.unsure.size === 0))) {
            store.dispatch(setLoadMoreError({ contextId: key, value: noAnswer(feed.questions.flatMap(relaysOf)) }));
          }
        });
      },
    });
  });
}

/** Why `urls` did not answer. */
const noAnswer = (urls: string[]) => (urls.some((url) => relayManager.isConnected(url)) ? "timeout" : "unreachable");

/**
 * The next page of a feed: every relay whose posts are used up sends more, from
 * its own position.
 *
 * A relay that has more and does not answer holds the end where it is, and the
 * person is told. If they try again and it is still silent while others answer,
 * the list goes on without it. Its posts are filled in when it is back.
 */
export async function loadMoreOf(key: string): Promise<void> {
  const feed = feeds.get(key);
  if (!feed || feed.waiting) return;
  const again = !!store.getState().feed.meta[key]?.loadMoreError;
  store.dispatch(setLoadingMore({ contextId: key, value: true }));
  feed.openUntil = 0;

  const start = feed.end;
  const urls = [...new Set(feed.questions.flatMap(relaysOf))];
  const silent = new Set(urls);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((done) => {
    feed.waiting = { start, done };
    const pulls = urls.map(async (url) => {
      if (!(await request(feed, url))) return;
      silent.delete(url);
      timer ??= setTimeout(done, SLOW_RELAY_MS);
    });
    void Promise.all(pulls).then(() => done());
  });
  clearTimeout(timer);
  feed.waiting = undefined;
  if (!isOpen(feed)) return;

  const stuck = () => feed.end === start && store.getState().feed.meta[key]?.hasMore;
  if (stuck() && again && silent.size < urls.length) settle(feed, [...silent]);
  store.dispatch(setLoadingMore({ contextId: key, value: false }));
  if (stuck() && (silent.size > 0 || urls.length === 0)) {
    store.dispatch(setLoadMoreError({ contextId: key, value: noAnswer([...silent]) }));
  }
}

/** File what a feed has brought so far once more: a channel that shows it was
 *  added or changed since. */
export function fileAgain(key: string): void {
  const { entities, spaceFeeds } = store.getState().events;
  indexFeedAnswer((spaceFeeds[key] ?? []).flatMap((id) => entities[id] ?? []), false);
}

/** Forget the feeds whose key starts with `prefix`: all of them on logout. */
export function forgetFeeds(prefix = ""): void {
  for (const key of [...feeds.keys()]) if (key.startsWith(prefix)) feeds.delete(key);
}
