import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { ScriptedRelay, ScriptedSocket, clearScriptedRelays } from "@/__tests__/helpers/scriptedRelays";

const saved = vi.hoisted(() => ({ prefs: [] as unknown[] }));
vi.mock("@/features/friends/feedPrefsPersistence", () => ({
  persistCurrentFeedPrefs: () => saved.prefs.push(store.getState().feedPrefs.order),
}));

vi.mock("@/lib/api/nip98", () => ({ getSigner: () => null, buildNip98Header: async () => "Nostr signed" }));

import { APP_RELAY } from "@/lib/nostr/constants";
import { relayManager } from "@/lib/nostr/relayManager";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { resetEventPipelineCaches } from "@/lib/nostr/eventPipeline";
import { verifyBridge } from "@/lib/nostr/verifyWorkerBridge";
import { verifyEventSync } from "@/lib/nostr/verifyEvent";
import { enterFriendsFeed, leaveFriendsFeed, stopAllBgChatSubs } from "@/lib/nostr/groupSubscriptions";
import { loadMoreOf } from "@/lib/nostr/feedPager";
import { store, resetAll } from "@/store";
import { login, setFollowList, setMuteList } from "@/store/slices/identitySlice";
import { hideAccount, setFeedOrder, setFeedSource } from "@/store/slices/feedPrefsSlice";
import { removeEvent, trackDeletedNote } from "@/store/slices/eventsSlice";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import type { NostrEvent } from "@/types/nostr";
import { shownFeedOrder, type FeedOrderId } from "../feedOrders";
import { FRIENDS_FEED_ID, friendsFeedKey } from "../friendsFeedConstants";
import { selectFriendsFeedNoteIds, selectFriendsFeedNotes, selectWaitingCount } from "../friendsFeedSelectors";
import { loadMoreRanked } from "../rankedFeed";
import { switchFeedOrder } from "../switchFeedOrder";
import { switchFeedSource } from "../switchFeedSource";

/** The orders that the server makes, behind the real API helper, relay code,
 *  pipeline and store. Only the network is made up. */

const NOW = 1_780_000_000;
const HOUR = 3_600;
const hex64 = (n: number) => n.toString(16).padStart(64, "0");
const ME = hex64(0xe);
const ANN = hex64(0xa001);
const BOB = hex64(0xa002);

let nextId = 1;
function post(at: number, by = ANN, over: Partial<NostrEvent> = {}): NostrEvent {
  return { id: hex64(0x2_0000_0000 + nextId++), pubkey: by, created_at: at, kind: 1, tags: [], content: "hi", sig: "0".repeat(128), ...over };
}

type Item = { event: unknown; sensitive?: unknown } | null | string;
const item = (event: unknown, sensitive: unknown = false) => ({ event, sensitive });

/** The backend: a list by name, in pages. */
class Server {
  lists: Record<string, Item[]> = {};
  builtAt: unknown = NOW - 600;
  stale: unknown = false;
  /** Instead of an answer: an HTTP status with its code, or no network. */
  broken: [status: number, code: string] | "offline" | "silent" | undefined;
  /** In place of the page. */
  raw: unknown;
  /** ms until it answers. */
  delay = 5;
  pageSize = Infinity;
  readonly asked: { order: string; limit: string; cursor: string | null; headers: Record<string, string> }[] = [];

