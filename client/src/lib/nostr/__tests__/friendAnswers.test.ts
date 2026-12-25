/**
 * Who is a friend, and what the app sends on its own for one
 * (docs/nips/NIP-XX-Friend-Requests.md, docs/DM_WIRE_CONTRACT.md §9).
 *
 * The pipeline, the decrypt queue, the inbox read, the store and the saved
 * state run for real. The crypto is stubbed, so that a test can say who signed
 * what and when, and the relay is a list of wraps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";

const APP = "ws://localhost:7777";
const ME = "a".repeat(64);
const BOB = "b".repeat(64);
const OTHER_ACCOUNT = "c".repeat(64);

interface Rumor {
  id: string;
  pubkey: string;
  created_at: number;
  tags: string[][];
  content: string;
}

const h = vi.hoisted(() => ({
  ids: 0,
  rumors: new Map<string, unknown>(),
  /** Wraps the signer cannot open right now. */
  locked: new Set<string>(),
  /** The signer seals once this is done. */
  sealing: Promise.resolve(),
  published: [] as string[],
  followed: [] as string[],
  /** Those of them that are tried again while the relays are silent. */
  keptTrying: [] as string[],
  /** A follow is saved once this is done. */
  saving: Promise.resolve(),
  saved: new Map<string, string>(),
  relay: { stored: [] as unknown[], connected: true, answers: true, back: null as null | ((url: string) => void) },
  serve: null as null | ((ids: string[]) => void),
}));

const newId = () => (++h.ids).toString(16).padStart(64, "0");
const now = () => Math.round(Date.now() / 1000);

vi.mock("@/lib/nostr/giftWrap", () => {
  const wrap = async (rumor: Rumor, to: string) => {
    await h.sealing;
    const id = (++h.ids).toString(16).padStart(64, "0");
    h.rumors.set(id, rumor);
    const created_at = Math.round(Date.now() / 1000) - 3600;
    return { wrap: { id, pubkey: "e".repeat(64), created_at, kind: 1059, tags: [["p", to]], content: "sealed", sig: "0".repeat(128) }, rumorId: rumor.id };
  };
  return {
    unwrapGiftWrap: async (event: NostrEvent) => {
      if (h.locked.has(event.id)) throw new Error("Bunker timed out");
      const rumor = h.rumors.get(event.id) as Rumor;
      return { sender: rumor.pubkey, content: rumor.content, kind: 14, tags: rumor.tags, wrapId: event.id, rumorId: rumor.id, createdAt: rumor.created_at };
    },
    buildRumor: async (pubkey: string, to: string, content: string, tags: string[][] = [], opts?: { createdAt?: number }) => ({
      id: (++h.ids).toString(16).padStart(64, "f"), pubkey, created_at: opts?.createdAt ?? Math.round(Date.now() / 1000), tags: [["p", to], ...tags], content,
    }),
    createGiftWrappedDM: (_: string, to: string, __: unknown, rumor: Rumor) => wrap(rumor, to),
    createSelfWrap: (_: string, __: string, ___: unknown, rumor: Rumor) => wrap(rumor, rumor.pubkey),
  };
});
vi.mock("@/lib/nostr/relayManager", () => {
  const base: Record<string, unknown> = {
    publishTracked: (event: NostrEvent) => {
      const { pubkey, tags } = h.rumors.get(event.id) as Rumor;
      const to = event.tags[0][1];
      if (to !== pubkey) h.published.push(`${pubkey[0]}: ${tags.find((t) => t[0] === "type")![1]} to ${to[0]}`);
      else h.relay.stored.push(event);
      return { sent: 1, accepted: Promise.resolve("ws://localhost:7777"), outcome: Promise.resolve({ acceptedBy: "ws://localhost:7777", byRelay: {} }) };
    },
    isConnected: () => h.relay.connected,
    negentropySync: async () =>
      h.relay.connected && h.relay.answers ? { need: (h.relay.stored as NostrEvent[]).map((e) => e.id), have: [] } : null,
    onReconnect: (cb: (url: string) => void) => {
      h.relay.back = cb;
      return () => (h.relay.back = null);
    },
  };
  return { relayManager: new Proxy(base, { get: (t, k: string) => (k in t ? t[k] : () => undefined) }) };
});
vi.mock("@/lib/nostr/subscriptionManager", () => ({
  subscriptionManager: {
    subscribe: (opts: { filters: Array<{ ids: string[] }> }) => {
      h.serve!(opts.filters[0].ids);
      return "sub";
    },
    close: () => {},
  },
}));
vi.mock("@/lib/nostr/dmRelayList", () => ({
  APP_RELAY_URL: "ws://localhost:7777",
  recipientTargets: async () => ({ targets: ["wss://peer"], countAs: ["wss://peer"] }),
  selfWrapTargets: () => ["ws://localhost:7777"],
}));
vi.mock("@/lib/nostr/follow", () => ({
  followUser: async (key: string, { keepTrying = false } = {}) => {
    h.followed.push(key);
    if (keepTrying) h.keptTrying.push(key);
    await h.saving;
    return true;
  },
  unfollowUser: async () => true,
}));
vi.mock("@/lib/db/userStateStore", async (original) => ({
  ...(await original<object>()),
  saveUserState: async (key: string, value: unknown) => void h.saved.set(key, JSON.stringify(value)),
  getUserState: async (key: string) => (h.saved.has(key) ? JSON.parse(h.saved.get(key)!) : undefined),
}));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addFriendRequest, declineFriendRequest, type FriendRequest } from "@/store/slices/friendRequestSlice";
import { startGiftWrapReconciliation } from "@/features/dm/dmSync";
import { processIncomingEvent, resetEventPipelineCaches } from "../eventPipeline";
import { flushPendingSave, loadFriendRequestState } from "../friendRequestPersistence";
import { acceptFriendRequestAction, cancelFriendRequestAction, removeFriendAction, sendFriendRequest } from "../friendRequest";

