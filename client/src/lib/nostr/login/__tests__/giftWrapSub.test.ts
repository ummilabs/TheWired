/**
 * Up to where each relay has been read for gift wraps (login step 7g).
 *
 * The relay layer, the pipeline, the decrypt queue and the saved state run for
 * real. The sockets are played, and so is the signer that opens the wraps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";

declare function setImmediate(callback: () => void): unknown;

const ME = "a".repeat(64);
const OTHER_ACCOUNT = "c".repeat(64);

const h = vi.hoisted(() => ({
  /** Wraps the signer cannot open right now. */
  locked: new Set<string>(),
  /** The signer answers once this is done. */
  signer: Promise.resolve(),
}));
vi.mock("@/lib/nostr/giftWrap", () => ({
  unwrapGiftWrap: async (event: NostrEvent) => {
    await h.signer;
    if (h.locked.has(event.id)) throw new Error("Bunker timed out");
    const { id, created_at: createdAt } = event;
    return { sender: "b".repeat(64), content: "", kind: 99, tags: [], wrapId: id, rumorId: id, createdAt };
  },
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSigner: () => ({ signEvent: async (u: object) => ({ ...u, id: "e".repeat(64), sig: "f".repeat(128) }) }),
}));
vi.mock("@/features/dm/dmSync", () => ({ startGiftWrapReconciliation: () => () => {} }));

import { store, resetAll } from "@/store";
import { login, setDMRelayList } from "@/store/slices/identitySlice";
import { clearAllUserState, getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { resetEventPipelineCaches } from "@/lib/nostr/eventPipeline";
import { relayManager } from "@/lib/nostr/relayManager";
import { subscribeGiftWraps } from "../giftWrapSub";

class Relay {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  readyState = Relay.CONNECTING;
  sent: unknown[][] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as unknown[]);
  }
  close() {
    this.readyState = Relay.CLOSED;
  }
  open() {
    this.readyState = Relay.OPEN;
    this.onopen?.();
  }
  drop() {
    this.readyState = Relay.CLOSED;
    this.onclose?.();
  }
  say(...frame: unknown[]) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  /** What it is asked for: the id and the filter of each REQ. */
  get asked() {
    const reqs = this.sent.filter((f) => f[0] === "REQ") as Array<["REQ", string, { since?: number; limit?: number }]>;
    return reqs.map(([, id, filter]) => ({ id, filter }));
  }
  /** Send these, and say that this is all. */
  answer(...wraps: NostrEvent[]) {
    const { id } = this.asked[this.asked.length - 1];
    for (const w of wraps) this.say("EVENT", id, w);
    this.say("EOSE", id);
  }
}
let sockets: Relay[] = [];
const at = (url: string) => sockets.filter((s) => s.url === url).pop()!;

const APP = "ws://localhost:7777";
const DAMUS = "wss://relay.damus.io";
const PRIMAL = "wss://relay.primal.net";
const NOS = "wss://nos.lol";
const INBOX = "wss://inbox.example";
const RELAYS = [APP, DAMUS, PRIMAL, NOS];

const DAY = 86_400;
const NOW = 1_800_000_000;
const EARLIER = NOW - 10 * DAY;

let ids = 0;
const wrap = (created_at = NOW - DAY): NostrEvent => ({
  id: (++ids).toString(16).padStart(64, "0"),
  pubkey: "e".repeat(64),
  created_at,
  kind: 1059,
  tags: [["p", ME]],
  content: "sealed",
  sig: "0".repeat(128),
});

/** The saved state answers on real time. */
async function wait(ms = 1000) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i++) await new Promise<void>((done) => setImmediate(done));
}
const readUpTo = () => getUserState("gift_wraps_read_up_to");
/** The relay can be reached again: the next attempt gets through. */
async function comesBack(url: string) {
  const before = at(url);
  while (at(url) === before) await wait(500);
  at(url).open();
}

