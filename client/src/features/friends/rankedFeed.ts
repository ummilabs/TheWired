import { store } from "@/store";
import { ApiRequestError } from "@/lib/api/client";
import { getNostrFeed, type NostrFeedItem, type NostrFeedPage, type NostrFeedQuery } from "@/lib/api/feeds";
import { currentCopies, processIncomingEvent } from "@/lib/nostr/eventPipeline";
import { isValidEventStructure } from "@/lib/nostr/validation";
import { setSpaceFeed } from "@/store/slices/eventsSlice";
import {
  setLoaded,
  setLoadingMore,
  setLoadMoreError,
  setRankedAvailable,
  setRankedMissing,
  setRankedPage,
  setRefreshFailed,
  setRefreshing,
} from "@/store/slices/feedSlice";
import { EVENT_KINDS } from "@/types/nostr";
import { selectActiveChannelType } from "@/features/spaces/spaceSelectors";
import { feedOrder, shownFeedOrder, type FeedOrderId } from "./feedOrders";
import { FRIENDS_FEED_ID } from "./friendsFeedConstants";
import { selectFriendsFeedNotes } from "./friendsFeedSelectors";

/**
 * The orders of the Feed that the server makes: finished lists of notes, page
 * by page. What lib/nostr/feedPager.ts is for what relays send.
 *
 * The server says which notes and in which order, and nothing else is taken
 * from it: every note goes through the event pipeline, signature check
 * included, and what is shown is read from the store.
 *
 * One list is on screen at a time, so one request is wanted at a time. Whatever
 * starts or stops a list makes the answer still under way unwanted.
 */
interface List {
  /** Tells a new list from the one it replaces. */
  no: number;
  query: NostrFeedQuery;
  /** When it was last on screen. */
  seenAt: number;
  /** The notes in the server's order. */
  ids: Set<string>;
  next: string | null;
}

/** What to do when the server turns out to have these orders, or not to. */
type Reopen = () => void;

const PAGE_SIZE = 30;
/** Pages asked for in a row when nothing in them shows here. */
const MAX_PAGES = 5;
const REQUEST_MS = 15_000;
/** Until the server has said whether it has these orders, nothing else is on
 *  screen while it is asked. */
const FIRST_REQUEST_MS = 5_000;
/** Who comes back later than this gets a new list. */
const KEEP_MS = 60 * 60_000;

const lists = new Map<string, List>();
let made = 0;
/** The list that is being loaded. Another object: another request is wanted. */
let wanted: { key: string } | undefined;
let checking: object | undefined;
/** The list on screen. */
let open: string | undefined;

async function ask(query: NostrFeedQuery, limit: number, cursor?: string) {
  const abort = new AbortController();
  const ms = store.getState().feed.ranked === "unknown" ? FIRST_REQUEST_MS : REQUEST_MS;
  const timer = setTimeout(() => abort.abort(), ms);
  const send = () => getNostrFeed({ ...query, limit, cursor, signal: abort.signal });
  try {
    return await send().catch((err: unknown) => {
      // The API helper hands out one answer to equal requests. This one can
      // have been given that of a request whose time was up, and not its own.
      if (err instanceof DOMException && err.name === "AbortError" && !abort.signal.aborted) return send();
      throw err;
    });
  } finally {
    clearTimeout(timer);
  }
}

/** The server makes none of these orders. */
const hasNone = (err: unknown) => err instanceof ApiRequestError && err.status === 404;

/** The server says that it does not have this list now. It may have others. */
const lacksList = (err: unknown) => err instanceof ApiRequestError && err.status === 503 && err.code === "FEED_UNAVAILABLE";

/** Whether the server has a list that is not this one. */
const hasAnother = (query: NostrFeedQuery) =>
  ask(query.order === "algorithm" ? { order: "top", window: "24h" } : { order: "algorithm" }, 1).then(
    () => true,
    () => false,
  );

/** `missing`: the chosen order, when the server has others but not that one. */
function setRanked(available: boolean, missing: FeedOrderId | null = null): void {
  store.dispatch(setRankedMissing(available ? missing : null));
  store.dispatch(setRankedAvailable(available));
}

const hasEnded = (err: unknown) => err instanceof ApiRequestError && err.status === 410;

/** Hand the notes among `items` to the pipeline. It keeps those that are what
 *  their signature says. What was posted for a space stays in that space. */
async function takeIn(items: NostrFeedItem[]): Promise<NostrFeedItem[]> {
  const notes = items.filter(
    ({ event }) => isValidEventStructure(event) && event.kind === EVENT_KINDS.SHORT_TEXT && !event.tags.some((t) => t[0] === "h"),
  );
  await Promise.allSettled(notes.map(({ event }) => processIncomingEvent(event, "feed")));
  return notes;
}

/** Load pages until one shows something. False: another request is wanted by
 *  now, and nothing of this one was used. */