type Type = "friend_request" | "friend_request_accept" | "friend_request_remove";
/** What somebody said, as the relay keeps it for us: one wrap, with a date. */
function wrap(from: string, type: Type, at: number, text = ""): NostrEvent {
  const id = newId();
  const to = from === ME ? BOB : ME;
  h.rumors.set(id, { id: newId(), pubkey: from, created_at: at, tags: [["p", to], ["type", type]], content: text } satisfies Rumor);
  return { id, pubkey: "e".repeat(64), created_at: now() - 3600, kind: 1059, tags: [["p", ME]], content: "sealed", sig: "0".repeat(128) };
}
const asks = (from: string, at: number, text?: string) => wrap(from, "friend_request", at, text);
const saysYes = (from: string, at: number) => wrap(from, "friend_request_accept", at);
const removes = (from: string, at: number) => wrap(from, "friend_request_remove", at);

async function arrive(...wraps: NostrEvent[]) {
  for (const w of wraps) {
    await processIncomingEvent(w, "wss://relay.example");
    await vi.advanceTimersByTimeAsync(0);
  }
}
/** The app relay holds these, whether or not another relay sent them already. */
const keep = (...wraps: NostrEvent[]) => void h.relay.stored.push(...wraps);

const rows = () => store.getState().friendRequests.requests.filter((r) => r.pubkey === BOB);
const row = (direction: FriendRequest["direction"]) => rows().find((r) => r.direction === direction);
const friends = () => rows().some((r) => r.status === "accepted");
/** Bob's request, waiting for my answer. */
const card = () => row("incoming")?.status === "pending";
const bell = () => store.getState().notifications.notifications.map((n) => n.title);

