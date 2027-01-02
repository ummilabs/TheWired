import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScriptedRelay, ScriptedSocket, clearScriptedRelays } from "@/__tests__/helpers/scriptedRelays";

const saved = vi.hoisted(() => ({ prefs: [] as unknown[] }));
vi.mock("@/features/friends/feedPrefsPersistence", () => ({
  persistCurrentFeedPrefs: () => saved.prefs.push(store.getState().feedPrefs.source),
}));

import { APP_RELAY } from "../constants";
import { relayManager } from "../relayManager";
import { subscriptionManager } from "../subscriptionManager";
import { resetEventPipelineCaches } from "../eventPipeline";
import { verifyBridge } from "../verifyWorkerBridge";
import { enterFriendsFeed, leaveFriendsFeed, stopAllBgChatSubs } from "../groupSubscriptions";
import { loadMoreOf, showWaiting } from "../feedPager";
import { store, resetAll } from "@/store";
import { login, setFollowList } from "@/store/slices/identitySlice";
import { hideAccount, setShowReplies } from "@/store/slices/feedPrefsSlice";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import {
  selectFriendsFeedMediaEvents,
  selectFriendsFeedNotes,
  selectWaitingCount,
} from "@/features/friends/friendsFeedSelectors";
import { FRIENDS_FEED_ID, friendsFeedKey } from "@/features/friends/friendsFeedConstants";
import { switchFeedSource } from "@/features/friends/switchFeedSource";
import type { FeedSourceId } from "@/features/friends/feedSources";
import type { NostrEvent } from "@/types/nostr";

/** The Feed's sources, behind the real relay manager, subscriptions, pipeline
 *  and store. */

const NOW = 1_780_000_000;
const HOUR = 3_600;
const hex64 = (n: number) => n.toString(16).padStart(64, "0");
const ME = hex64(0xe);
const FRIEND = hex64(0xa001);
const STRANGER = hex64(0xa002);

let nextId = 1;
function post(at: number, by: string, over: Partial<NostrEvent> = {}): NostrEvent {
  return { id: hex64(0x1_0000_0000 + nextId++), pubkey: by, created_at: at, kind: 1, tags: [], content: "hi", sig: "0".repeat(128), ...over };
}
const posts = (n: number, step: number, from: number, by: string) =>
  Array.from({ length: n }, (_, i) => post(NOW - from - i * step, by));

const settle = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);
const ids = (events: NostrEvent[]) => events.map((e) => e.id);
const newestFirst = (events: NostrEvent[]) => ids([...events].sort((a, b) => b.created_at - a.created_at));
const shown = () => ids(selectFriendsFeedNotes(store.getState()));
const waiting = (type = "notes") => selectWaitingCount[type](store.getState());
const keyOf = (source: FeedSourceId, type = "notes") => friendsFeedKey(type, source);
const metaOf = (source: FeedSourceId) => store.getState().feed.meta[keyOf(source)];
/** The live subscriptions of the Feed, by the key they are kept under. */
const openSubs = () => Object.keys(store.getState().spaces.subscriptions);

let app: ScriptedRelay;
let other: ScriptedRelay;
/** Requests a relay still has open. */
const openAt = (relay: ScriptedRelay) =>
  relay.requests.filter(({ subId }) => relay.listening(subId)).length;

async function openFeed(type = "notes"): Promise<void> {
  store.dispatch(setActiveSpace(FRIENDS_FEED_ID));
  store.dispatch(setActiveChannel(`${FRIENDS_FEED_ID}:${type}`));
  enterFriendsFeed(type);
  await settle();
}
async function choose(source: FeedSourceId, ms?: number): Promise<void> {
  switchFeedSource(source);
  await settle(ms);
}

/** A relay that sent few posts may have more, so the list ends there until it
 *  says that it has not. */
async function toTheEnd(source: FeedSourceId): Promise<void> {
  for (let i = 0; i < 8 && metaOf(source).hasMore; i++) {
    void loadMoreOf(keyOf(source));
    await settle(7_000);
  }
  expect(metaOf(source).hasMore).toBe(false);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1_000);
  vi.stubGlobal("WebSocket", ScriptedSocket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no network")));
  saved.prefs = [];
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(setFollowList({ follows: [FRIEND], createdAt: NOW }));
  app = new ScriptedRelay(APP_RELAY);
  other = new ScriptedRelay("wss://other.example");
  relayManager.connect(app.url);
  relayManager.connect(other.url);
  await settle();
});