  readonly fetch = (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/feeds/nostr")) return Promise.reject(new Error("no network"));
    const q = url.searchParams;
    const name = q.get("order") === "top" ? `top-${q.get("window")}` : "algorithm";
    this.asked.push({ order: name, limit: q.get("limit")!, cursor: q.get("cursor"), headers: init.headers as Record<string, string> });
    // As it is now, whatever is set while the answer is on its way.
    const answer = this.answer(name, Number(q.get("limit")), q.get("cursor"));
    return new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      if (answer !== "silent") setTimeout(() => (answer === "offline" ? reject(new TypeError("Failed to fetch")) : resolve(answer)), this.delay);
    });
  };

  private answer(name: string, limit: number, cursor: string | null): Response | "offline" | "silent" {
    if (this.broken === "offline" || this.broken === "silent") return this.broken;
    if (this.broken) return Response.json({ error: "no", code: this.broken[1] }, { status: this.broken[0] });
    if (this.raw !== undefined) return Response.json({ data: this.raw });
    const all = this.lists[name];
    if (!all) return Response.json({ error: "no", code: "FEED_UNAVAILABLE" }, { status: 503 });
    const from = Number(cursor?.split(".")[1] ?? 0);
    const to = from + Math.min(limit, this.pageSize);
    return Response.json({
      data: { builtAt: this.builtAt, stale: this.stale, items: all.slice(from, to), next: to < all.length ? `list.${to}` : null },
    });
  }
}

const settle = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);
const ids = (events: NostrEvent[]) => events.map((e) => e.id);
const shown = () => ids(selectFriendsFeedNotes(store.getState()));
const order = () => shownFeedOrder(store.getState(), "notes");
const keyOf = (o: FeedOrderId) => friendsFeedKey("notes", "everything", o);
const metaOf = (o: FeedOrderId) => store.getState().feed.meta[keyOf(o)];
const openSubs = () => Object.keys(store.getState().spaces.subscriptions);

let server: Server;
let relay: ScriptedRelay;

async function openFeed(type = "notes"): Promise<void> {
  store.dispatch(setActiveSpace(FRIENDS_FEED_ID));
  store.dispatch(setActiveChannel(`${FRIENDS_FEED_ID}:${type}`));
  enterFriendsFeed(type);
  await settle();
}
/** Everything on screen, in an order that was chosen earlier. */
async function openIn(chosen: FeedOrderId, ms?: number): Promise<void> {
  store.dispatch(setFeedSource("everything"));
  store.dispatch(setFeedOrder(chosen));
  await openFeed();
  if (ms) await settle(ms);
}
async function choose(o: FeedOrderId, ms?: number): Promise<void> {
  switchFeedOrder(o);
  await settle(ms);
}
async function refresh(ms?: number): Promise<void> {
  enterFriendsFeed("notes", { refresh: true });
  await settle(ms);
}
async function more(o: FeedOrderId, ms?: number): Promise<void> {
  void loadMoreRanked(keyOf(o));
  await settle(ms);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1_000);
  server = new Server();
  vi.stubGlobal("WebSocket", ScriptedSocket);
  vi.stubGlobal("fetch", server.fetch);
  vi.mocked(verifyBridge.verify).mockResolvedValue(true);
  saved.prefs = [];
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(setFollowList({ follows: [ANN], createdAt: NOW }));
  relay = new ScriptedRelay(APP_RELAY);
  relayManager.connect(relay.url);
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

