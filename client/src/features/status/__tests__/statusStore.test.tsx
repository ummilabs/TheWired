/**
 * Reading the statuses of the people on screen, and writing one's own. Real
 * signatures and the real one-shot request; the relays are a map from address
 * to the events each of them holds.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent, NostrFilter, UnsignedEvent } from "@/types/nostr";

interface FakeRelay {
  holds: NostrEvent[];
  connected: boolean;
  /** Never answers a request. */
  silent: boolean;
}

const h = vi.hoisted(() => ({
  relays: {} as Record<string, FakeRelay>,
  requests: [] as Array<{ filter: NostrFilter; relays: string[]; priority?: string }>,
  open: new Set<string>(),
  published: [] as UnsignedEvent[],
  sk: new Uint8Array(32) as Uint8Array,
}));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/relayManager", () => ({
  INDEXER_URL_SET: new Set<string>(),
  isIndexerSafe: () => false,
  relayManager: {
    isSessionDropped: () => false,
    isConnected: (url: string) => h.relays[url]?.connected === true,
    closeSubscription: (id: string) => h.open.delete(id),
    subscribe: (opts: {
      filters: NostrFilter[];
      relayUrls: string[];
      priority?: string;
      onEvent: (e: NostrEvent, url: string) => void;
      onEOSE: (id: string, url: string) => void;
    }) => {
      const id = `sub-${h.requests.length}`;
      const [filter] = opts.filters;
      h.requests.push({ filter, relays: opts.relayUrls, priority: opts.priority });
      h.open.add(id);
      for (const url of opts.relayUrls) {
        if (h.relays[url].silent) continue;
        queueMicrotask(() => {
          for (const e of h.relays[url].holds) if (filter.authors?.includes(e.pubkey)) opts.onEvent(e, url);
          opts.onEOSE(id, url);
        });
      }
      return id;
    },
  },
}));
vi.mock("@/lib/nostr/verifyWorkerBridge", async () => {
  const { verifyEventSync } = await import("@/lib/nostr/verifyEvent");
  return { verifyBridge: { verify: async (e: NostrEvent) => verifyEventSync(e) } };
});
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: async (unsigned: UnsignedEvent) => {
    h.published.push(unsigned);
    return finalizeEvent({ ...unsigned }, h.sk);
  },
}));

import { store } from "@/store";
import { login, logout, setMuteList, setRelayList, type MuteEntry } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import { forgetStatuses, noteStatus, useStatuses, writeStatus } from "../statusStore";

const NOW = 1_800_000_000;
const MINE = "wss://mine.test";
const [APP, SECOND] = BOOTSTRAP_RELAYS;

function person() {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  return {
    sk,
    pubkey,
    says: (content: string, created_at = NOW - 60, tags: string[][] = [["d", "general"]]) =>
      finalizeEvent({ kind: 30315, created_at, tags, content }, sk) as NostrEvent,
  };
}
type Person = ReturnType<typeof person>;

const relay = (...holds: NostrEvent[]): FakeRelay => ({ holds, connected: true, silent: false });
const onScreen = (pubkey: string | null) => renderHook(({ pk }) => useStatuses(pk), { initialProps: { pk: pubkey } });
const text = (line: { result: { current: ReturnType<typeof useStatuses> } }) => line.result.current.general?.text;

/** Let the requests that are due go out and be answered. */
const wait = (ms = 100) => act(() => vi.advanceTimersByTimeAsync(ms));

function signIn(): Person {
  const me = person();
  h.sk = me.sk;
  store.dispatch(login({ pubkey: me.pubkey, signerType: "tauri_keystore" }));
  store.dispatch(setRelayList({ entries: [{ url: MINE, mode: "read+write" }], createdAt: 1 }));
  return me;
}

