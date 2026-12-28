import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ScriptedRelay, ScriptedSocket, clearScriptedRelays } from "@/__tests__/helpers/scriptedRelays";
import { relayManager } from "../relayManager";
import { subscriptionManager } from "../subscriptionManager";
import { resetEventPipelineCaches } from "../eventPipeline";
import { verifyBridge } from "../verifyWorkerBridge";
import {
  enterFriendsFeed,
  leaveFriendsFeed,
  stopAllBgChatSubs,
  switchFriendsFeedChannel,
  switchSpaceChannel,
} from "../groupSubscriptions";
import { loadMoreOf } from "../feedPager";
import { store, resetAll } from "@/store";
import { login, setFollowList } from "@/store/slices/identitySlice";
import { setShowReposts } from "@/store/slices/feedPrefsSlice";
import { addSpace, setActiveChannel, setActiveSpace, setChannels } from "@/store/slices/spacesSlice";
import { selectFriendsFeedMediaEvents, selectFriendsFeedNotes } from "@/features/friends/friendsFeedSelectors";
import { FRIENDS_FEED_ID } from "@/features/friends/friendsFeedConstants";
import type { NostrEvent, NostrFilter } from "@/types/nostr";
import type { Space, SpaceChannel } from "@/types/space";

/**
 * "Load more" leaves nothing out: relays that hold different amounts, behind the
 * real relay manager, subscriptions, pipeline and store.
 */

const NOW = 1_780_000_000;
const MINUTE = 60;
const HOUR = 3_600;
const DAY = 24 * HOUR;
const YEAR = 365 * DAY;
const CTX = `${FRIENDS_FEED_ID}:notes`;

const hex64 = (n: number) => n.toString(16).padStart(64, "0");
const ME = hex64(0xe);
const author = (n: number) => hex64(0xa000 + n);

let nextId = 1;
function post(at: number, by = author(1), over: Partial<NostrEvent> = {}): NostrEvent {
  return { id: hex64(0x1_0000_0000 + nextId++), pubkey: by, created_at: at, kind: 1, tags: [], content: "hi", sig: "0".repeat(128), ...over };
}
/** `n` posts, one every `step` seconds, the newest `from` seconds ago. */
const posts = (n: number, step: number, from = MINUTE, by = author(1)) =>
  Array.from({ length: n }, (_, i) => post(NOW - from - i * step, by));

const settle = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);
const meta = () => store.getState().feed.meta[CTX];
const shown = () => selectFriendsFeedNotes(store.getState());
const ids = (events: NostrEvent[]) => events.map((e) => e.id);
const newestFirst = (events: NostrEvent[]) => [...events].sort((a, b) => b.created_at - a.created_at);

async function online(...relays: ScriptedRelay[]): Promise<void> {
  for (const r of relays) relayManager.connect(r.url);
  await settle();
}
function follow(...pubkeys: string[]): void {
  store.dispatch(setFollowList({ follows: pubkeys, createdAt: NOW }));
}
async function openFeed(channel = "notes"): Promise<void> {
  store.dispatch(setActiveSpace(FRIENDS_FEED_ID));
  store.dispatch(setActiveChannel(`${FRIENDS_FEED_ID}:${channel}`));
  enterFriendsFeed(channel);
  await settle();
}

async function loadMore(ms?: number): Promise<void> {
  void loadMoreOf(CTX);
  await settle(ms);
}
/** A screen that shows posts by id: a quote, a Discover result, a thread. */
async function showElsewhere(...events: NostrEvent[]): Promise<void> {
  subscriptionManager.subscribe({ filters: [{ ids: ids(events) }] });
  await settle();
}
/** What the profile page asks. */
async function visitProfile(pubkey: string, relay: ScriptedRelay): Promise<void> {
  subscriptionManager.subscribe({ filters: [{ kinds: [1, 6], authors: [pubkey], limit: 50 }], relayUrls: [relay.url] });
  await settle();
}

/** The list is in order, and holds everything down to where it ends. */
function expectNoGap(all: NostrEvent[]): void {
  const list = shown();
  const times = list.map((e) => e.created_at);
  expect(times).toEqual([...times].sort((a, b) => b - a));
  const end = times[times.length - 1] ?? Infinity;
  const have = new Set(list.map((e) => e.id));
  const missing = all.filter((e) => e.created_at > end && !have.has(e.id));
  expect(missing.map((e) => NOW - e.created_at)).toEqual([]);
}