let stop = () => {};
/** Sign in, with what this device has saved. */
async function start(pubkey = ME) {
  stop();
  store.dispatch(resetAll());
  resetEventPipelineCaches();
  store.dispatch(login({ pubkey, signerType: "tauri_keystore" }));
  if (pubkey === ME) await loadFriendRequestState();
  stop = startGiftWrapReconciliation(pubkey, () => [APP]);
}
async function restart() {
  flushPendingSave();
  await start();
}
/** Long enough for the inbox to be read, and for what waits for it. */
const caughtUp = () => vi.advanceTimersByTimeAsync(12_000);

function permutations<T>(list: T[]): T[][] {
  return list.length < 2 ? [list] : list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]));
}

const T0 = 1_766_000_000;
const DAY = 86_400;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: (T0 + 30 * DAY) * 1000 });
  h.rumors.clear();
  h.locked.clear();
  h.sealing = h.saving = Promise.resolve();
  h.published.length = h.followed.length = h.keptTrying.length = 0;
  h.saved.clear();
  h.relay = { stored: [], connected: true, answers: true, back: null };
  h.serve = (ids) => {
    for (const w of h.relay.stored as NostrEvent[]) if (ids.includes(w.id)) void processIncomingEvent(w, APP);
  };
  await start();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("an accept", () => {
  it.each([["", async () => {}], [", also after a restart", restart]] as const)(
    "that answers no request of mine is shown nowhere and makes no friend%s",
    async (_, between) => {
      await caughtUp();
      await arrive(saysYes(BOB, T0));
      await between();
      await caughtUp();
      expect(rows()).toEqual([]);
      expect(bell()).toEqual([]);
      expect(store.getState().identity.knownFollowers).toEqual([]);
      expect(h.followed).toEqual([]);
    },
  );

  const asked = () => asks(ME, T0);
  const answered = () => saysYes(BOB, T0 + 60);
  it.each([
    ["my request first", () => [asked(), answered()]],
    ["the accept first", () => [answered(), asked()]],
  ])("counts together with my request, whichever comes in first: %s", async (_, wraps) => {
    for (const between of [async () => {}, restart]) {
      h.saved.clear();
      h.followed.length = h.published.length = 0;
      await start();
      const [first, second] = wraps();
      await arrive(first);
      expect(friends()).toBe(false);
      await between();
      await arrive(second);
      expect(friends()).toBe(true);
      expect(bell()).toEqual(["Friend request accepted"]);
      expect(store.getState().identity.knownFollowers).toEqual([BOB]);
      await caughtUp();
      expect(h.followed).toEqual([BOB]);
      expect(h.published).toEqual([]);
    }
  });

  it("that waits counts as soon as I ask", async () => {
    await caughtUp();
    await arrive(saysYes(BOB, now() - 60));
    await sendFriendRequest(BOB);
    expect(friends()).toBe(true);
    expect(bell()).toEqual(["Friend request accepted"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.published).toEqual(["a: friend_request to b"]);
    expect(h.followed).toEqual([BOB]);
  });

  it("from before a removal does not count for a request from after it, in any order", async () => {
    const parts = { yes: () => saysYes(BOB, T0), removal: () => removes(ME, T0 + 60), request: () => asks(ME, T0 + 120) };
    for (const order of permutations(Object.keys(parts) as Array<keyof typeof parts>)) {
      for (const closedAfter of [0, 1, 2]) {
        h.saved.clear();
        h.followed.length = 0;
        await start();
        for (const [i, part] of order.entries()) {
          if (i > 0 && i === closedAfter) await restart();
          await arrive(parts[part]());
        }
        await caughtUp();
        const what = `${order.join(", ")}; closed after ${closedAfter}`;
        expect(friends(), what).toBe(false);
        expect(row("outgoing")?.status, what).toBe("pending");
        expect(h.followed, what).toEqual([]);
        // Without the removal the two do make a friend, and the bell says so.
        if (order[2] !== "removal") expect(bell(), what).toEqual([]);
      }
    }
  });

  it("from before I removed them here does not count when I ask again", async () => {
    await caughtUp();
    await arrive(asks(ME, T0), saysYes(BOB, T0 + 60));
    await removeFriendAction(BOB);
    await vi.advanceTimersByTimeAsync(5000);
    await sendFriendRequest(BOB);
    expect(friends()).toBe(false);
    // The relay sends the old answer once more.
    await arrive(saysYes(BOB, T0 + 60));
    expect(friends()).toBe(false);
    await arrive(saysYes(BOB, now()));
    expect(friends()).toBe(true);
  });

  it("after a removal of theirs counts for a request from after it only", async () => {
    await arrive(asks(ME, T0), removes(BOB, T0 + 60), saysYes(BOB, T0 + 120));
    expect(friends()).toBe(false);
    await arrive(asks(ME, T0 + 180));
    expect(friends()).toBe(true);
  });

  it.each([
    ["their request first", () => [asks(BOB, T0), saysYes(BOB, T0 + 60)]],
    ["the accept first", () => [saysYes(BOB, T0 + 60), asks(BOB, T0)]],
  ])("of theirs does not answer their own request: it waits for me (%s)", async (_, wraps) => {
    await arrive(...wraps());
    await caughtUp();
    expect(friends()).toBe(false);
    expect(card()).toBe(true);
    expect(bell()).toEqual(["Friend request"]);
    expect(h.published).toEqual([]);

    await acceptFriendRequestAction(BOB);
    expect(friends()).toBe(true);
    expect(h.published).toEqual(["a: friend_request_accept to b"]);
    expect(h.followed).toEqual([BOB]);
  });

  it("of mine, given on another device, makes a friend whether or not the request is here yet", async () => {
    for (const wraps of [[asks(BOB, T0), saysYes(ME, T0 + 60)], [saysYes(ME, T0 + 60), asks(BOB, T0)]]) {
      h.saved.clear();
      h.followed.length = 0;
      await start();
      await arrive(...wraps);
      expect(friends()).toBe(true);
      await caughtUp();
      expect(h.published).toEqual([]);
      expect(h.followed).toEqual([BOB]);
    }
  });
});

describe("what the app sends on its own", () => {
  /** Friends since T0, on this device and on the other one. */
  const alreadyFriends = () => {
    store.dispatch(addFriendRequest({ id: "old", pubkey: BOB, message: "", createdAt: T0, status: "accepted", direction: "incoming" }));
  };
  const IN_BETWEEN: [string, () => Promise<void>][] = [["", async () => {}], [", closed in between", restart]];

  // I removed Bob on another device, and Bob asked again after that.
  const again = () => asks(BOB, T0 + 2 * DAY, "again?");
  const removal = () => removes(ME, T0 + DAY);
  const ORDERS: [string, () => NostrEvent[]][] = [
    ["the request first", () => [again(), removal()]],
    ["the removal first", () => [removal(), again()]],
  ];

  describe.each(ORDERS)("a removal and a newer request, %s", (_, wraps) => {
    it.each(IN_BETWEEN)("leave a request that waits for me, and nothing goes out%s", async (__, between) => {
      alreadyFriends();
      const [first, second] = wraps();
      keep(first, second);
      await arrive(first);
      await between();
      await arrive(second);
      expect(friends()).toBe(false);
      expect(card()).toBe(true);
      expect(bell()).toEqual(["Friend request"]);
      await caughtUp();
      expect(h.published).toEqual([]);
      expect(h.followed).toEqual([]);
    });

    it("the same when only the first came in by itself, and the read finds the second", async () => {
      alreadyFriends();
      const [first, second] = wraps();
      keep(first, second);
      await arrive(first);
      await caughtUp();
      expect(friends()).toBe(false);
      expect(card()).toBe(true);
      expect(h.published).toEqual([]);
      expect(h.followed).toEqual([]);
    });
  });

  it("is the answer to a friend who asks again, once the stored wraps have been read", async () => {
    alreadyFriends();
    await arrive(again());
    await vi.advanceTimersByTimeAsync(7000);
    expect(friends()).toBe(true);
    expect(h.published).toEqual([]);
    await caughtUp();
    expect(h.published).toEqual(["a: friend_request_accept to b"]);
    // Later reads change nothing.
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(h.published).toHaveLength(1);
  });

  it("goes out at once when both ask within seconds, and the session has read everything", async () => {
    await caughtUp();
    await sendFriendRequest(BOB, "hi");
    await vi.advanceTimersByTimeAsync(3000);
    await arrive(asks(BOB, now()));
    expect(friends()).toBe(true);
    expect(rows().map((r) => r.status)).toEqual(["accepted", "accepted"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.published).toEqual(["a: friend_request to b", "a: friend_request_accept to b"]);
    expect(h.followed).toEqual([BOB]);
    // Bob's accept says the same thing. No second round.
    await arrive(saysYes(BOB, now()));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.published).toHaveLength(2);
  });

  it.each(IN_BETWEEN)("a follow does not come from an accept I took back later on another device%s", async (_, between) => {
    for (const second of [removes(ME, T0 + DAY), removes(BOB, T0 + DAY)]) {
      h.saved.clear();
      h.followed.length = 0;
      await start();
      const first = [asks(ME, T0), saysYes(BOB, T0 + 60)];
      keep(...first, second);
      await arrive(...first);
      expect(friends()).toBe(true);
      await between();
      await caughtUp();
      expect(friends()).toBe(false);
      expect(h.followed).toEqual([]);
    }
  });

  it("waits as long as the app relay does not answer, and goes out when it does", async () => {
    h.relay.answers = false;
    await arrive(asks(ME, T0), saysYes(BOB, T0 + 60));
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(friends()).toBe(true);
    expect(h.followed).toEqual([]);
    h.relay.answers = true;
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(h.followed).toEqual([BOB]);
  });

  it("waits while a stored wrap could not be opened: it may be a removal", async () => {
    const last = removes(ME, T0 + DAY);
    h.locked.add(last.id);
    keep(last);
    await arrive(asks(ME, T0), saysYes(BOB, T0 + 60));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.followed).toEqual([]);
    h.locked.clear();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(friends()).toBe(false);
    expect(h.followed).toEqual([]);
  });

  it("waits again after the app relay was away, until what it stored meanwhile is read", async () => {
    await caughtUp();
    h.relay.connected = false;
    alreadyFriends();
    // Another relay is quicker.
    await arrive(again());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.published).toEqual([]);
    keep(removal());
    h.relay.connected = true;
    h.relay.back!(APP);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.published).toEqual([]);
    await caughtUp();
    expect(card()).toBe(true);
    expect(h.published).toEqual([]);
  });

  it("is dropped when the account changes, and decided again when it is back", async () => {
    alreadyFriends();
    await arrive(again());
    flushPendingSave();
    await start(OTHER_ACCOUNT);
    await caughtUp();
    expect(h.published).toEqual([]);
    expect(h.followed).toEqual([]);
    expect(store.getState().friendRequests.requests).toEqual([]);

    keep(removal());
    await start();
    await caughtUp();
    expect(h.published).toEqual([]);
    expect(card()).toBe(true);
  });

  it("is still done when the app was closed before it could be", async () => {
    await arrive(asks(ME, T0), saysYes(BOB, T0 + 60));
    await restart();
    await caughtUp();
    expect(h.followed).toEqual([BOB]);
    await restart();
    await caughtUp();
    expect(h.followed).toEqual([BOB]);
  });

  it("holds up nobody else while a follow is not saved yet", async () => {
    const ANN = "d".repeat(64);
    h.saving = new Promise(() => {});
    store.dispatch(addFriendRequest({ id: "ann", pubkey: ANN, message: "", createdAt: T0, status: "pending", direction: "outgoing" }));
    await arrive(asks(ME, T0), saysYes(ANN, T0 + 60), saysYes(BOB, T0 + 60));
    await caughtUp();
    expect(h.followed).toEqual([ANN, BOB]);
    expect(h.keptTrying).toEqual([ANN, BOB]);
  });

  it("is no accept where another device gave it in the meantime", async () => {
    alreadyFriends();
    keep(saysYes(ME, T0 + 2 * DAY + 5));
    await arrive(again());
    await caughtUp();
    expect(friends()).toBe(true);
    expect(h.published).toEqual([]);
  });

  describe("as an answer", () => {
    /** The copy of the answer that my other devices read. */
    const sent = () => h.relay.stored[h.relay.stored.length - 1] as NostrEvent;
    const dateOf = (w: NostrEvent) => (h.rumors.get(w.id) as Rumor).created_at;

    it("has the date of the request, so that a removal from after the request ends it on every device", async () => {
      // Another device of mine, without a connection, removes Bob after he asked again.
      const request = again();
      const later = removes(ME, T0 + 2 * DAY + 3600);
      alreadyFriends();
      keep(request);
      await arrive(request);
      await caughtUp();
      expect(h.published).toEqual(["a: friend_request_accept to b"]);
      const answer = sent();
      expect(dateOf(answer)).toBe(T0 + 2 * DAY);
      // Its removal reaches the relay after the answer of this one.
      keep(later);
      await arrive(later);
      expect(rows()).toEqual([]);

      // A third device meets the three in any order.
      h.followed.length = 0;
      for (const order of permutations([request, answer, later])) {
        h.saved.clear();
        await start();
        alreadyFriends();
        await arrive(...order);
        await caughtUp();
        expect(rows()).toEqual([]);
        expect(h.followed).toEqual([]);
        expect(h.published).toHaveLength(1);
      }
    });

    it("has the current time while the date of the request is still ahead, and a removal right after it ends it", async () => {
      await caughtUp();
      alreadyFriends();
      const request = asks(BOB, now() + 90);
      await arrive(request);
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.published).toEqual(["a: friend_request_accept to b"]);
      const answer = sent();
      expect(dateOf(answer)).toBe(now() - 1);
      await vi.advanceTimersByTimeAsync(20_000);
      const later = removes(ME, now());
      await arrive(later);
      expect(friends()).toBe(false);

      for (const order of permutations([request, answer, later])) {
        h.saved.clear();
        await start();
        await arrive(...order);
        expect(friends()).toBe(false);
        expect(card()).toBe(true);
      }
    });

    it("has the current time when I click", async () => {
      await caughtUp();
      await arrive(asks(BOB, T0));
      await acceptFriendRequestAction(BOB);
      expect(dateOf(sent())).toBe(now());
      expect(friends()).toBe(true);

      // Adding somebody who waits for my answer is a click too.
      await removeFriendAction(BOB);
      await vi.advanceTimersByTimeAsync(5000);
      await arrive(asks(BOB, now()));
      await vi.advanceTimersByTimeAsync(5000);
      await sendFriendRequest(BOB);
      expect(dateOf(sent())).toBe(now());
      expect(friends()).toBe(true);
    });

    it("comes without a follow when a removal is read while it is on its way", async () => {
      alreadyFriends();
      await arrive(again());
      let sealed = () => {};
      h.sealing = new Promise<void>((done) => (sealed = done));
      await caughtUp();
      await arrive(removes(ME, T0 + 3 * DAY));
      sealed();
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.published).toEqual(["a: friend_request_accept to b"]);
      expect(rows()).toEqual([]);
      expect(h.followed).toEqual([]);
    });
  });

  // One that went out by itself has the date of the request.
  it.each([
    ["Bob's, to my request", () => [asks(ME, T0), saysYes(BOB, T0)]],
    ["mine from another device, to Bob's request", () => [asks(BOB, T0), saysYes(ME, T0)]],
  ])("an accept of the same second as the request answers it, in either order: %s", async (_, wraps) => {
    for (const between of [async () => {}, restart]) {
      for (const order of permutations([0, 1])) {
        h.saved.clear();
        h.followed.length = 0;
        await start();
        const both = wraps();
        await arrive(both[order[0]]);
        await between();
        await arrive(both[order[1]]);
        expect(friends()).toBe(true);
        await caughtUp();
        expect(h.followed).toEqual([BOB]);
        expect(h.published).toEqual([]);
      }
    }
  });

  it("is nothing for somebody I said no to", async () => {
    await caughtUp();
    await arrive(asks(BOB, T0));
    store.dispatch(declineFriendRequest(BOB));
    await caughtUp();
    expect(h.published).toEqual([]);
    expect(h.followed).toEqual([]);
  });
});