describe("the list", () => {
  it("is shown in the server's order, over pages, whatever the dates", async () => {
    const notes = [3, 1, 4, 2, 6, 5].map((h) => post(NOW - h * HOUR));
    server.lists.algorithm = notes.map((n) => item(n));
    server.pageSize = 2;
    await openIn("algorithm");
    expect(shown()).toEqual(ids(notes.slice(0, 2)));
    await more("algorithm");
    await more("algorithm");
    expect(shown()).toEqual(ids(notes));
    expect(selectFriendsFeedNoteIds(store.getState())).toEqual(ids(notes));
    expect(metaOf("algorithm")).toMatchObject({ hasMore: false, isLoadingMore: false, isRefreshing: false });
  });

  it("keeps the order of notes that were known already, from a relay or another list", async () => {
    const notes = [3, 1, 2].map((h) => post(NOW - h * HOUR));
    relay.stored = [...notes];
    server.lists = { algorithm: notes.map((n) => item(n)), "top-24h": [...notes].reverse().map((n) => item(n)) };
    await openIn("live");
    expect(shown()).toEqual(ids([notes[1], notes[2], notes[0]]));
    await choose("algorithm");
    expect(shown()).toEqual(ids(notes));
    await choose("top-24h");
    expect(shown()).toEqual(ids([...notes].reverse()));
    await choose("live");
    expect(shown()).toEqual(ids([notes[1], notes[2], notes[0]]));
  });

  it("asks for what was chosen, unsigned", async () => {
    server.lists = { algorithm: [], "top-6h": [], "top-24h": [], "top-7d": [] };
    await openIn("algorithm");
    await choose("top-6h");
    await choose("top-24h");
    await choose("top-7d");
    expect(server.asked.map((a) => a.order)).toEqual(["algorithm", "top-6h", "top-24h", "top-7d"]);
    expect(server.asked.every((a) => Object.keys(a.headers).length === 0)).toBe(true);
  });

  it("holds each note once, also when pages overlap or repeat one", async () => {
    const [a, b, c] = [post(NOW - 1), post(NOW - 2), post(NOW - 3)];
    server.lists.algorithm = [item(a), item(a), item(b), item(a), item(c), item(b)];
    server.pageSize = 3;
    await openIn("algorithm");
    await more("algorithm");
    expect(store.getState().events.spaceFeeds[keyOf("algorithm")]).toEqual(ids([a, b, c]));
  });
});

describe("what the server sends is not trusted", () => {
  it("checks signatures: altered and forged notes are dropped", async () => {
    vi.mocked(verifyBridge.verify).mockImplementation(async (e) => verifyEventSync(e));
    const sign = (content: string) =>
      JSON.parse(JSON.stringify(finalizeEvent({ kind: 1, created_at: NOW - 60, tags: [], content }, generateSecretKey()))) as NostrEvent;
    const real = sign("real");
    const altered = { ...sign("before"), content: "after" };
    const forged = { ...sign("mine"), pubkey: sign("other").pubkey };
    server.lists.algorithm = [item(altered), item(real), item(forged)];
    await openIn("algorithm");
    expect(shown()).toEqual([real.id]);
    expect(store.getState().events.entities[altered.id]).toBeUndefined();
  });

  it("shows our own copy of a note it sends altered", async () => {
    const note = post(NOW - 60);
    relay.stored = [note];
    server.lists.algorithm = [item({ ...note, content: "something else" })];
    await openIn("live");
    await choose("algorithm");
    expect(selectFriendsFeedNotes(store.getState()).map((e) => e.content)).toEqual(["hi"]);
  });

  it("drops what is not a public note, and keeps the rest of the page", async () => {
    const good = post(NOW - 60);
    server.lists.algorithm = [
      null,
      "x",
      item(null),
      item({}),
      item(post(NOW, ANN, { id: "short" })),
      item(post(NOW, ANN, { tags: "no" as never })),
      item(post(NOW + 10 * HOUR)),
      item(post(NOW, ANN, { kind: 0, content: "{}" })),
      item(post(NOW, ANN, { kind: 5, tags: [["e", good.id]] })),
      item(post(NOW, ANN, { tags: [["h", "space"]] })),
      item(good),
    ];
    await openIn("algorithm");
    expect(shown()).toEqual([good.id]);
    expect(store.getState().events.ids).toEqual([good.id]);
  });

  it.each([[null], [[]], [{ items: "no" }], [{ items: null, next: "x" }], [7]])("a page that is none (%j) is a failure, not an empty list", async (raw) => {
    server.lists = { algorithm: [item(post(NOW))], "top-6h": [] };
    await openIn("algorithm");
    server.raw = raw;
    await choose("top-6h");
    expect(metaOf("top-6h")).toMatchObject({ loadMoreError: "server", isRefreshing: false });
  });

  it("takes odd values of the other fields for none", async () => {
    server.raw = { items: [item(post(NOW))], builtAt: "soon", stale: "yes", next: 5 };
    await openIn("algorithm");
    expect(metaOf("algorithm")).toMatchObject({ hasMore: false, list: { builtAt: 0, stale: false } });
  });

  it("covers what the server found sensitive, and leaves the note as it was signed", async () => {
    const [a, b] = [post(NOW - 1), post(NOW - 2)];
    server.lists.algorithm = [item(a, true), item(b)];
    await openIn("algorithm");
    expect(store.getState().feed.sensitive).toEqual({ [a.id]: true });
    expect(store.getState().events.entities[a.id]).toEqual(a);
  });
});

