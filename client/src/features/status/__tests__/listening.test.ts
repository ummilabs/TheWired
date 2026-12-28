/**
 * The "listening to" status: when it is said, when it is taken back, and what
 * it never says. The real store, signing lanes and signatures; the app relay
 * is one event, and the player is driven the way the audio element does it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as nip19 from "nostr-tools/nip19";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent, NostrFilter, UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  /** What the app relay has. Null: it does not answer. */
  relay: [] as NostrEvent[] | null,
  /** How long it takes to answer. */
  relayMs: 0,
  asked: [] as Array<{ filter: NostrFilter; relays: string[] }>,
  published: [] as Array<{ event: NostrEvent; relays: string[] }>,
  sk: new Uint8Array(32) as Uint8Array,
  signer: null as null | { signEvent: (e: UnsignedEvent) => Promise<NostrEvent> },
  /** How long the signer takes, per signature; the last one goes on. */
  signingMs: [0] as number[],
  signed: 0,
  stop: undefined as undefined | (() => void),
  storageFails: false,
}));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/db/userStateStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/userStateStore")>();
  return {
    ...real,
    getUserState: (key: string) => (h.storageFails ? Promise.reject(new Error("closed")) : real.getUserState(key)),
  };
});
vi.mock("@/lib/nostr/relayManager", () => ({
  INDEXER_URL_SET: new Set<string>(),
  isIndexerSafe: () => false,
  relayManager: {
    isSessionDropped: () => false,
    isConnected: () => true,
    closeSubscription: () => {},
    getWriteRelays: () => [{ url: "wss://a.test" }, { url: "wss://b.test" }],
    publish: (event: NostrEvent, relays: string[]) => {
      h.published.push({ event, relays });
      return relays.length;
    },
    subscribe: (opts: {
      filters: NostrFilter[];
      relayUrls: string[];
      onEvent: (e: NostrEvent) => void;
      onEOSE: (id: string, url: string) => void;
    }) => {
      const { relay } = h;
      h.asked.push({ filter: opts.filters[0], relays: opts.relayUrls });
      const answer = () => {
        relay?.forEach(opts.onEvent);
        opts.onEOSE("sub", opts.relayUrls[0]);
      };
      if (relay && h.relayMs > 0) setTimeout(answer, h.relayMs);
      else if (relay) queueMicrotask(answer);
      return "sub";
    },
  },
}));
vi.mock("@/lib/nostr/verifyWorkerBridge", async () => {
  const { verifyEventSync } = await import("@/lib/nostr/verifyEvent");
  return { verifyBridge: { verify: async (e: NostrEvent) => verifyEventSync(e) } };
});
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSigner: () => h.signer,
  startListener: (_: string, start: () => () => void) => {
    h.stop?.();
    h.stop = start();
  },
}));
vi.mock("@/lib/nostr/publish", () => ({
  signWithAccount: (unsigned: UnsignedEvent) => {
    if (!h.signer) throw new Error("No signer available");
    return h.signer.signEvent(unsigned);
  },
}));