/** Click until the button is gone, checking the list after every click. */
async function loadToTheEnd(all: NostrEvent[], between?: (clicks: number) => Promise<void>): Promise<void> {
  expectNoGap(all);
  for (let clicks = 1; meta().hasMore; clicks++) {
    expect(clicks).toBeLessThan(80);
    const before = ids(shown());
    await loadMore();
    // New pages appear below what was there.
    expect(ids(shown()).slice(0, before.length)).toEqual(before);
    expectNoGap(all);
    await between?.(clicks);
    expectNoGap(all);
  }
  expect(shown()).toHaveLength(all.length);
  expect(new Set(ids(shown()))).toEqual(new Set(ids(all)));
}

function logIn(): void {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  follow(author(1), author(2), author(3));
}
function closeAll(): void {
  leaveFriendsFeed();
  subscriptionManager.closeAll();
  stopAllBgChatSubs();
  relayManager.disconnectAll();
  resetEventPipelineCaches();
  clearScriptedRelays();
  logIn();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1_000);
  vi.stubGlobal("WebSocket", ScriptedSocket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no network")));
  logIn();
});

afterEach(() => {
  closeAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("load more with relays that hold different amounts", () => {
  it("three relays, 1,200 followed accounts, and other screens in between", async () => {
    follow(...Array.from({ length: 1_200 }, (_, i) => author(i)));
    const sparse = Array.from({ length: 10 }, (_, i) => post(NOW - 10 * DAY - i * (YEAR / 3), author(600)));
    const all = [
      ...posts(150, 3 * HOUR, MINUTE, author(3)),
      ...posts(20, 20 * DAY, HOUR, author(700)),
      ...posts(20, 30 * DAY, 2 * HOUR, author(1_100)),
      ...sparse,
    ];
    const big = new ScriptedRelay("wss://big.example", all);
    const small = new ScriptedRelay("wss://small.example", sparse);
    const capped = new ScriptedRelay("wss://capped.example", posts(60, 5 * HOUR, 90, author(2)));
    capped.cap = 7;
    await online(big, small, capped);
    await openFeed();
    await loadToTheEnd([...all, ...capped.stored], async (clicks) => {
      if (clicks === 1) await visitProfile(author(700), big);
      if (clicks === 2) await showElsewhere(sparse[8]);
      if (clicks === 3) await showElsewhere(all[140], capped.stored[50]);
      if (clicks === 4) enterFriendsFeed("notes");
    });
  });

  it("one relay holds everything, one a few posts from three years", async () => {
    const all = posts(200, HOUR);
    const sparse = Array.from({ length: 10 }, (_, i) => post(NOW - 10 * DAY - i * (YEAR / 3), author(2)));
    const big = new ScriptedRelay("wss://big.example", [...all, ...sparse]);
    const small = new ScriptedRelay("wss://small.example", sparse);
    await online(big, small);
    await openFeed();
    await loadToTheEnd([...all, ...sparse]);
  });

  it("a relay that hands out fewer posts than it is asked for", async () => {
    const all = posts(200, HOUR);
    const big = new ScriptedRelay("wss://big.example", all);
    const capped = new ScriptedRelay("wss://capped.example", posts(90, 2 * HOUR, 90, author(2)));
    capped.cap = 7;
    await online(big, capped);
    await openFeed();
    await loadToTheEnd([...all, ...capped.stored]);
  });

  it("more than 500 followed accounts: every group of 500 has its own place", async () => {
    const people = Array.from({ length: 1_200 }, (_, i) => author(i));
    follow(...people);
    // The first 500 post all the time, the rest hardly ever.
    const busy = posts(150, 10 * MINUTE, MINUTE, author(3));
    const rare = [...posts(20, 20 * DAY, HOUR, author(700)), ...posts(20, 30 * DAY, 2 * HOUR, author(1_100))];
    const relay = new ScriptedRelay("wss://big.example", [...busy, ...rare]);
    await online(relay);
    await openFeed();
    await loadToTheEnd(relay.stored);
  });

  it("a relay that cuts a whole request short, not each filter of it", async () => {
    follow(...Array.from({ length: 1_200 }, (_, i) => author(i)));
    const all = [author(3), author(700), author(1_100)].flatMap((by, i) => posts(40, HOUR, i * MINUTE, by));
    const relay = new ScriptedRelay("wss://cut.example", all);
    relay.capPerReq = 12;
    await online(relay);
    await openFeed();
    await loadToTheEnd(all);
  });

  it("more than 500 posts: the newest do not fall out of the list for it", async () => {
    const all = posts(700, HOUR);
    await online(new ScriptedRelay("wss://big.example", all));
    await openFeed();
    await loadToTheEnd(all);
  });

  it("one request per relay and page, as a click that somebody waits for", async () => {
    const all = posts(90, HOUR);
    await online(new ScriptedRelay("wss://a.example", all), new ScriptedRelay("wss://b.example", all));
    await openFeed();
    const subscribe = vi.spyOn(relayManager, "subscribe");
    await loadMore();
    expect(subscribe.mock.calls.map(([o]) => [o.relayUrls, o.priority, o.filters.length])).toEqual([
      [["wss://a.example"], "page", 1],
      [["wss://b.example"], "page", 1],
    ]);
    // They are closed again: a feed holds one subscription, however long it is.
    expect(subscriptionManager.getActiveCount()).toBe(1);
  });

  it("a relay that only somebody else's data brought in is not told who the person follows", async () => {
    const own = new ScriptedRelay("wss://own.example", posts(40, HOUR));
    const other = new ScriptedRelay("wss://other.example", posts(40, HOUR));
    relayManager.connect(other.url, "read", { transient: true });
    await online(own);
    await openFeed();
    await loadMore();
    expect(relayManager.isConnected(other.url)).toBe(true);
    expect(own.pages()).toHaveLength(2);
    expect(other.pages()).toEqual([]);
  });
});

// Releases for the space only are on its own relays, and there are few of them.
describe("a space's music channel, from the members' relays and the space's own", () => {
  const HOST = "wss://host.example";
  const space: Space = {
    id: "sp", hostRelay: HOST, name: "sp", isPrivate: false, adminPubkeys: [], memberPubkeys: [author(1)],
    feedPubkeys: [], mode: "read-write", creatorPubkey: ME, createdAt: 0,
  };
  const release = (at: number, tags: string[][] = []) =>
    post(at, author(1), { kind: 31683, tags: [["d", `r${nextId}`], ["title", "t"], ["url", "https://a.example/t.mp3"], ...tags] });
  const listed = () => new Set(store.getState().events.spaceFeeds["sp:music"]);
  const askedOf = (relay: ScriptedRelay) => relay.requests.map((r) => r.filters[0]).filter((f) => f.kinds?.includes(31683));

  it("each goes on from where it got to, so nothing in between is skipped", async () => {
    // The space's five reach back three years while the members' are still in last week.
    const open = Array.from({ length: 90 }, (_, i) => release(NOW - MINUTE - i * 2 * HOUR));
    const closed = Array.from({ length: 5 }, (_, i) => release(NOW - DAY - i * (YEAR / 2), [["h", "sp"]]));
    const big = new ScriptedRelay("wss://big.example", open);
    const host = new ScriptedRelay(HOST, closed);
    store.dispatch(addSpace(space));
    await online(big);
    switchSpaceChannel(space, "music", "shelf");
    await settle();
    expect(listed()).toEqual(new Set(ids([...open.slice(0, 30), ...closed])));

    for (let clicks = 1; store.getState().feed.meta["sp:music"].hasMore; clicks++) {
      expect(clicks).toBeLessThan(10);
      void loadMoreOf("sp:music");
      await settle();
    }
    expect(listed()).toEqual(new Set(ids([...open, ...closed])));
    // Only the space's relays hear about the space.
    expect(askedOf(big).some((f) => "#h" in f)).toBe(false);
    expect(askedOf(host).some((f) => f["#h"]?.includes("sp"))).toBe(true);
  });

  it("doesn't call the list complete while the space's relay cannot be reached", async () => {
    const [open, closed] = [release(NOW - HOUR), release(NOW - DAY, [["h", "sp"]])];
    const big = new ScriptedRelay("wss://big.example", [open]);
    const host = new ScriptedRelay(HOST, [closed]);
    host.reachable = false;
    store.dispatch(addSpace(space));
    await online(big);
    switchSpaceChannel(space, "music", "shelf");
    await settle();
    const more = async () => {
      void loadMoreOf("sp:music");
      await settle(40_000);
      return store.getState().feed.meta["sp:music"];
    };
    // The first click gets to the end of the members' posts, the next has only the space's left.
    expect(await more()).toMatchObject({ hasMore: true, loadMoreError: null });
    expect(await more()).toMatchObject({ hasMore: true, isLoadingMore: false, loadMoreError: "unreachable" });
    expect(listed()).toEqual(new Set([open.id]));

    host.reachable = true;
    await settle(5 * MINUTE * 1_000);
    expect(listed()).toEqual(new Set([open.id, closed.id]));
    expect(await more()).toMatchObject({ hasMore: false, loadMoreError: null });
  });
});

describe("where the list ends", () => {
  it("only an empty answer proves that a relay has nothing older, not a short one", async () => {
    const all = posts(20, HOUR);
    await online(new ScriptedRelay("wss://big.example", all));
    await openFeed();
    expect(ids(shown())).toEqual(ids(all));
    expect(meta().hasMore).toBe(true);
    await loadMore();
    expect(meta()).toMatchObject({ hasMore: false, isLoadingMore: false, loadedTo: 0 });
  });

  it("older posts of a small relay wait until the reader gets there", async () => {
    const all = posts(60, HOUR);
    const sparse = posts(5, YEAR / 2, 30 * DAY, author(2));
    await online(new ScriptedRelay("wss://big.example", all), new ScriptedRelay("wss://small.example", sparse));
    await openFeed();
    expect(ids(shown())).toEqual(ids(all.slice(0, 30)));
    expect(store.getState().events.entities[sparse[4].id]).toBeDefined();
    await loadToTheEnd([...all, ...sparse]);
  });

  it("a feed without a single post is at its end", async () => {
    await online(new ScriptedRelay("wss://a.example"), new ScriptedRelay("wss://b.example"));
    await openFeed();
    expect(shown()).toEqual([]);
    expect(meta()).toMatchObject({ hasMore: false, isRefreshing: false });
  });

  it("a post that is published while the feed is open shows, and does not move its end", async () => {
    const all = posts(60, HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    const { loadedTo } = meta();
    const fresh = post(NOW + 1);
    relay.publish(fresh);
    await settle();
    expect(shown()[0].id).toBe(fresh.id);
    expect(meta().loadedTo).toBe(loadedTo);
    await loadToTheEnd([fresh, ...all]);
  });
});

describe("posts of the same second", () => {
  it("a page that ends in the middle of one loses none of it", async () => {
    const same = Array.from({ length: 20 }, () => post(NOW - HOUR));
    const all = [...posts(25, MINUTE), ...same, ...posts(40, HOUR, 2 * HOUR)];
    await online(new ScriptedRelay("wss://big.example", all));
    await openFeed();
    await loadToTheEnd(all);
  });

  it("more of them than a page holds", async () => {
    const all = [...posts(5, MINUTE), ...Array.from({ length: 100 }, () => post(NOW - HOUR)), ...posts(40, HOUR, 2 * HOUR)];
    await online(new ScriptedRelay("wss://big.example", all));
    await openFeed();
    await loadToTheEnd(all);
  });

  it("more of them than the relay ever hands out: those are lost, but the feed goes on", async () => {
    const same = Array.from({ length: 100 }, () => post(NOW - HOUR));
    const older = posts(40, HOUR, 2 * HOUR);
    const relay = new ScriptedRelay("wss://capped.example", [...same, ...older]);
    relay.cap = 30;
    await online(relay);
    await openFeed();
    for (let clicks = 0; meta().hasMore; clicks++) {
      expect(clicks).toBeLessThan(10);
      await loadMore();
    }
    expect(ids(shown()).slice(-older.length)).toEqual(ids(older));
    expect(shown()).toHaveLength(30 + older.length);
  });
});

describe("posts that reach the app from elsewhere", () => {
  it("the profile of somebody who posts rarely does not move the feed's place", async () => {
    const all = posts(120, HOUR);
    const rare = posts(5, 100 * DAY, 200 * DAY, author(2));
    const relay = new ScriptedRelay("wss://big.example", [...all, ...rare]);
    await online(relay);
    await openFeed();
    await visitProfile(author(2), relay);
    await loadToTheEnd([...all, ...rare]);
  });

  it("a quoted old note does not move it either", async () => {
    const all = posts(120, HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    await showElsewhere(all[110]);
    await loadToTheEnd(all);
  });

  it("notes with pictures in the notes feed do not move the media feed", async () => {
    const all = posts(250, HOUR).map((e) => ({ ...e, content: "look https://x.example/a.jpg" }));
    await online(new ScriptedRelay("wss://big.example", all));
    await openFeed();
    for (let i = 0; i < 6; i++) await loadMore();
    await openFeed("media");
    const media = `${FRIENDS_FEED_ID}:media`;
    const list = () => newestFirst(selectFriendsFeedMediaEvents(store.getState()));
    expect(ids(list())).toEqual(ids(all.slice(0, 100)));
    for (let clicks = 0; store.getState().feed.meta[media].hasMore; clicks++) {
      expect(clicks).toBeLessThan(5);
      void loadMoreOf(media);
      await settle();
      expect(ids(list())).toEqual(ids(all.slice(0, list().length)));
    }
    expect(list()).toHaveLength(all.length);
  });

  it("refresh goes on from what the feed itself received, not from a newer post found elsewhere", async () => {
    const all = posts(60, HOUR, 5 * HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    // Asleep: posts arrive that the live subscription never delivered...
    const missed = posts(4, HOUR, 30 * MINUTE);
    relay.stored = [...relay.stored, ...missed];
    // ...and Discover shows the newest of them first.
    await showElsewhere(missed[0]);
    enterFriendsFeed("notes");
    await settle();
    expectNoGap([...missed, ...all]);
    expect(ids(shown()).slice(0, 4)).toEqual(ids(missed));
  });
});

describe("a relay that does not answer", () => {
  /** Two relays with every other post each; `quiet` holds the newer ones, so the
   *  list ends at its last answer. */
  async function twoHalves() {
    const all = posts(120, HOUR);
    const quiet = new ScriptedRelay("wss://quiet.example", all.filter((_, i) => i % 2 === 0));
    const other = new ScriptedRelay("wss://other.example", all.filter((_, i) => i % 2 === 1));
    await online(quiet, other);
    await openFeed();
    quiet.silent = true;
    return { all, quiet, other };
  }

  it("is not taken for empty: the list stays, says why, and a second try goes on without it", async () => {
    const { all, quiet } = await twoHalves();
    const before = ids(shown());
    await loadMore(40_000);
    expect(ids(shown())).toEqual(before);
    expect(meta()).toMatchObject({ hasMore: true, isLoadingMore: false, loadMoreError: "timeout" });

    await loadMore(40_000);
    expect(shown().length).toBeGreaterThan(before.length);
    expect(meta()).toMatchObject({ hasMore: true, isLoadingMore: false, loadMoreError: null });

    // It is back: what it owes is filled in down to where the list ends.
    quiet.silent = false;
    quiet.hangUp();
    await settle(20_000);
    await loadToTheEnd(all);
  });

  it("answers too late: nobody waits for that once the list has gone on", async () => {
    const all = posts(120, HOUR);
    const slow = new ScriptedRelay("wss://slow.example", all.filter((_, i) => i % 2 === 1));
    await online(new ScriptedRelay("wss://fast.example", all.filter((_, i) => i % 2 === 0)), slow);
    await openFeed();
    slow.delay = 20_000;
    await loadMore(6_000);
    expect(meta()).toMatchObject({ isLoadingMore: false, hasMore: true });
    expect(meta().loadMoreError ?? null).toBeNull();
    expectNoGap(all);
    slow.delay = 5;
    await settle(30_000);
    await loadToTheEnd(all);
  });

  it("no relay is connected: says so, and works again once one is", async () => {
    const all = posts(60, HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    relay.reachable = false;
    relay.hangUp();
    await loadMore(6_000);
    expect(meta()).toMatchObject({ hasMore: true, isLoadingMore: false, loadMoreError: "unreachable" });
    relay.reachable = true;
    await settle(60_000);
    await loadToTheEnd(all);
  });

  it("a page asked for during a reconnect waits for it", async () => {
    const all = posts(60, HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    relay.hangUp();
    await loadMore(5_000);
    expect(shown()).toHaveLength(60);
    expect(meta().loadMoreError ?? null).toBeNull();
  });

  it("is down when the feed is opened: nobody waits for it, and its posts are filled in once it is back", async () => {
    const all = posts(60, HOUR);
    const down = new ScriptedRelay("wss://down.example", all.filter((_, i) => i % 2 === 1));
    down.reachable = false;
    const up = new ScriptedRelay("wss://up.example", all.filter((_, i) => i % 2 === 0));
    await online(up, down);
    await openFeed();
    while (meta().hasMore) await loadMore();
    expect(new Set(ids(shown()))).toEqual(new Set(ids(up.stored)));

    down.reachable = true;
    await settle(5 * MINUTE * 1_000);
    await loadToTheEnd(all);
  });

  it("goes silent after its newest posts: says that something is missing", async () => {
    const all = posts(60, HOUR, 100 * HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    await settle(6_000);
    switchFriendsFeedChannel("articles");
    await settle();
    const meanwhile = posts(80, HOUR);
    relay.stored = [...relay.stored, ...meanwhile];
    const answer = relay.answer.bind(relay);
    relay.answer = (filters) => {
      relay.silent = true;
      return answer(filters);
    };
    switchFriendsFeedChannel("notes");
    await settle(40_000);
    expect(meta()).toMatchObject({ hasMore: true, isRefreshing: false, loadMoreError: "timeout" });

    relay.answer = answer;
    relay.silent = false;
    await loadMore();
    await loadToTheEnd([...meanwhile, ...all]);
  });
});

describe("leaving and coming back", () => {
  it("more than a page of new posts since the last visit leaves no gap", async () => {
    const all = posts(60, HOUR, 100 * HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    expectNoGap(all);
    switchFriendsFeedChannel("articles");
    await settle();
    const meanwhile = posts(80, HOUR);
    relay.stored = [...relay.stored, ...meanwhile];
    switchFriendsFeedChannel("notes");
    await settle();
    await loadToTheEnd([...meanwhile, ...all]);
  });

  it("nor after the connection was gone for a while", async () => {
    const all = posts(60, HOUR, 100 * HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    relay.hangUp();
    const meanwhile = posts(80, HOUR);
    relay.stored = [...relay.stored, ...meanwhile];
    await settle(20_000);
    await loadToTheEnd([...meanwhile, ...all]);
  });

  it("nor when so much was posted that the relay cannot send it at one go", async () => {
    const all = posts(60, HOUR, 1_000 * HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    await settle(6_000);
    switchFriendsFeedChannel("articles");
    await settle();
    const meanwhile = posts(1_500, HOUR / 2);
    relay.stored = [...relay.stored, ...meanwhile];
    switchFriendsFeedChannel("notes");
    await settle();
    await loadToTheEnd([...meanwhile, ...all]);
  });

  it("nor when something is published before the relay's answer has been checked", async () => {
    vi.spyOn(verifyBridge, "verify").mockImplementation(() => new Promise((done) => setTimeout(() => done(true), 200)));
    const all = posts(60, HOUR, 100 * HOUR);
    const relay = new ScriptedRelay("wss://big.example", all);
    await online(relay);
    await openFeed();
    await settle(6_000);
    switchFriendsFeedChannel("articles");
    await settle();
    const meanwhile = posts(80, HOUR);
    relay.stored = [...relay.stored, ...meanwhile];
    switchFriendsFeedChannel("notes");
    await settle(50);
    const live = post(NOW + 5);
    relay.publish(live);
    await settle(3_000);
    await loadToTheEnd([live, ...meanwhile, ...all]);
  });

  it("a relay that cuts a whole request short: what is new of a quiet group is found too", async () => {
    follow(...Array.from({ length: 1_200 }, (_, i) => author(i)));
    const all = [...posts(60, HOUR, 100 * HOUR, author(3)), ...posts(10, DAY, 101 * HOUR, author(1_100))];
    const relay = new ScriptedRelay("wss://big.example", all);
    relay.capPerReq = 12;
    await online(relay);
    await openFeed();
    await loadToTheEnd(all);
    switchFriendsFeedChannel("articles");
    await settle();
    const meanwhile = [...posts(20, HOUR, MINUTE, author(3)), ...posts(5, HOUR, 90, author(1_100))];
    relay.stored = [...relay.stored, ...meanwhile];
    switchFriendsFeedChannel("notes");
    await settle();
    await loadToTheEnd([...meanwhile, ...all]);
  });

  it("coming back keeps what was loaded", async () => {
    const all = posts(200, HOUR);
    await online(new ScriptedRelay("wss://big.example", all));
    await openFeed();
    await loadMore();
    await loadMore();
    const before = ids(shown());
    expect(before).toHaveLength(90);
    switchFriendsFeedChannel("articles");
    await settle();
    switchFriendsFeedChannel("notes");
    await settle();
    expect(ids(shown())).toEqual(before);
    await loadToTheEnd(all);
  });

  it("a post the app knew before the feed was opened is in the feed", async () => {
    const all = posts(50, HOUR);
    await online(new ScriptedRelay("wss://big.example", all));
    await showElsewhere(...all.slice(5, 10));
    await openFeed();
    await loadToTheEnd(all);
  });

  it("a relay that connects after the feed was opened is asked too", async () => {
    const early = posts(10, DAY, MINUTE, author(2));
    const late = posts(100, HOUR);
    await online(new ScriptedRelay("wss://early.example", early));
    await openFeed();
    await online(new ScriptedRelay("wss://late.example", late));
    await settle(10_000);
    await loadToTheEnd([...early, ...late]);
  });
});

describe("a changed request", () => {
  it("reposts that are switched on are filled in down to where the list ended", async () => {
    const notes = posts(120, HOUR);
    const reposts = posts(120, HOUR, 30 * MINUTE).map((e) => ({ ...e, kind: 6, tags: [["e", hex64(7)]], content: "" }));
    await online(new ScriptedRelay("wss://big.example", [...notes, ...reposts]));
    await openFeed();
    await loadMore();
    expect(ids(shown())).toEqual(ids(notes.slice(0, 60)));
    const end = notes[59].created_at;

    store.dispatch(setShowReposts(true));
    switchFriendsFeedChannel("notes");
    await settle();
    const above = [...notes, ...reposts].filter((e) => e.created_at >= end);
    expect(ids(shown()).slice(0, above.length)).toEqual(ids(newestFirst(above)));
    await loadToTheEnd([...notes, ...reposts]);
  });

  it("so are the posts of somebody who was followed since", async () => {
    const all = posts(120, HOUR);
    const theirs = posts(120, HOUR, 30 * MINUTE, author(4));
    await online(new ScriptedRelay("wss://big.example", [...all, ...theirs]));
    await openFeed();
    await loadMore();
    follow(author(1), author(2), author(3), author(4));
    enterFriendsFeed("notes");
    await settle();
    await loadToTheEnd([...all, ...theirs]);
  });
});

describe("what a relay sends is somebody else's data", () => {
  const forged = (e: NostrEvent): NostrEvent => ({ ...e, sig: "f".repeat(128) });
  beforeEach(() => {
    vi.spyOn(verifyBridge, "verify").mockImplementation(async (e) => {
      await new Promise((done) => setTimeout(done, 20));
      return !e.sig.startsWith("f");
    });
  });

  /** A relay that adds something of its own to every answer. */
  class Meddler extends ScriptedRelay {
    constructor(url: string, stored: NostrEvent[], private readonly meddle: (honest: NostrEvent[]) => NostrEvent[]) {
      super(url, stored);
    }
    override answer(filters: NostrFilter[]): NostrEvent[] {
      return this.meddle(super.answer(filters));
    }
  }

  it("posts that were not asked for do not move the feed, and are not in it", async () => {
    const all = posts(120, HOUR);
    const relay = new Meddler("wss://noisy.example", all, (honest) => [
      ...honest,
      post(NOW - 3 * YEAR, author(99)),
      { ...post(NOW - 3 * YEAR), kind: 7, tags: [["e", hex64(7)]] },
    ]);
    await online(relay);
    await openFeed();
    await loadToTheEnd(all);
  });

  it("a relay that invents posts far down spoils only its own place", async () => {
    const all = posts(120, HOUR);
    const liar = new Meddler("wss://liar.example", all, (honest) => [...honest, forged(post(NOW - 3 * YEAR))]);
    await online(liar, new ScriptedRelay("wss://good.example", all));
    await openFeed();
    await loadToTheEnd(all);
  });

  it("nor can it hold the list back with one invented post per page, or an old one with a new date", async () => {
    const all = posts(120, HOUR);
    for (const invent of [(at: number) => forged(post(at)), (at: number) => forged({ ...all[0], created_at: at })]) {
      class Crawler extends ScriptedRelay {
        override answer([{ until = NOW - HOUR }]: NostrFilter[]): NostrEvent[] {
          return [invent(until)];
        }
      }
      await online(new Crawler("wss://liar.example"), new ScriptedRelay("wss://good.example", all));
      await openFeed();
      await loadToTheEnd(all);
      closeAll();
    }
  });

  it("posts that could not be checked are asked for again, not passed over", async () => {
    const all = posts(60, HOUR);
    await online(new ScriptedRelay("wss://big.example", all));
    await openFeed();
    const verify = vi.mocked(verifyBridge.verify);
    const works = verify.getMockImplementation()!;
    verify.mockRejectedValue(new Error("Verification timeout"));
    await loadMore();
    expect(shown()).toHaveLength(30);
    expect(meta()).toMatchObject({ hasMore: true, loadMoreError: "timeout" });
    verify.mockImplementation(works);
    await loadToTheEnd(all);
  });

  it("altered copies that arrive first do not keep the real posts out", async () => {
    const all = posts(60, HOUR);
    const liar = new Meddler("wss://liar.example", all, (honest) => honest.map((e) => ({ ...forged(e), content: "altered" })));
    liar.delay = 1;
    const good = new ScriptedRelay("wss://good.example", all);
    good.delay = 10;
    await online(liar, good);
    await openFeed();
    await loadToTheEnd(all);
    expect(shown().every((e) => e.content === "hi")).toBe(true);
  });

  it("posts dated far ahead of time do not fill the page", async () => {
    const all = posts(60, HOUR);
    const relay = new ScriptedRelay("wss://big.example", [...posts(50, MINUTE, -2 * DAY), ...all]);
    await online(relay);
    await openFeed();
    await loadToTheEnd(all);

    // Nor do they hide what is new when the reader comes back.
    switchFriendsFeedChannel("articles");
    await settle();
    const meanwhile = posts(5, MINUTE, 1);
    relay.stored = [...relay.stored, ...meanwhile];
    switchFriendsFeedChannel("notes");
    await settle();
    await loadToTheEnd([...meanwhile, ...all]);
  });

  it("nor do they hide a gap when something is published before the relay has sent those below", async () => {
    const all = posts(60, HOUR, 100 * HOUR);
    const relay = new ScriptedRelay("wss://big.example", [...posts(50, MINUTE, -2 * DAY), ...all]);
    await online(relay);
    await openFeed();
    await settle(6_000);
    switchFriendsFeedChannel("articles");
    await settle();
    const meanwhile = posts(80, HOUR);
    relay.stored = [...relay.stored, ...meanwhile];
    relay.delay = 100;
    switchFriendsFeedChannel("notes");
    await settle(150);
    const live = post(NOW + 5);
    relay.publish(live);
    await settle(5_000);
    await loadToTheEnd([live, ...meanwhile, ...all]);
  });
});

describe("two channels of one type in a space", () => {
  it("one that was added, or takes everything now, has what was loaded before", async () => {
    const space: Space = {
      id: "sp", hostRelay: "wss://host.example", name: "sp", isPrivate: false, adminPubkeys: [], memberPubkeys: [author(1)],
      feedPubkeys: [], mode: "read-write", creatorPubkey: ME, createdAt: 0,
    };
    const channel = (id: string, feedMode: "all" | "curated" = "all"): SpaceChannel => ({
      id, spaceId: "sp", type: "music", label: id, position: 0, isDefault: false, adminOnly: false, slowModeSeconds: 0, feedMode,
    });
    const listed = (id: string) => new Set(store.getState().events.spaceFeeds[`sp:${id}`]);
    const tracks = Array.from({ length: 120 }, (_, i) =>
      post(NOW - MINUTE - i * HOUR, author(1), { kind: 31683, tags: [["d", `t${i}`], ["title", "t"], ["url", "https://a.example/t.mp3"]] }),
    );
    await online(new ScriptedRelay("wss://big.example", tracks));
    store.dispatch(addSpace(space));
    store.dispatch(setChannels({ spaceId: "sp", channels: [channel("one")] }));
    switchSpaceChannel(space, "music", "one");
    await settle();
    for (let clicks = 0; clicks < 2; clicks++) {
      void loadMoreOf("sp:music");
      await settle();
    }
    expect(listed("one")).toEqual(new Set(ids(tracks.slice(0, 90))));

    for (const second of [channel("two", "curated"), channel("two")]) {
      store.dispatch(setChannels({ spaceId: "sp", channels: [channel("one"), second] }));
      switchSpaceChannel(space, "music", "two");
      await settle();
      expect(listed("two")).toEqual(second.feedMode === "curated" ? new Set() : listed("one"));
    }
  });
});