describe("filters", () => {
  it("leaves out the muted, the hidden, the deleted and replies, as in the live order", async () => {
    const fine = post(NOW - 1);
    const byMuted = post(NOW - 2, BOB);
    const word = post(NOW - 3, ANN, { content: "buy SPAM now" });
    const deleted = post(NOW - 4);
    const reply = post(NOW - 5, ANN, { tags: [["e", fine.id]] });
    const last = post(NOW);
    store.dispatch(trackDeletedNote(deleted.id));
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: BOB }, { type: "word", value: "spam" }], createdAt: NOW }));
    server.lists.algorithm = [fine, byMuted, word, deleted, reply, last].map((n) => item(n));
    await openIn("algorithm");
    expect(shown()).toEqual(ids([fine, last]));
    store.dispatch(removeEvent(last.id));
    expect(shown()).toEqual([fine.id]);
    store.dispatch(hideAccount(ANN));
    expect(shown()).toEqual([]);
  });
});

describe("paging", () => {
  const replies = (n: number) => Array.from({ length: n }, () => item(post(NOW, ANN, { tags: [["e", hex64(1)]] })));

  it("goes on by itself over pages that show nothing, but not for ever", async () => {
    const note = post(NOW - 9);
    server.pageSize = 1;
    server.lists.algorithm = [...replies(3), item(note), ...replies(20)];
    await openIn("algorithm");
    expect(shown()).toEqual([note.id]);
    expect(server.asked).toHaveLength(4);
    await more("algorithm");
    expect(server.asked).toHaveLength(4 + 5);
    expect(metaOf("algorithm")).toMatchObject({ hasMore: true, isLoadingMore: false });
  });

  it("ends without an error when the server no longer keeps the list", async () => {
    const notes = [post(NOW - 1), post(NOW - 2)];
    server.pageSize = 1;
    server.lists.algorithm = notes.map((n) => item(n));
    await openIn("algorithm");
    server.broken = [410, "FEED_ENDED"];
    await more("algorithm");
    expect(shown()).toEqual([notes[0].id]);
    expect(metaOf("algorithm")).toMatchObject({ hasMore: false, isLoadingMore: false });
    expect(metaOf("algorithm").loadMoreError).toBeFalsy();
    await more("algorithm");
    expect(server.asked).toHaveLength(2);
  });

  it("ends when the server hands out the same page for ever", async () => {
    server.raw = { items: [], builtAt: NOW, stale: false, next: "again" };
    await openIn("algorithm");
    expect(server.asked).toHaveLength(2);
    expect(metaOf("algorithm").hasMore).toBe(false);
  });

  it.each([["offline"], [[503, "FEED_UNAVAILABLE"]], [[500, "INTERNAL"]]] as const)("keeps what is on screen when a page fails (%j), and tries again", async (broken) => {
    const notes = [post(NOW - 1), post(NOW - 2)];
    server.pageSize = 1;
    server.lists.algorithm = notes.map((n) => item(n));
    await openIn("algorithm");
    server.broken = broken as unknown as Server["broken"];
    await more("algorithm");
    expect([order(), shown()]).toEqual(["algorithm", [notes[0].id]]);
    expect(metaOf("algorithm")).toMatchObject({ loadMoreError: "server", hasMore: true, isLoadingMore: false });
    server.broken = undefined;
    await more("algorithm");
    expect(shown()).toEqual(ids(notes));
    expect(metaOf("algorithm").loadMoreError).toBeFalsy();
  });
});