import { store } from "@/store";
import { login, logout } from "@/store/slices/identitySlice";
import {
  addToQueue,
  nextTrack,
  setCurrentTrack,
  setDuration,
  setIsPlaying,
  setQueue,
  updatePosition,
} from "@/store/slices/musicSlice";
import { clearAllNotifications } from "@/store/slices/notificationSlice";
import { setActiveSpace, setSpaces } from "@/store/slices/spacesSlice";
import { setSidebarMode } from "@/store/slices/uiSlice";
import { getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { APP_RELAY } from "@/lib/nostr/constants";
import { verifyEventSync } from "@/lib/nostr/verifyEvent";
import type { Space } from "@/types/space";
import { LISTENING_KEY, setListening, startListening } from "../listening";
import { readStatus } from "../status";

const NOW = 1_800_000_000;
const ENCRYPTED = `e2e1-${"0".repeat(32)}`;

const band = generateSecretKey();
const BAND = getPublicKey(band);
const address = (d: string) => `31683:${BAND}:${d}`;
const track = (d: string, title: string, tags: string[][] = []) =>
  finalizeEvent(
    { kind: 31683, created_at: NOW - 1_000, content: "", tags: [["d", d], ["title", title], ["artist", "A Band"], ...tags] },
    band,
  ) as NostrEvent;

const SONG = address("song");
const OTHER = address("other");

let me: string;
let stop: (() => void) | undefined;
let runs = 0;

/** Let time pass the way it does for a player: its position moves along. */
async function pass(seconds: number, { moves = true } = {}) {
  for (let i = 0; i < seconds; i++) {
    await vi.advanceTimersByTimeAsync(1_000);
    // Storage does not go by the fake clock: whoever read from it before this
    // has an answer now.
    await getUserState(LISTENING_KEY).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const { player } = store.getState().music;
    if (moves && player.isPlaying) store.dispatch(updatePosition(player.position + 1));
  }
}
function play(trackId: string, duration = 200, queue = [SONG, OTHER]) {
  store.dispatch(setCurrentTrack({ trackId, queue: [...queue], queueIndex: queue.indexOf(trackId) }));
  store.dispatch(setDuration(duration));
}
const said = () => h.published.map(({ event }) => event.content);
const expiration = (event: NostrEvent) => Number(event.tags.find((t) => t[0] === "expiration")?.[1]);
const notices = () => store.getState().notifications.notifications.map((n) => n.title);

/** As a login does for somebody who has turned it on. */
async function start() {
  stop?.();
  await saveUserState(LISTENING_KEY, true);
  stop = startListening(me);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  // A millisecond on in each test: the id of a notice is its time.
  vi.setSystemTime(NOW * 1000 + runs++);
  const sk = generateSecretKey();
  me = getPublicKey(sk);
  Object.assign(h, {
    relay: [track("song", "Song")],
    relayMs: 0,
    asked: [],
    published: [],
    signingMs: [0],
    signed: 0,
    stop: undefined,
    storageFails: false,
    signer: {
      signEvent: async (unsigned: UnsignedEvent) => {
        const ms = h.signingMs[Math.min(h.signed++, h.signingMs.length - 1)];
        if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
        return finalizeEvent({ ...unsigned }, sk) as NostrEvent;
      },
    },
  });
  store.dispatch(logout());
  store.dispatch(login({ pubkey: me, signerType: "tauri_keystore" }));
  setActivePubkey(me);
  store.dispatch(setSpaces([]));
  store.dispatch(setSidebarMode("music"));
  store.dispatch(setIsPlaying(false));
  store.dispatch(setQueue([]));
  store.dispatch(clearAllNotifications());
});
afterEach(() => {
  stop?.();
  stop = undefined;
  h.stop?.();
  vi.useRealTimers();
});