let me: Person;
let ana: Person;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(NOW * 1000);
  h.relays = { [MINE]: relay(), [APP]: relay(), [SECOND]: relay() };
  for (const url of BOOTSTRAP_RELAYS) h.relays[url] ??= relay();
  h.requests = [];
  h.published = [];
  h.open.clear();
  store.dispatch(setDisabledRelays([]));
  store.dispatch(logout());
  me = signIn();
  ana = person();
  forgetStatuses();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("who is asked, and how often", () => {
  it("asks about everybody on screen in one request, and closes it with the answer", async () => {
    const people = Array.from({ length: 30 }, person);
    h.relays[APP].holds = people.map((p, i) => p.says(`Status ${i}`));
    const lines = people.map((p) => onScreen(p.pubkey));
    await wait();

    expect(h.requests).toHaveLength(1);
    const [{ filter, relays, priority }] = h.requests;
    expect(filter).toEqual({ kinds: [30315], authors: people.map((p) => p.pubkey), "#d": ["general", "music"], limit: 60 });
    expect(relays).toEqual([MINE, ...BOOTSTRAP_RELAYS]);
    expect(priority).toBe("lookup");
    expect(h.open.size).toBe(0);
    expect(lines.map(text)).toEqual(people.map((_, i) => `Status ${i}`));
  });

  it("asks only over connections there are", async () => {
    h.relays[SECOND].connected = false;
    onScreen(ana.pubkey);
    await wait();
    expect(h.requests[0].relays).not.toContain(SECOND);
    expect(h.requests[0].relays).toContain(MINE);
  });

  it("asks about more than a hundred people one request after the other", async () => {
    const keys = Array.from({ length: 250 }, (_, i) => i.toString(16).padStart(64, "0"));
    keys.forEach(onScreen);
    await act(() => vi.advanceTimersByTimeAsync(50));
    await wait();
    expect(h.requests.map((r) => r.filter.authors?.length)).toEqual([100, 100, 50]);
  });

  it("leaves out what is no key, which would cost the others their answer", async () => {
    onScreen("not-a-key");
    onScreen(ana.pubkey.toUpperCase());
    onScreen(ana.pubkey);
    await wait();
    expect(h.requests.map((r) => r.filter.authors)).toEqual([[ana.pubkey]]);
  });

  it("keeps the answer: a name that comes back is shown at once, and not asked about", async () => {
    h.relays[APP].holds = [ana.says("In the studio")];
    const first = onScreen(ana.pubkey);
    await wait();
    first.unmount();
    await wait(60_000);
    const again = onScreen(ana.pubkey);
    expect(text(again)).toBe("In the studio");
    await wait();
    expect(h.requests).toHaveLength(1);
  });

  it("asks again after five minutes about somebody who stays on screen", async () => {
    h.relays[APP].holds = [ana.says("In the studio")];
    const line = onScreen(ana.pubkey);
    await wait(4 * 60_000);
    expect(h.requests).toHaveLength(1);
    h.relays[APP].holds = [ana.says("On tour", NOW + 60)];
    await wait(2 * 60_000);
    expect(h.requests).toHaveLength(2);
    expect(text(line)).toBe("On tour");
  });

  it("asks again after a minute when no relay answered", async () => {
    for (const url of Object.keys(h.relays)) h.relays[url].silent = true;
    const line = onScreen(ana.pubkey);
    await wait(5_000);
    expect(h.requests).toHaveLength(1);
    expect(h.open.size).toBe(0);
    h.relays[APP] = relay(ana.says("Back"));
    await wait(125_000);
    expect(h.requests).toHaveLength(2);
    expect(text(line)).toBe("Back");
  });

  it("asks nothing while the window is hidden", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    onScreen(ana.pubkey);
    await wait(10 * 60_000);
    expect(h.requests).toHaveLength(0);
    hidden.mockReturnValue(false);
    await wait(60_000);
    expect(h.requests).toHaveLength(1);
  });

  it("does nothing at all when nobody is on screen", async () => {
    onScreen(null);
    onScreen(ana.pubkey).unmount();
    await wait(60 * 60_000);
    expect(h.requests).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("which one is shown", () => {
  it("is the newest one any relay has", async () => {
    h.relays[MINE].holds = [ana.says("Old", NOW - 500)];
    h.relays[SECOND].holds = [ana.says("New", NOW - 100)];
    h.relays[APP].holds = [ana.says("Older", NOW - 900)];
    const line = onScreen(ana.pubkey);
    await wait();
    expect(text(line)).toBe("New");
  });

  it("is never one that somebody else has signed", async () => {
    const real = ana.says("Real", NOW - 500);
    h.relays[MINE].holds = [
      { ...ana.says("Real", NOW - 100), content: "Forged" },
      { ...person().says("Forged"), pubkey: ana.pubkey },
    ];
    h.relays[APP].holds = [real];
    const line = onScreen(ana.pubkey);
    await wait();
    expect(line.result.current).toMatchObject({ general: { id: real.id, text: "Real" } });
  });

  it("is not one from the future, or of another kind or type", async () => {
    h.relays[APP].holds = [
      ana.says("Tomorrow", NOW + 86_400),
      ana.says("Gaming", NOW, [["d", "gaming"]]),
      finalizeEvent({ kind: 1, created_at: NOW, tags: [["d", "general"]], content: "A note" }, ana.sk) as NostrEvent,
      ana.says("Now", NOW - 5),
    ];
    const line = onScreen(ana.pubkey);
    await wait();
    expect(line.result.current).toEqual({ general: expect.objectContaining({ text: "Now" }) });
  });

  it("is nothing when the newest one was cleared", async () => {
    h.relays[MINE].holds = [ana.says("Busy", NOW - 500)];
    h.relays[APP].holds = [ana.says("", NOW - 100)];
    const line = onScreen(ana.pubkey);
    await wait();
    expect(line.result.current).toEqual({});
  });

  it("goes away on the second it says, with nobody asking", async () => {
    h.relays[APP].holds = [
      ana.says("Lunch", NOW - 60, [["d", "general"], ["expiration", String(NOW + 90)]]),
      ana.says("A song - A band", NOW - 60, [["d", "music"], ["expiration", String(NOW + 40)]]),
    ];
    const line = onScreen(ana.pubkey);
    await wait(39_000);
    expect(line.result.current).toMatchObject({ general: { text: "Lunch" }, music: { text: "A song - A band" } });
    await wait(1_000);
    expect(line.result.current).toEqual({ general: expect.anything() });
    await wait(49_000);
    expect(text(line)).toBe("Lunch");
    await wait(1_000);
    expect(line.result.current).toEqual({});
    expect(h.requests).toHaveLength(1);
  });

  it("is not one that is over", async () => {
    h.relays[APP].holds = [ana.says("Lunch", NOW - 600, [["d", "general"], ["expiration", String(NOW)]])];
    const line = onScreen(ana.pubkey);
    await wait();
    expect(line.result.current).toEqual({});
  });

  it("does not go back to an older one that some relay still has", async () => {
    h.relays[MINE].holds = [ana.says("Yesterday", NOW - 86_400)];
    h.relays[APP].holds = [ana.says("Today", NOW - 60)];
    const line = onScreen(ana.pubkey);
    await wait();
    h.relays[APP].connected = false;
    await wait(60 * 60_000);
    expect(h.requests.length).toBeGreaterThan(5);
    expect(text(line)).toBe("Today");
  });

  it("goes when all relays say there is none, not counting one that is turned off", async () => {
    h.relays[APP].holds = [ana.says("In the studio")];
    h.relays[SECOND].connected = false;
    store.dispatch(setDisabledRelays([SECOND]));
    const line = onScreen(ana.pubkey);
    await wait();
    expect(text(line)).toBe("In the studio");
    h.relays[APP].holds = [];
    await wait(5 * 60_000 + 1_000);
    expect(text(line)).toBeUndefined();
  });

  it("goes when all relays say there is none, and stays a while when one of them is silent", async () => {
    h.relays[APP].holds = [ana.says("Away")];
    const line = onScreen(ana.pubkey);
    await wait();
    h.relays[APP].holds = [];
    h.relays[APP].silent = true;
    await wait(6 * 60_000);
    expect(text(line)).toBe("Away");
    await wait(15 * 60_000);
    expect(line.result.current).toEqual({});

    h.relays[APP] = relay(ana.says("Back"));
    await wait(6 * 60_000);
    expect(text(line)).toBe("Back");
    h.relays[APP].holds = [];
    await wait(6 * 60_000);
    expect(line.result.current).toEqual({});
  });
});

const mute = (type: MuteEntry["type"], ...values: string[]) =>
  act(() => void store.dispatch(setMuteList({ mutes: values.map((value) => ({ type, value })), createdAt: NOW })));

describe("muted people", () => {
  it("are not asked about", async () => {
    mute("pubkey", ana.pubkey);
    onScreen(ana.pubkey);
    await wait(10 * 60_000);
    expect(h.requests).toHaveLength(0);
  });

  it("disappear at once, and come back when the block is lifted", async () => {
    h.relays[APP].holds = [ana.says("Hello")];
    const line = onScreen(ana.pubkey);
    await wait();
    mute("pubkey", ana.pubkey);
    expect(line.result.current).toEqual({});
    mute("pubkey");
    expect(text(line)).toBe("Hello");
  });

  it("does not hide the person's own status, whatever the list says", async () => {
    h.relays[APP].holds = [me.says("Me")];
    mute("pubkey", me.pubkey);
    const line = onScreen(me.pubkey);
    await wait();
    expect(text(line)).toBe("Me");
  });
});

describe("what the person does not want to read", () => {
  const BAND = "ab".repeat(32);
  const LINKED = [["d", "general"], ["r", "https://casino.example/bonus"]];
  const TRACK = [["d", "general"], ["a", `31683:${BAND}:song`]];

  it.each<[string, MuteEntry["type"], string, string, string[][]?]>([
    ["with a muted word", "word", "butler", "The Butler did it"],
    ["with a muted hashtag", "tag", "finale", "Watching the #Finale"],
    ["with a link to a site that has a muted word in its name", "word", "casino", "Good evening", LINKED],
    ["about a track by somebody muted", "pubkey", BAND, "Good evening", TRACK],
  ])("leaves out a status %s", async (_, type, value, content, tags) => {
    h.relays[APP].holds = [ana.says(content, NOW - 60, tags), me.says(content, NOW - 60, tags)];
    const [hers, mine] = [onScreen(ana.pubkey), onScreen(me.pubkey)];
    await wait();
    expect(text(hers)).toBeDefined();
    mute(type, value);
    expect(hers.result.current).toEqual({});
    expect(text(mine)).toBeDefined();
  });

  it("leaves out one with a content warning, unless covers are turned off", async () => {
    const tags = [["d", "general"], ["content-warning", "spoilers"]];
    h.relays[APP].holds = [ana.says("Hello", NOW - 60, tags), me.says("Me", NOW - 60, tags)];
    const [hers, mine] = [onScreen(ana.pubkey), onScreen(me.pubkey)];
    await wait();
    expect(hers.result.current).toEqual({});
    expect(text(mine)).toBe("Me");
    localStorage.setItem("thewired_app_settings", JSON.stringify({ alwaysShowSensitive: true }));
    await wait(60_000);
    expect(text(hers)).toBe("Hello");
  });
});

describe("another account", () => {
  it("starts with nothing, and lets its login finish before it asks", async () => {
    h.relays[APP].holds = [ana.says("Hello")];
    const line = onScreen(ana.pubkey);
    await wait();
    expect(text(line)).toBe("Hello");
    act(() => void signIn());
    expect(line.result.current).toEqual({});
    await wait(9_900);
    expect(h.requests).toHaveLength(1);
    await wait(200);
    expect(h.requests).toHaveLength(2);
    expect(text(line)).toBe("Hello");
  });

  it("does not get the answer to a question of the one before", async () => {
    h.relays[APP].holds = [ana.says("Hello")];
    h.relays[MINE].silent = true;
    const line = onScreen(ana.pubkey);
    await wait(1_000);
    expect(h.requests).toHaveLength(1);
    act(() => void signIn());
    await wait(5_000);
    expect(line.result.current).toEqual({});
  });
});

describe("one's own status", () => {
  const mine = () => onScreen(me.pubkey);
  const write = (written: string, expires?: number) => act(() => writeStatus(written, expires));

  it("is published with its end, and shown at once", async () => {
    const line = mine();
    await write("  In the\nstudio ", NOW + 3_600);
    expect(h.published).toEqual([
      { pubkey: me.pubkey, kind: 30315, created_at: NOW, content: "In the studio", tags: [["d", "general"], ["expiration", String(NOW + 3_600)]] },
    ]);
    expect(line.result.current).toMatchObject({ general: { text: "In the studio", expires: NOW + 3_600 } });
  });

  it("is dated after the newest copy, also when the clock of another computer was ahead", async () => {
    h.relays[SECOND].holds = [me.says("From the phone", NOW + 300)];
    await write("Here");
    expect(h.published[0].created_at).toBe(NOW + 301);
  });

  it("is dated after one written in the same second, which no relay has yet", async () => {
    await write("One");
    await write("Two");
    expect(h.published.map((e) => e.created_at)).toEqual([NOW, NOW + 1]);
  });

  it("keeps what another app has added when only the end changes, and nothing of it with a new text", async () => {
    h.relays[APP].holds = [
      me.says("Live now", NOW - 60, [["d", "general"], ["r", "https://example.com/live"], ["expiration", String(NOW + 60)]]),
    ];
    await write("Live now", NOW + 600);
    expect(h.published[0].tags).toEqual([["d", "general"], ["r", "https://example.com/live"], ["expiration", String(NOW + 600)]]);
    await write("Off air");
    expect(h.published[1].tags).toEqual([["d", "general"]]);
  });

  it("is cleared with an empty one, which stays the newest", async () => {
    h.relays[APP].holds = [me.says("Busy", NOW - 60, [["d", "general"], ["expiration", String(NOW + 600)]])];
    const line = mine();
    await wait();
    expect(text(line)).toBe("Busy");
    await write("", NOW + 600);
    expect(h.published).toEqual([{ pubkey: me.pubkey, kind: 30315, created_at: NOW, content: "", tags: [["d", "general"]] }]);
    expect(line.result.current).toEqual({});
    await wait(20 * 60_000);
    expect(line.result.current).toEqual({});
  });

  it("is written on one relay's answer", async () => {
    for (const url of Object.keys(h.relays)) h.relays[url].silent = url !== MINE;
    const done = write("Here");
    await wait(4_000);
    await done;
    expect(h.published).toHaveLength(1);
  });

  it("is not written when no relay answers, and says so", async () => {
    for (const url of Object.keys(h.relays)) h.relays[url].connected = false;
    await expect(writeStatus("Here")).rejects.toThrow("None of your relays answered");
    expect(h.published).toHaveLength(0);
  });

  it("is not written for an account that was left meanwhile", async () => {
    h.relays[MINE].silent = true;
    const done = write("Here");
    await wait(1_000);
    act(() => void signIn());
    await wait(4_000);
    await done;
    expect(h.published).toHaveLength(0);
  });

  it("shows only the account's own events as its own", () => {
    const line = onScreen(ana.pubkey);
    act(() => noteStatus(ana.says("Not mine")));
    expect(line.result.current).toEqual({});
  });
});