describe("a first page that shows nothing, and a second that fails", () => {
  it("is an error to try again, and no reason to leave the order", async () => {
    const note = post(NOW - 1);
    server.pageSize = 1;
    server.lists.algorithm = [item(post(NOW, ANN, { tags: [["h", "space"]] })), item(note)];
    const { fetch } = server;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => (input.includes("cursor") ? Promise.reject(new TypeError("gone")) : fetch(input, init)));
    await openIn("algorithm");
    expect([order(), store.getState().feed.ranked, metaOf("algorithm").loadMoreError]).toEqual(["algorithm", "available", "server"]);
    vi.stubGlobal("fetch", fetch);
    await more("algorithm");
    expect(shown()).toEqual([note.id]);
  });
});

describe("refresh", () => {
  it("puts a new list in the place of the old one, once it is here", async () => {
    const [a, b] = [post(NOW - 1), post(NOW - 2)];
    server.lists.algorithm = [item(a)];
    await openIn("algorithm");
    const { no } = metaOf("algorithm").list!;
    server.lists.algorithm = [item(b)];
    enterFriendsFeed("notes", { refresh: true });
    expect([shown(), metaOf("algorithm").isRefreshing]).toEqual([[a.id], true]);
    await settle();
    expect([shown(), metaOf("algorithm").isRefreshing]).toEqual([[b.id], false]);
    expect(metaOf("algorithm").list!.no).not.toBe(no);
    expect(server.asked.map((q) => q.cursor)).toEqual([null, null]);
  });

  it("that fails keeps the old list, says so, and the next one may work", async () => {
    const [a, b] = [post(NOW - 1), post(NOW - 2)];
    server.lists.algorithm = [item(a)];
    await openIn("algorithm");
    server.broken = "offline";
    await refresh();
    expect([order(), shown()]).toEqual(["algorithm", [a.id]]);
    expect(metaOf("algorithm")).toMatchObject({ isRefreshing: false, list: { refreshFailed: true } });
    server.broken = undefined;
    server.lists.algorithm = [item(b)];
    await refresh();
    expect(shown()).toEqual([b.id]);
    expect(metaOf("algorithm").list!.refreshFailed).toBeFalsy();
  });

  it("is not needed to come back to a list, but an old one is replaced", async () => {
    server.lists = { algorithm: [item(post(NOW - 1))], "top-6h": [item(post(NOW - 2))] };
    await openIn("algorithm");
    await choose("top-6h");
    await choose("algorithm");
    expect(server.asked).toHaveLength(2);
    vi.setSystemTime((NOW + 2 * HOUR) * 1_000);
    await choose("top-6h");
    expect(server.asked).toHaveLength(3);
  });
});