describe("what is said", () => {
  it("names the track after 20 seconds of playing it, until its end", async () => {
    await start();
    play(SONG);
    await pass(19);
    expect(h.published).toEqual([]);
    await pass(2);
    expect(said()).toEqual(["Song - A Band"]);
    const [{ event, relays }] = h.published;
    expect(relays).toEqual(["wss://a.test", "wss://b.test"]);
    expect(event).toMatchObject({ kind: 30315, pubkey: me });
    expect(event.tags.map((t) => t[0])).toEqual(["d", "r", "a", "expiration"]);
    expect(event.tags[0]).toEqual(["d", "music"]);
    expect(event.tags[1][1]).toContain(`/music/track/${BAND}/song`);
    expect(event.tags[2]).toEqual(["a", SONG]);
    expect(Math.abs(expiration(event) - (NOW + 200))).toBeLessThanOrEqual(1);
    expect(Math.abs(event.created_at - (NOW + 20))).toBeLessThanOrEqual(1);
    expect(verifyEventSync(event)).toBe(true);
  });

  it("says it once per play, and leaves the end to the date in it", async () => {
    await start();
    play(SONG, 60, [SONG]);
    await pass(60);
    store.dispatch(nextTrack());
    await pass(60);
    expect(said()).toEqual(["Song - A Band"]);
  });

  it("says nothing about a track that is skipped before", async () => {
    await start();
    for (const id of [SONG, OTHER, SONG, OTHER]) {
      play(id);
      await pass(15);
    }
    store.dispatch(setIsPlaying(false));
    await pass(30);
    expect(h.published).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  it("says nothing about one that is over in a moment", async () => {
    await start();
    play(SONG, 28, [SONG]);
    await pass(28);
    expect(h.published).toEqual([]);
  });

  it("starts to count again after a jump, a pause and a stall", async () => {
    await start();
    play(SONG);
    await pass(15);
    store.dispatch(updatePosition(100));
    await pass(15);
    store.dispatch(setIsPlaying(false));
    store.dispatch(setIsPlaying(true));
    await pass(15);
    await pass(10, { moves: false });
    await pass(15);
    expect(h.published).toEqual([]);
    await pass(6);
    expect(said()).toEqual(["Song - A Band"]);
  });

  it("does not count time in which nothing plays", async () => {
    await start();
    play(SONG);
    await pass(60, { moves: false });
    expect(h.published).toEqual([]);
  });

  it("goes by the length of the track that plays, not of the one before", async () => {
    await start();
    play(SONG, 3_000);
    await pass(5);
    store.dispatch(setCurrentTrack({ trackId: SONG, queue: [SONG], queueIndex: 0 }));
    await pass(1);
    store.dispatch(setDuration(100));
    await pass(25);
    expect(Math.abs(expiration(h.published[0].event) - (NOW + 5 + 100))).toBeLessThanOrEqual(2);
  });

  it("leaves out an artist that is only a key", async () => {
    h.relay = [
      finalizeEvent({ kind: 31683, created_at: NOW - 5, content: "", tags: [["d", "song"], ["title", "Song"]] }, band) as NostrEvent,
    ];
    await start();
    play(SONG);
    await pass(21);
    expect(said()).toEqual(["Song"]);
  });

  it("links by its event to a track whose name is too long for any other link", async () => {
    const name = "a".repeat(300);
    const long = track(name, "Song");
    h.relay = [long];
    await start();
    play(address(name));
    await pass(21);
    const { url = "" } = readStatus(h.published[0].event)?.link ?? {};
    expect(nip19.decode(new URL(url).pathname.slice(1)).data).toMatchObject({ id: long.id, author: BAND });
  });
});

describe("when it is taken back", () => {
  async function announced() {
    await start();
    play(SONG);
    await pass(30);
    expect(said()).toEqual(["Song - A Band"]);
  }
  const takenBack = () => {
    expect(said()).toEqual(["Song - A Band", ""]);
    const [first, last] = h.published;
    expect(last.event.tags).toEqual([["d", "music"], ["expiration", String(expiration(first.event))]]);
    expect(last.event.created_at).toBeGreaterThan(first.event.created_at);
    expect(last.relays).toEqual(first.relays);
    expect(verifyEventSync(last.event)).toBe(true);
  };

  it.each([
    ["pause", () => void store.dispatch(setIsPlaying(false))],
    ["the next track", () => void store.dispatch(nextTrack())],
    ["a jump", () => void store.dispatch(updatePosition(150))],
    ["closing the window", () => void window.dispatchEvent(new Event("pagehide"))],
    ["logging out or changing the account, with a signer that is gone", () => {
      h.signer = null;
      stop?.();
    }],
  ])("%s takes it back at once", async (_, leave) => {
    await announced();
    leave();
    takenBack();
  });

  it("the next track is named after its own 20 seconds, with a later date", async () => {
    await announced();
    h.relay = [track("other", "Other")];
    store.dispatch(nextTrack());
    store.dispatch(setDuration(200));
    await pass(21);
    expect(said()).toEqual(["Song - A Band", "", "Other - A Band"]);
    const dates = h.published.map((p) => p.event.created_at);
    expect([...dates].sort((a, b) => a - b)).toEqual(dates);
    expect(new Set(dates).size).toBe(3);
  });

  it("nothing is said after it was turned off", async () => {
    await start();
    play(SONG);
    await pass(10);
    stop?.();
    await pass(60);
    expect(h.published).toEqual([]);
  });

  it.each([
    ["the relay was asked, and the signer is left alone", 2_000, [0], 0],
    ["the signer signed the way back", 0, [2_000], 1],
    ["the signer signed the status itself", 0, [0, 2_000], 2],
  ])("nothing is said when it was paused while %s", async (_, relayMs, signingMs, signed) => {
    Object.assign(h, { relayMs, signingMs });
    await start();
    play(SONG);
    await pass(21);
    store.dispatch(setIsPlaying(false));
    await pass(10);
    expect(h.signed).toBe(signed);
    expect(h.published).toEqual([]);
  });
});

describe("what is never named", () => {
  async function plays(trackId = SONG) {
    await start();
    play(trackId, 200, [trackId]);
    await pass(60);
  }

  it.each([
    ["private", [["visibility", "private"]]],
    ["unlisted", [["visibility", "unlisted"]]],
    ["with a visibility nobody knows", [["visibility", "friends"]]],
    ["for a space", [["h", "a-space"]]],
    ["off its author's catalog", [["catalog", "none"]]],
    ["moved to a shared project", [["moved", `31683:${"c".repeat(64)}:song`]]],
  ])("a track that is %s", async (_, tags) => {
    h.relay = [track("song", "Song", tags as string[][])];
    await plays();
    expect(h.asked).toHaveLength(1);
    expect(h.published).toEqual([]);
  });

  it("a track the app relay does not have: a draft, or one published nowhere", async () => {
    h.relay = [];
    await plays();
    expect(h.asked).toEqual([
      { filter: { kinds: [31683], authors: [BAND], "#d": ["song"], limit: 1 }, relays: [APP_RELAY] },
    ]);
    expect(h.published).toEqual([]);
  });

  it("a track the relay says nothing about", async () => {
    h.relay = null;
    await plays();
    expect(h.published).toEqual([]);
  });

  it("a file from this computer, which nobody is asked about", async () => {
    await plays("local:7f3a");
    expect(h.asked).toEqual([]);
    expect(h.published).toEqual([]);
  });

  it("a track the relay answers with something else", async () => {
    h.relay = [track("other", "Other")];
    await plays();
    h.relay = [{ ...track("song", "Song"), content: "changed" }];
    await plays();
    expect(h.published).toEqual([]);
  });

  it("a track that was made private a moment ago, whatever this computer still thinks", async () => {
    h.relay = [
      track("song", "Song"),
      finalizeEvent({ kind: 31683, created_at: NOW - 1, content: "", tags: [["d", "song"], ["title", "Song"], ["visibility", "private"]] }, band) as NostrEvent,
    ];
    await plays();
    expect(h.published).toEqual([]);
  });
});

describe("encrypted spaces", () => {
  const space = (id: string) => ({ id, name: id, hostRelay: "wss://a.test", mode: "read-write", channels: [] }) as unknown as Space;
  const openSpace = (id: string) => {
    store.dispatch(setSpaces([space(ENCRYPTED), space("plain")]));
    store.dispatch(setActiveSpace(id));
    store.dispatch(setSidebarMode("spaces"));
  };

  it("nothing that was started in one is named, also not after leaving it", async () => {
    await start();
    openSpace(ENCRYPTED);
    play(SONG);
    await pass(30);
    store.dispatch(setSidebarMode("music"));
    store.dispatch(nextTrack());
    store.dispatch(setDuration(200));
    h.relay = [track("other", "Other")];
    await pass(30);
    // A longer queue is still the one from the space, and so is a part of it.
    store.dispatch(addToQueue(address("third")));
    await pass(30);
    h.relay = [track("song", "Song")];
    play(SONG, 200, [SONG]);
    await pass(30);
    expect(h.published).toEqual([]);
  });

  it("something else that is started after leaving it is named", async () => {
    await start();
    openSpace(ENCRYPTED);
    play(OTHER, 200, [OTHER]);
    await pass(30);
    store.dispatch(setSidebarMode("music"));
    play(SONG, 200, [SONG]);
    await pass(30);
    expect(said()).toEqual(["Song - A Band"]);
  });

  it("a plain space next to it is no different from the music section", async () => {
    await start();
    openSpace("plain");
    play(SONG);
    await pass(30);
    expect(said()).toEqual(["Song - A Band"]);
  });

  it("a queue from before it was turned on may be from one, for somebody who is in one", async () => {
    openSpace(ENCRYPTED);
    play(SONG);
    store.dispatch(setSidebarMode("music"));
    await start();
    await pass(30);
    expect(h.published).toEqual([]);
  });
});

describe("a signer that asks", () => {
  it("gets no question about a second track after two, and the person is told", async () => {
    await setListening(true);
    expect(await getUserState(LISTENING_KEY)).toBe(true);
    h.signingMs = [10_000];
    h.signed = 0;
    play(SONG, 200, [SONG]);
    await pass(30);
    expect(notices()).toEqual([]);
    store.dispatch(updatePosition(50));
    await pass(30);
    expect(h.signed).toBe(2);
    expect(notices()).toEqual(["Your listening status is off now"]);
    expect(await getUserState(LISTENING_KEY)).toBe(false);
    store.dispatch(updatePosition(10));
    await pass(60);
    expect(h.signed).toBe(2);
    expect(h.published).toEqual([]);
  });

  const pause = () => {
    store.dispatch(setIsPlaying(false));
    store.dispatch(setIsPlaying(true));
  };
  const skip = () => {
    const next = store.getState().music.player.currentTrackId === SONG ? "other" : "song";
    h.relay = [track(next, "Next")];
    play(address(next), 400);
  };
  const jump = () => void store.dispatch(updatePosition(store.getState().music.player.position + 50));
  it.each([
    ["paused", pause, [10_000]],
    ["skipped", skip, [10_000]],
    ["jumped", jump, [10_000]],
    // Of the two signatures for a track, the first one came in time.
    ["paused", pause, [0, 10_000]],
  ])("a question counts also when the track is %s while it is open", async (_, leave, signingMs) => {
    await setListening(true);
    h.signingMs = signingMs;
    play(SONG, 400);
    for (let question = 1; question <= 2; question++) {
      h.signed = 0;
      await pass(21);
      expect(h.signed).toBe(signingMs.length);
      expect(notices()).toEqual([]);
      leave();
    }
    await pass(4);
    expect(notices()).toEqual(["Your listening status is off now"]);
    expect(await getUserState(LISTENING_KEY)).toBe(false);
    h.signed = 0;
    await pass(60);
    expect(h.signed).toBe(0);
    expect(h.published).toEqual([]);
  });

  it("a question that is still open after an account change does not count for the next account", async () => {
    await setListening(true);
    h.signingMs = [10_000];
    h.signed = 0;
    play(SONG, 400);
    await pass(30);
    store.dispatch(updatePosition(100));
    await pass(21);
    expect(h.signed).toBe(2);
    h.stop?.();
    const next = getPublicKey(generateSecretKey());
    store.dispatch(login({ pubkey: next, signerType: "tauri_keystore" }));
    setActivePubkey(next);
    await saveUserState(LISTENING_KEY, true);
    await pass(10);
    expect(notices()).toEqual([]);
    expect(await getUserState(LISTENING_KEY)).toBe(true);
  });

  it("a slow answer now and then is no reason to turn it off", async () => {
    await setListening(true);
    h.signed = 0;
    // Slow, two in time, slow again, two in time.
    h.signingMs = [5_000, 0, 0, 5_000, 0];
    play(SONG, 400, [SONG]);
    await pass(30);
    for (const position of [50, 100, 150]) {
      store.dispatch(updatePosition(position));
      await pass(30);
    }
    expect(notices()).toEqual([]);
    expect(said().filter(Boolean)).toHaveLength(2);
  });

  it("nothing is published when only the way back was signed in time", async () => {
    await start();
    h.signingMs = [0, 10_000];
    play(SONG);
    await pass(40);
    expect(h.signed).toBe(2);
    expect(h.published).toEqual([]);
  });

  it("nothing is published when an extension signs for another account", async () => {
    const other = generateSecretKey();
    h.signer = { signEvent: async (e) => finalizeEvent({ ...e }, other) as NostrEvent };
    await start();
    play(SONG);
    await pass(40);
    expect(h.published).toEqual([]);
  });

  it("asks a remote signer in the lane of its own, so that nothing else waits behind it", async () => {
    store.dispatch(login({ pubkey: me, signerType: "nip46" }));
    await start();
    h.signingMs = [10_000];
    play(SONG);
    await pass(21);
    const { signingQueue } = await import("@/lib/nostr/signingQueue");
    const done = vi.fn();
    void signingQueue.enqueue(async () => {}).then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalled();
  });
});

describe("the setting", () => {
  it("starts it, and is kept for this account only", async () => {
    expect(await setListening(true)).toBeNull();
    // The two signatures it asked for went nowhere.
    expect(h.signed).toBe(2);
    expect(h.published).toEqual([]);
    play(SONG);
    await pass(21);
    expect(said()).toEqual(["Song - A Band"]);
    setActivePubkey("b".repeat(64));
    expect(await getUserState(LISTENING_KEY)).toBeUndefined();
  });

  it("turned off, takes back what is said and says no more", async () => {
    await setListening(true);
    play(SONG);
    await pass(30);
    expect(await setListening(false)).toBeNull();
    expect(said()).toEqual(["Song - A Band", ""]);
    store.dispatch(updatePosition(5));
    await pass(60);
    expect(said()).toHaveLength(2);
    expect(await getUserState(LISTENING_KEY)).toBe(false);
  });

  it("counts in all windows: turned off or on in another one, this one keeps to it", async () => {
    await setListening(true);
    h.signed = 0;
    await saveUserState(LISTENING_KEY, false);
    play(SONG, 400);
    await pass(60);
    expect(h.asked).toEqual([]);
    expect(h.signed).toBe(0);
    await saveUserState(LISTENING_KEY, true);
    store.dispatch(updatePosition(100));
    await pass(21);
    expect(said()).toEqual(["Song - A Band"]);
  });

  it("nothing is said while it cannot be read", async () => {
    await start();
    h.storageFails = true;
    play(SONG);
    await pass(60);
    expect(h.signed).toBe(0);
    expect(h.published).toEqual([]);
  });

  it("stays off when the signer refuses", async () => {
    h.signer = { signEvent: () => Promise.reject(new Error("no")) };
    expect(await setListening(true)).toMatch("did not sign");
    expect(await getUserState(LISTENING_KEY)).toBeUndefined();
    expect(h.stop).toBeUndefined();
  });

  it("stays off when the signer asks each time, however long the first question took", async () => {
    h.signingMs = [60_000, 60_000];
    const answer = setListening(true);
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await answer).toMatch("kind 30315");
    expect(await getUserState(LISTENING_KEY)).toBeUndefined();
  });

  it("turns on when the person tells the signer to stop asking", async () => {
    h.signingMs = [60_000, 200];
    const answer = setListening(true);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await answer).toBeNull();
    expect(await getUserState(LISTENING_KEY)).toBe(true);
  });

  it.each([
    ["first", [5_000]],
    ["second", [0, 2_000]],
  ])("does not turn on for an account that was left during the %s signature", async (_, signingMs) => {
    h.signingMs = signingMs;
    const answer = setListening(true);
    await vi.advanceTimersByTimeAsync(1_000);
    store.dispatch(login({ pubkey: "b".repeat(64), signerType: "tauri_keystore" }));
    setActivePubkey("b".repeat(64));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await answer).toBeNull();
    expect(await getUserState(LISTENING_KEY)).toBeUndefined();
    expect(h.stop).toBeUndefined();
  });
});