describe("the bell", () => {
  const entries = () =>
    store.getState().notifications.notifications.map((n) => ({ title: n.title, at: n.createdAt, announced: !n.read && !n.silent }));
  // After this file was loaded, whenever that is: the bell counts days from there.
  beforeEach(() => void vi.setSystemTime(4_000_000_000_000));

  it("announces an answer that comes in now, also when it has the date of an old request", async () => {
    await caughtUp();
    await arrive(asks(ME, T0));
    await arrive(saysYes(BOB, T0));
    expect(entries()).toEqual([{ title: "Friend request accepted", at: now(), announced: true }]);
  });

  it("lists the old answers of a first sign-in without announcing them", async () => {
    await arrive(asks(ME, T0), saysYes(BOB, T0 + 60));
    expect(entries()).toEqual([{ title: "Friend request accepted", at: T0 + 60, announced: false }]);
  });
});

describe("reading the inbox", () => {
  const ASKING = 320;

  it("opens everything the relay has for us, however much it is, and asks once for each", async () => {
    const wraps = Array.from({ length: ASKING }, (_, i) => {
      const w = asks(BOB, T0);
      (h.rumors.get(w.id) as Rumor).pubkey = i.toString(16).padStart(64, "0");
      return w;
    });
    keep(...wraps);
    const asked: string[] = [];
    const serve = h.serve!;
    h.serve = (ids) => {
      asked.push(...ids);
      serve(ids);
    };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.getState().friendRequests.requests).toHaveLength(ASKING);
    await vi.advanceTimersByTimeAsync(20 * 60_000); // another round
    expect(asked).toHaveLength(ASKING);
  });
});