describe("whether the server has these orders", () => {
  const availability = () => store.getState().feed.ranked;

  it("is asked once, with one small request, when Everything is shown", async () => {
    server.lists.algorithm = [item(post(NOW))];
    await openFeed();
    switchFeedSource("wired");
    await settle();
    expect([server.asked.length, availability()]).toEqual([0, "unknown"]);
    switchFeedSource("everything");
    await settle();
    expect(server.asked.map(({ order, limit }) => [order, limit])).toEqual([["algorithm", "1"]]);
    expect([order(), availability()]).toEqual(["live", "available"]);
    switchFeedSource("following");
    switchFeedSource("everything");
    await refresh();
    expect(server.asked).toHaveLength(1);
  });

  it("is not asked for media and articles, which have no other order", async () => {
    server.lists.algorithm = [item(post(NOW))];
    store.dispatch(setFeedSource("everything"));
    store.dispatch(setFeedOrder("algorithm"));
    await openFeed("media");
    await openFeed("articles");
    expect(server.asked).toEqual([]);
    expect(openSubs()).toEqual([friendsFeedKey("articles", "everything")]);
  });

  it.each([["offline"], ["silent"], [[404, "NOT_FOUND"]], [[503, "FEED_UNAVAILABLE"]], [[500, "INTERNAL"]]] as const)(
    "no (%j): the choice shows Live and is kept, until the server has it",
    async (broken) => {
      const live = post(NOW - 5);
      const ranked = post(NOW - 50);
      relay.stored = [live];
      server.lists["top-7d"] = [item(ranked)];
      server.broken = broken as unknown as Server["broken"];
      await openIn("top-7d", 20_000);
      expect([order(), shown(), availability()]).toEqual(["live", [live.id], "unavailable"]);
      expect(store.getState().feedPrefs.order).toBe("top-7d");
      expect(openSubs()).toEqual([keyOf("live")]);
      // It may be about that one list only, so another is asked for as well.
      const both = broken[1] === "FEED_UNAVAILABLE";
      expect(server.asked.map((a) => a.order)).toEqual(both ? ["top-7d", "algorithm"] : ["top-7d"]);
      expect(saved.prefs).toEqual([]);

      server.broken = undefined;
      await refresh();
      expect([order(), shown(), availability()]).toEqual(["top-7d", [ranked.id], "available"]);
      expect(openSubs()).toEqual([]);
    },
  );

  it("is asked again on a later visit when it was not there", async () => {
    server.broken = [404, "NOT_FOUND"];
    await openIn("live");
    expect(availability()).toBe("unavailable");
    server.broken = undefined;
    server.lists.algorithm = [];
    switchFeedSource("following");
    await settle();
    expect(server.asked).toHaveLength(1);
    switchFeedSource("everything");
    await settle();
    expect([server.asked.length, availability()]).toEqual([2, "available"]);
  });

  it("a question from before the choice was known does not overrule the list", async () => {
    server.broken = "offline";
    server.delay = 500;
    store.dispatch(setFeedSource("everything"));
    await openFeed("articles");
    store.dispatch(setActiveChannel(`${FRIENDS_FEED_ID}:notes`));
    enterFriendsFeed("notes");
    await settle(100);
    server.broken = undefined;
    const note = post(NOW - 1);
    server.lists.algorithm = [item(note)];
    await choose("algorithm", 450);
    expect([order(), metaOf("algorithm").isRefreshing]).toEqual(["algorithm", true]);
    await settle();
    expect([order(), shown()]).toEqual(["algorithm", [note.id]]);
  });

  it("can change to no: a new list that is refused goes to Live, which is opened again", async () => {
    const live = post(NOW - 5);
    relay.stored = [live];
    server.lists.algorithm = [item(post(NOW - 50))];
    await openIn("live");
    await choose("algorithm");
    server.broken = [503, "FEED_UNAVAILABLE"];
    await refresh();
    expect([order(), shown(), openSubs()]).toEqual(["live", [live.id], [keyOf("live")]]);
    // And not asked over and over.
    await settle(60_000);
    expect(server.asked).toHaveLength(4);
  });

  it("a server that hangs at the start holds the Feed up for 5 seconds, not longer", async () => {
    const live = post(NOW - 5);
    relay.stored = [live];
    server.broken = "silent";
    await openIn("algorithm", 5_000);
    expect([order(), shown()]).toEqual(["live", [live.id]]);
  });
});