/** Sign in, with what this device has saved. */
async function start(inbox: string[] = []) {
  relayManager.disconnectAll();
  sockets = [];
  store.dispatch(resetAll());
  resetEventPipelineCaches();
  setActivePubkey(ME);
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  if (inbox.length > 0) store.dispatch(setDMRelayList({ relays: inbox, createdAt: 1 }));
  await subscribeGiftWraps(ME);
  await wait();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: NOW * 1000 });
  vi.stubGlobal("WebSocket", Relay);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no nip11")));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.locked.clear();
  h.signer = Promise.resolve();
  await clearAllUserState();
  setActivePubkey(ME);
});
afterEach(() => {
  relayManager.disconnectAll();
  setActivePubkey(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("where reading for gift wraps goes on", () => {
  it("is known for each relay by itself: three days before it was read, or a first batch", async () => {
    await saveUserState("last_gift_wrap_ts", EARLIER - 9 * DAY);
    await saveUserState("gift_wraps_read_up_to", { [APP]: EARLIER, [DAMUS]: EARLIER - DAY, [NOS]: EARLIER + DAY });
    await start([INBOX, `${NOS}/`]);
    for (const url of [...RELAYS, INBOX]) at(url).open();
    const asked = (url: string) => at(url).asked.map(({ filter: { since, limit } }) => ({ since, limit }));
    expect(asked(APP)).toEqual([{ since: EARLIER - 3 * DAY }]);
    expect(asked(DAMUS)).toEqual([{ since: EARLIER - 4 * DAY }]);
    expect(asked(NOS)).toEqual([{ since: EARLIER - 2 * DAY }]);
    expect(asked(PRIMAL)).toEqual([{ limit: 200 }]);
    expect(asked(INBOX)).toEqual([{ limit: 200 }]);
  });

  it("is the same for all of them where an earlier version saved one time", async () => {
    await saveUserState("last_gift_wrap_ts", EARLIER);
    await start([INBOX]);
    for (const url of [...RELAYS, INBOX]) {
      at(url).open();
      expect(at(url).asked.map((r) => r.filter.since)).toEqual([EARLIER - 3 * DAY]);
    }
  });

  it("stays for a relay that does not answer, while the others move on", async () => {
    await saveUserState("last_gift_wrap_ts", EARLIER);
    await start();
    for (const url of RELAYS) at(url).open();
    for (const url of [APP, PRIMAL, NOS]) at(url).answer(wrap());
    await wait(10 * 60_000);
    expect(await readUpTo()).toEqual({ [APP]: NOW, [DAMUS]: EARLIER, [PRIMAL]: NOW, [NOS]: NOW });
    expect(await getUserState("last_gift_wrap_ts")).toBe(EARLIER);

    vi.setSystemTime((NOW + DAY) * 1000);
    await start();
    for (const url of RELAYS) at(url).open();
    expect(at(DAMUS).asked[0].filter.since).toBe(EARLIER - 3 * DAY);
    expect(at(NOS).asked[0].filter.since).toBe(NOW - 3 * DAY);
  });

  it("stays after a start without a network, and moves when a relay is back", async () => {
    await saveUserState("last_gift_wrap_ts", EARLIER);
    await start([INBOX]);
    for (let i = 0; i < 20; i++) {
      for (const s of sockets) if (s.readyState === Relay.CONNECTING) s.drop();
      await wait(60_000);
    }
    expect(await readUpTo()).toBeUndefined();

    await comesBack(DAMUS);
    expect(at(DAMUS).asked[0].filter.since).toBe(EARLIER - 3 * DAY);
    at(DAMUS).answer(wrap());
    await wait();
    expect(await readUpTo()).toMatchObject({ [DAMUS]: NOW, [APP]: EARLIER, [INBOX]: EARLIER });
  });

  it("stays for a relay that is given up for the session", async () => {
    await start([INBOX]);
    at(DAMUS).open(); // the network is there
    for (let i = 0; i < 5 && !relayManager.isSessionDropped(INBOX); i++) {
      at(INBOX).drop();
      await wait(60_000);
    }
    expect(relayManager.isSessionDropped(INBOX)).toBe(true);
    expect(await readUpTo()).toBeUndefined();
  });

  it("stays while a relay keeps the inbox back until we have signed in", async () => {
    await start([INBOX]);
    const relay = at(INBOX);
    relay.open();
    relay.say("AUTH", "challenge");
    relay.say("CLOSED", relay.asked[0].id, "auth-required: sign in first");
    await wait();
    expect(await readUpTo()).toBeUndefined();

    relayManager.connect(INBOX); // our own list has come, and names it
    await vi.dynamicImportSettled();
    await wait();
    relay.say("OK", "e".repeat(64), true, "");
    expect(relay.asked).toHaveLength(2);
    relay.answer(wrap());
    await wait();
    expect(await readUpTo()).toEqual({ [INBOX]: NOW });
  });

  it("moves only once everything that came has been opened", async () => {
    await start();
    at(APP).open();
    let open = () => {};
    h.signer = new Promise<void>((done) => (open = done));
    at(APP).answer(wrap(), wrap(), wrap());
    await wait(60 * 60_000);
    expect(await readUpTo()).toBeUndefined();
    open();
    await wait();
    expect(await readUpTo()).toEqual({ [APP]: NOW });
  });

  it("stays when a wrap could not be opened, until the relay has sent it again", async () => {
    await start();
    at(APP).open();
    const wraps = [wrap(), wrap()];
    h.locked.add(wraps[1].id);
    at(APP).answer(...wraps);
    await wait(10 * 60_000);
    expect(await readUpTo()).toBeUndefined();

    h.locked.clear();
    at(APP).drop();
    await comesBack(APP);
    at(APP).answer(...wraps);
    await wait();
    expect(await readUpTo()).toEqual({ [APP]: NOW });
  });

  it("stays when more came at once than can wait for the signer", async () => {
    await start();
    at(APP).open();
    let open = () => {};
    h.signer = new Promise<void>((done) => (open = done));
    at(APP).answer(...Array.from({ length: 320 }, () => wrap()));
    await wait();
    open();
    await wait(10 * 60_000);
    expect(await readUpTo()).toBeUndefined();
  });

  it("does not wait for something that is no wrap we would take", async () => {
    await start();
    at(APP).open();
    at(APP).answer(wrap(), wrap(NOW + 30 * DAY), { ...wrap(), sig: "" });
    await wait();
    expect(await readUpTo()).toEqual({ [APP]: NOW });
  });

  it("is not saved for another account", async () => {
    await start();
    at(APP).open();
    let open = () => {};
    h.signer = new Promise<void>((done) => (open = done));
    at(APP).answer(wrap());
    await wait();
    setActivePubkey(OTHER_ACCOUNT);
    open();
    await wait();
    expect(await readUpTo()).toBeUndefined();
    setActivePubkey(ME);
    expect(await readUpTo()).toBeUndefined();
  });
});