describe("a request of mine", () => {
  it("that I took back is not brought to life by the answer to it", async () => {
    await caughtUp();
    await sendFriendRequest(BOB);
    await vi.advanceTimersByTimeAsync(5000);
    cancelFriendRequestAction(BOB);
    await vi.advanceTimersByTimeAsync(5000);
    await arrive(saysYes(BOB, now()));
    expect(friends()).toBe(false);
    expect(bell()).toEqual([]);
  });

  it("goes out although their clock is ahead and their removal seems to lie before us", async () => {
    await arrive(removes(BOB, now() + 90));
    await sendFriendRequest(BOB);
    expect(row("outgoing")?.status).toBe("pending");
  });
});

describe("rows saved by an earlier version", () => {
  it("stay friends, and nothing is sent for them", async () => {
    h.saved.set(
      "friend_requests",
      JSON.stringify({
        requests: [
          { id: "in", pubkey: BOB, message: "hi", createdAt: T0, status: "accepted", direction: "incoming" },
          { id: "out", pubkey: OTHER_ACCOUNT, message: "", createdAt: T0, status: "accepted", direction: "outgoing" },
        ],
        processedWrapIds: ["in", "out"],
      }),
    );
    await start();
    await caughtUp();
    expect(store.getState().friendRequests.requests.map((r) => r.status)).toEqual(["accepted", "accepted"]);
    expect(h.published).toEqual([]);
    expect(h.followed).toEqual([]);

    // A removal ends such a friendship like any other.
    await arrive(removes(BOB, T0 + DAY));
    expect(friends()).toBe(false);
  });
});