async function load(key: string, list: List): Promise<boolean> {
  const mine = { key };
  wanted = mine;
  for (let n = 0; n < MAX_PAGES; n++) {
    const cursor = list.next ?? undefined;
    let page: NostrFeedPage;
    try {
      page = await ask(list.query, PAGE_SIZE, cursor);
    } catch (err) {
      if (wanted !== mine) return false;
      wanted = undefined;
      throw err;
    }
    if (wanted !== mine) return false;
    const items = await takeIn(page.items);
    if (wanted !== mine) return false;

    const sensitive = new Set(items.filter((i) => i.sensitive).map((i) => i.event.id));
    // Only what the pipeline kept, and our own copy of it.
    const fresh = currentCopies(items.map((i) => i.event)).map((e) => e.id).filter((id) => !list.ids.has(id));
    fresh.forEach((id) => list.ids.add(id));
    list.next = page.next === cursor ? null : page.next;
    lists.set(key, list);
    store.dispatch(setRankedAvailable(true));
    store.dispatch(
      setRankedPage({
        contextId: key,
        list: { no: list.no, builtAt: page.builtAt, stale: page.stale },
        hasMore: list.next !== null,
        sensitive: fresh.filter((id) => sensitive.has(id)),
      }),
    );
    store.dispatch(setSpaceFeed({ contextId: key, eventIds: [...list.ids] }));

    const shown = new Set(selectFriendsFeedNotes(store.getState()).map((e) => e.id));
    if (!list.next || fresh.some((id) => shown.has(id))) break;
  }
  wanted = undefined;
  return true;
}

/** A page after the first did not come. */
function pageFailed(key: string, list: List, err: unknown): void {
  if (hasEnded(err)) {
    list.next = null;
    store.dispatch(setLoaded({ contextId: key, loadedTo: 0, hasMore: false }));
  } else {
    store.dispatch(setLoadMoreError({ contextId: key, value: "server" }));
  }
}

/**
 * Show a list. One that was loaded before is shown as it was left, unless the
 * reader asks for a `refresh`, which starts a new one. That takes the old one's
 * place once it is here.
 */
export async function openRankedFeed(
  key: string,
  order: { id: FeedOrderId; query: NostrFeedQuery },
  refresh: boolean,
  reopen: Reopen,
): Promise<void> {
  stopRankedFeed();
  open = key;
  const before = lists.get(key);
  if (before && !refresh && Date.now() - before.seenAt < KEEP_MS) return;

  checking = undefined; // this request says it as well
  const list: List = { no: ++made, query: order.query, seenAt: Date.now(), ids: new Set(), next: null };
  store.dispatch(setLoadingMore({ contextId: key, value: false }));
  store.dispatch(setLoadMoreError({ contextId: key, value: null }));
  store.dispatch(setRefreshing({ contextId: key, value: true }));
  try {
    if (!(await load(key, list))) return;
  } catch (err) {
    if (lists.get(key) === list) {
      pageFailed(key, list, err);
    } else if (hasNone(err) || lacksList(err) || store.getState().feed.ranked !== "available") {
      let others = false;
      if (lacksList(err)) {
        const mine = { key };
        wanted = mine;
        others = await hasAnother(order.query);
        if (wanted !== mine) return;
        wanted = undefined;
      }
      setRanked(others, order.id);
      store.dispatch(setRefreshing({ contextId: key, value: false }));
      reopen();
      return;
    } else if (before) {
      store.dispatch(setRefreshFailed({ contextId: key }));
    } else {
      store.dispatch(setLoadMoreError({ contextId: key, value: "server" }));
    }
  }
  store.dispatch(setRefreshing({ contextId: key, value: false }));
}

export async function loadMoreRanked(key: string): Promise<void> {
  const list = lists.get(key);
  if (!list?.next || wanted) return;
  store.dispatch(setLoadingMore({ contextId: key, value: true }));
  try {
    if (!(await load(key, list))) return;
  } catch (err) {
    pageFailed(key, list, err);
  }
  store.dispatch(setLoadingMore({ contextId: key, value: false }));
}

/** Something else is on screen: an answer that still comes is not used. */
export function stopRankedFeed(): void {
  const left = open && lists.get(open);
  if (left) left.seenAt = Date.now();
  open = undefined;
  if (!wanted) return;
  const { key } = wanted;
  wanted = undefined;
  store.dispatch(setRefreshing({ contextId: key, value: false }));
  store.dispatch(setLoadingMore({ contextId: key, value: false }));
}

/** Another account: none of it is theirs. */
export function forgetRankedFeeds(): void {
  stopRankedFeed();
  checking = undefined;
  lists.clear();
}

/** With newest first on screen: find out, with one small request, whether the
 *  server has the other orders. Asked again until it says that it does, and
 *  while it lacks the one they chose. */
export async function checkRankedFeeds(reopen: Reopen): Promise<void> {
  const { ranked, rankedMissing } = store.getState().feed;
  if (checking || (ranked === "available" && !rankedMissing)) return;
  const mine = {};
  checking = mine;
  // The list they chose, if any: it is the one that will be asked for next.
  const chosen = feedOrder(store.getState().feedPrefs.order);
  const query: NostrFeedQuery = chosen.query ?? { order: "algorithm" };
  const error = await ask(query, 1).then(
    () => null,
    (err: unknown) => err ?? "failed",
  );
  if (checking !== mine) return;
  // No answer says nothing about the lists that were there before.
  let available = error === null || (!hasNone(error) && !lacksList(error) && ranked === "available");
  if (lacksList(error)) {
    available = await hasAnother(query);
    if (checking !== mine) return;
  }
  checking = undefined;
  setRanked(available, error !== null && chosen.query ? chosen.id : null);
  const state = store.getState();
  const onScreen = state.spaces.activeSpaceId === FRIENDS_FEED_ID ? selectActiveChannelType(state) : "";
  if (available && shownFeedOrder(state, onScreen) !== "live") reopen();
}