describe("a server without one of the lists", () => {
  const live = post(NOW - 5);
  const ranked = post(NOW - 50);
  const state = () => [order(), shown(), store.getState().feed.ranked, store.getState().feed.rankedMissing];
  beforeEach(() => {
    relay.stored = [live];
    server.lists = { algorithm: [item(ranked)], "top-24h": [item(ranked)] };
  });

  it("shows Live for it, and the other orders can still be chosen", async () => {
    await openIn("live");
    await choose("top-6h");
    expect(state()).toEqual(["live", [live.id], "available", "top-6h"]);
    expect(store.getState().feedPrefs.order).toBe("top-6h");
    expect(openSubs()).toEqual([keyOf("live")]);
    await choose("algorithm");
    expect(state()).toEqual(["algorithm", [ranked.id], "available", null]);
  });

  it.each(["top-6h", "algorithm"] as const)("%s, chosen before: the same after a restart, and it is shown once it is there", async (chosen) => {
    delete server.lists[chosen];
    await openIn(chosen);
    expect(state()).toEqual(["live", [live.id], "available", chosen]);
    // No answer at all takes nothing away.
    server.broken = "offline";
    await refresh();
    expect(state()).toEqual(["live", [live.id], "available", chosen]);
    server.broken = undefined;
    await refresh();
    expect(state()).toEqual(["live", [live.id], "available", chosen]);
    server.lists[chosen] = [item(ranked)];
    await refresh();
    expect(state()).toEqual([chosen, [ranked.id], "available", null]);
  });

  it("choosing it again asks again, and choosing Live ends it", async () => {
    await openIn("top-6h");
    const before = server.asked.length;
    await choose("top-6h");
    expect(server.asked.slice(before).map((a) => a.order)).toEqual(["top-6h", "algorithm"]);
    expect(state()[3]).toBe("top-6h");
    await choose("live");
    expect(state()).toEqual(["live", [live.id], "available", null]);
  });

  it("leaves the choice open when it is the algorithm that is missing and Live is on", async () => {
    delete server.lists.algorithm;
    await openIn("live");
    expect(state()).toEqual(["live", [live.id], "available", null]);
  });

  it("another order, while it is found out: the late answer changes nothing", async () => {
    await openIn("live");
    server.delay = 500;
    await choose("top-6h", 700); // refused, and the other one is being asked for
    await choose("top-24h", 3_000);
    expect(state()).toEqual(["top-24h", [ranked.id], "available", null]);
  });
});

describe("a list that is read for long", () => {
  it("is still there when the Feed is opened again around it", async () => {
    server.lists.algorithm = [item(post(NOW - 1))];
    await openIn("algorithm");
    const { no } = metaOf("algorithm").list!;
    vi.setSystemTime((NOW + 2 * HOUR) * 1_000);
    enterFriendsFeed("notes"); // what "Show reposts" does
    await settle();
    expect([metaOf("algorithm").list!.no, server.asked.length]).toEqual([no, 1]);
    // An hour away from it is another matter.
    leaveFriendsFeed();
    vi.setSystemTime((NOW + 4 * HOUR) * 1_000);
    enterFriendsFeed("notes");
    await settle();
    expect(metaOf("algorithm").list!.no).not.toBe(no);
  });
});

describe("a request that was given up", () => {
  it("does not take the next one for the same list with it", async () => {
    const note = post(NOW - 1);
    server.lists.algorithm = [item(note)];
    await openIn("live");
    server.broken = "silent";
    await choose("algorithm", 10_000);
    await choose("live", 4_000);
    await choose("algorithm", 500); // joins the first request, which has half a second left
    server.broken = undefined;
    await settle(2_000);
    expect([shown(), metaOf("algorithm").loadMoreError ?? null]).toEqual([[note.id], null]);
  });
});