afterEach(() => {
  leaveFriendsFeed();
  subscriptionManager.closeAll();
  stopAllBgChatSubs();
  relayManager.disconnectAll();
  resetEventPipelineCaches();
  clearScriptedRelays();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("what each source shows", () => {
  it("following: those the person follows. The Wired: its relay. Everything: all relays", async () => {
    const friendHere = post(NOW - 100, FRIEND);
    const friendThere = post(NOW - 200, FRIEND);
    const strangerHere = post(NOW - 300, STRANGER);
    const strangerThere = post(NOW - 400, STRANGER);
    app.stored = [friendHere, strangerHere];
    other.stored = [friendThere, strangerThere];
    await openFeed();
    await toTheEnd("following");
    expect(shown()).toEqual(ids([friendHere, friendThere]));
    await choose("wired");
    expect(shown()).toEqual(ids([friendHere, strangerHere]));
    await choose("everything");
    await toTheEnd("everything");
    expect(shown()).toEqual(ids([friendHere, friendThere, strangerHere, strangerThere]));
    await choose("following");
    expect(shown()).toEqual(ids([friendHere, friendThere]));
  });

  it("a post that was seen elsewhere before shows in The Wired once its relay sends it", async () => {
    const both = post(NOW - 100, STRANGER);
    other.stored = [both];
    await openFeed();
    await choose("everything");
    expect(shown()).toEqual([both.id]);
    await choose("wired");
    expect(shown()).toEqual([]);
    app.stored = [both];
    enterFriendsFeed("notes", { refresh: true });
    await settle();
    expect(shown()).toEqual([both.id]);
  });

  it("leaves out what was posted for a space, replies, and hidden accounts", async () => {
    const note = post(NOW - 100, STRANGER);
    const inSpace = post(NOW - 200, STRANGER, { tags: [["h", "space"]] });
    const reply = post(NOW - 300, STRANGER, { tags: [["e", hex64(1)]] });
    app.stored = [note, inSpace, reply];
    await openFeed();
    await choose("wired");
    expect(shown()).toEqual([note.id]);
    store.dispatch(setShowReplies(true));
    expect(shown()).toEqual(ids([note, reply]));
    store.dispatch(hideAccount(STRANGER));
    expect(shown()).toEqual([]);
  });

  it("takes nothing from a relay that was not asked for, or is forged", async () => {
    const note = post(NOW - 100, STRANGER);
    const forged = post(NOW - 110, STRANGER);
    const other = post(NOW - 120, STRANGER, { kind: 30023, tags: [["d", "x"]] });
    app.answer = () => [note, forged, other];
    vi.spyOn(verifyBridge, "verify").mockImplementation(async (e) => e.id !== forged.id);
    await openFeed();
    await choose("wired");
    expect(store.getState().events.spaceFeeds[keyOf("wired")]).toEqual([note.id]);
  });

  it("media: notes only if something is attached", async () => {
    const plain = post(NOW - 100, STRANGER);
    const picture = post(NOW - 200, STRANGER, { content: "https://cdn.example/a.jpg" });
    app.stored = [plain, picture];
    await openFeed("media");
    await choose("wired");
    expect(ids(selectFriendsFeedMediaEvents(store.getState()))).toEqual([picture.id]);
  });

  it("works for somebody who follows nobody", async () => {
    store.dispatch(setFollowList({ follows: [], createdAt: NOW + 1 }));
    const note = post(NOW - 100, STRANGER);
    app.stored = [note];
    await openFeed();
    expect(openSubs()).toEqual([]);
    await choose("wired");
    expect(shown()).toEqual([note.id]);
  });
});

describe("switching", () => {
  it("closes what the source before had open, and asks only the relays of the next", async () => {
    app.stored = posts(3, HOUR, 60, FRIEND);
    await openFeed();
    expect([openAt(app), openAt(other)]).toEqual([1, 1]);
    await choose("wired");
    expect(openSubs()).toEqual([keyOf("wired")]);
    expect([openAt(app), openAt(other)]).toEqual([1, 0]);
    expect(app.requests[app.requests.length - 1].filters).toEqual([{ kinds: [1, 1068], limit: 60 }]);
    await choose("everything");
    expect(openSubs()).toEqual([keyOf("everything")]);
    expect([openAt(app), openAt(other)]).toEqual([1, 1]);
    for (const source of ["following", "wired", "everything", "wired"] as const) switchFeedSource(source);
    await settle();
    expect(openSubs()).toEqual([keyOf("wired")]);
    expect([openAt(app), openAt(other)]).toEqual([1, 0]);
    leaveFriendsFeed();
    await settle();
    expect([openAt(app), openAt(other)]).toEqual([0, 0]);
  });

  it("is remembered, and choosing the same one again does nothing", async () => {
    await openFeed();
    await choose("wired");
    const asked = app.requests.length;
    await choose("wired");
    expect(app.requests).toHaveLength(asked);
    expect(saved.prefs).toEqual(["wired"]);
  });

  it("an answer that comes after the switch stays with the source that asked", async () => {
    const note = post(NOW - 100, STRANGER);
    app.stored = [note];
    app.delay = 500;
    await openFeed();
    await choose("wired", 100);
    await choose("following", 3_000);
    expect(shown()).toEqual([]);
  });
});

describe("load more", () => {
  it("each source goes down on its own, to its end", async () => {
    app.stored = posts(130, HOUR, 60, STRANGER);
    other.stored = posts(10, 2 * HOUR, 90, FRIEND);
    await openFeed();
    await choose("wired");
    expect(shown()).toHaveLength(60);
    expect(metaOf("wired").hasMore).toBe(true);
    await toTheEnd("wired");
    expect(shown()).toEqual(newestFirst(app.stored));
    // Coming back keeps what was loaded.
    await choose("everything");
    await choose("wired");
    expect(shown()).toHaveLength(130);
  });

  it("a relay that holds nothing is an end, not an error", async () => {
    await openFeed();
    await choose("wired");
    expect(metaOf("wired")).toMatchObject({ isRefreshing: false, hasMore: false });
    expect(metaOf("wired").loadMoreError).toBeFalsy();
  });

  it("a relay out of reach is an error, until it is back", async () => {
    app.reachable = false;
    app.hangUp();
    await settle();
    await openFeed();
    await choose("wired", 60_000);
    expect(metaOf("wired")).toMatchObject({ isRefreshing: false, loadMoreError: "unreachable" });

    const note = post(NOW - 100, STRANGER);
    app.stored = [note];
    app.reachable = true;
    await settle(120_000);
    expect(shown()).toEqual([note.id]);
    expect(metaOf("wired").loadMoreError).toBeFalsy();
  });
});

describe("posts that come in while the list is read", () => {
  it("wait until they are asked for; the person's own show at once", async () => {
    const old = post(NOW - 100, STRANGER);
    app.stored = [old];
    await openFeed();
    await choose("wired");
    const fresh = post(NOW, STRANGER);
    const reply = post(NOW, STRANGER, { tags: [["e", old.id]] });
    app.publish(fresh);
    app.publish(reply);
    await settle();
    expect(shown()).toEqual([old.id]);
    expect(waiting()).toBe(1);

    const mine = post(NOW + 1, ME);
    app.publish(mine);
    await settle();
    expect(shown()).toEqual(ids([mine, old]));

    showWaiting(keyOf("wired"));
    expect(shown()).toEqual(ids([mine, fresh, old]));
    expect(waiting()).toBe(0);
  });

  it("show at once in an empty list, and after a refresh", async () => {
    await openFeed();
    await choose("wired");
    const first = post(NOW, STRANGER);
    app.publish(first);
    await settle();
    expect(shown()).toEqual([first.id]);
    const second = post(NOW + 1, STRANGER);
    app.publish(second);
    await settle();
    expect([shown(), waiting()]).toEqual([[first.id], 1]);
    enterFriendsFeed("notes", { refresh: true });
    await settle();
    expect([shown(), waiting()]).toEqual([ids([second, first]), 0]);
  });

  it("wait for somebody who comes back to the feed, or was offline", async () => {
    const old = posts(5, HOUR, 100, STRANGER);
    app.stored = old;
    await openFeed();
    await choose("wired");
    await choose("following");
    app.stored = [post(NOW - 10, STRANGER), ...old];
    await choose("wired");
    expect([shown(), waiting()]).toEqual([newestFirst(old), 1]);

    app.hangUp();
    app.stored = [post(NOW - 5, STRANGER), ...app.stored];
    await settle(30_000);
    expect([shown(), waiting()]).toEqual([newestFirst(old), 2]);
    showWaiting(keyOf("wired"));
    expect(shown()).toEqual(newestFirst(app.stored));
  });

  it("do not wait when there are so many that nothing of the old list is left", async () => {
    app.stored = posts(5, HOUR, 10 * HOUR, STRANGER);
    await openFeed();
    await choose("wired");
    await choose("following");
    const since = posts(2_000, 15, 60, STRANGER);
    app.stored = [...since, ...app.stored];
    await choose("wired", 20_000);
    expect(waiting()).toBe(0);
    expect(shown().length).toBeGreaterThanOrEqual(60);
    expect(shown()).toEqual(newestFirst(since).slice(0, shown().length));
  });

  it("count once when two relays send the same", async () => {
    app.stored = other.stored = [post(NOW - 100, STRANGER)];
    await openFeed();
    await choose("everything");
    const fresh = post(NOW, STRANGER);
    app.publish(fresh);
    await settle();
    other.publish(fresh);
    await settle();
    expect(waiting()).toBe(1);
  });

  it("do not wait in Following, which has always put them in", async () => {
    await openFeed();
    const fresh = post(NOW, FRIEND);
    other.publish(fresh);
    await settle();
    expect([shown(), waiting()]).toEqual([[fresh.id], 0]);
  });
});