describe("switching while an answer is on its way", () => {
  const [inAlgorithm, inTop] = [post(NOW - 1), post(NOW - 2)];
  beforeEach(async () => {
    server.lists = { algorithm: [item(inAlgorithm)], "top-6h": [item(inTop)] };
    await openIn("live");
    server.delay = 500;
  });

  it("another order: the late answer is used nowhere", async () => {
    await choose("algorithm", 100);
    await choose("top-6h", 2_000);
    expect(shown()).toEqual([inTop.id]);
    expect(store.getState().events.spaceFeeds[keyOf("algorithm")]).toBeUndefined();
    expect(metaOf("algorithm").isRefreshing).toBe(false);
    await choose("algorithm", 2_000);
    expect(shown()).toEqual([inAlgorithm.id]);
  });

  it("another source: the late answer is used nowhere", async () => {
    await choose("algorithm", 100);
    switchFeedSource("wired");
    await settle(2_000);
    expect(shown()).toEqual([]);
    expect(store.getState().events.entities[inAlgorithm.id]).toBeUndefined();
  });

  it("another order, while the notes are being checked", async () => {
    vi.mocked(verifyBridge.verify).mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(true), 500)));
    await choose("algorithm", 700);
    await choose("top-6h", 3_000);
    expect(shown()).toEqual([inTop.id]);
    expect(store.getState().events.spaceFeeds[keyOf("algorithm")]).toBeUndefined();
  });

  it("another account: nothing of it reaches the store", async () => {
    await choose("algorithm", 100);
    stopAllBgChatSubs();
    store.dispatch(resetAll());
    store.dispatch(login({ pubkey: BOB, signerType: "nip07" }));
    await settle(2_000);
    expect(store.getState().events.ids).toEqual([]);
    expect(store.getState().feed).toMatchObject({ ranked: "unknown", meta: {}, sensitive: {} });
  });

  it("another account, while its availability is asked for", async () => {
    stopAllBgChatSubs();
    store.dispatch(resetAll());
    store.dispatch(login({ pubkey: BOB, signerType: "nip07" }));
    server.delay = 5_000;
    await openIn("live");
    expect(server.asked).toHaveLength(2);
    stopAllBgChatSubs();
    store.dispatch(resetAll());
    await settle(6_000);
    expect(store.getState().feed.ranked).toBe("unknown");
  });

  it("while more is loaded: the page is not put in, and can be loaded later", async () => {
    server.delay = 5;
    server.pageSize = 1;
    const second = post(NOW - 3);
    server.lists.algorithm.push(item(second));
    await choose("algorithm");
    server.delay = 500;
    await more("algorithm", 100);
    await choose("top-6h", 2_000);
    await choose("algorithm");
    expect(shown()).toEqual([inAlgorithm.id]);
    expect(metaOf("algorithm").isLoadingMore).toBe(false);
    await more("algorithm", 2_000);
    expect(shown()).toEqual(ids([inAlgorithm, second]));
  });

  it("a refresh while more is loaded: only the new list counts", async () => {
    server.delay = 5;
    server.pageSize = 1;
    const second = post(NOW - 3);
    server.lists.algorithm.push(item(second));
    await choose("algorithm");
    server.delay = 500;
    await more("algorithm", 100);
    await refresh(2_000);
    expect(shown()).toEqual([inAlgorithm.id]);
    expect(metaOf("algorithm")).toMatchObject({ isLoadingMore: false, isRefreshing: false, hasMore: true });
  });
});

describe("next to the live order", () => {
  it("the relays are not listened to while a list of the server is shown, and nothing waits", async () => {
    const live = post(NOW - 5);
    relay.stored = [live];
    server.lists.algorithm = [item(post(NOW - 50))];
    await openIn("live");
    expect(openSubs()).toEqual([keyOf("live")]);
    await choose("algorithm");
    expect(openSubs()).toEqual([]);
    expect(relay.requests.filter(({ subId }) => relay.listening(subId))).toEqual([]);
    relay.publish(post(NOW));
    await settle();
    expect(selectWaitingCount.notes(store.getState())).toBe(0);
    await choose("live");
    expect(openSubs()).toEqual([keyOf("live")]);
    expect([shown(), selectWaitingCount.notes(store.getState())]).toEqual([[live.id], 1]);
    expect(saved.prefs).toEqual(["algorithm", "live"]);
  });

  it("the chosen order is opened without asking the relays first", async () => {
    server.lists["top-24h"] = [item(post(NOW - 50))];
    await openIn("top-24h");
    expect(relay.requests).toEqual([]);
    expect(server.asked.map(({ order, limit }) => [order, limit])).toEqual([["top-24h", "30"]]);
  });

  it("is newest first and pages through the relays, as before", async () => {
    server.lists.algorithm = [item(post(NOW))];
    relay.stored = Array.from({ length: 70 }, (_, i) => post(NOW - i * 60));
    await openIn("live");
    expect(shown()).toEqual(ids(relay.stored.slice(0, 60)));
    void loadMoreOf(keyOf("live"));
    await settle(7_000);
    expect(shown()).toEqual(ids(relay.stored));
  });
});
