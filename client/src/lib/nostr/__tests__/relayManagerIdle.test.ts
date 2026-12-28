import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NostrEvent } from "../../../types/nostr";

const signEvent = vi.fn(async (u: Omit<NostrEvent, "id" | "sig">) => ({ ...u, id: "e".repeat(64), sig: "f".repeat(128) }));
vi.mock("../loginFlow", () => ({ getSigner: () => ({ signEvent }) }));
vi.mock("../../../store", () => ({ store: { getState: () => ({ identity: { pubkey: "a".repeat(64) } }) } }));

import { relayManager } from "../relayManager";
import { APP_RELAY, INDEXER_RELAYS, RECONNECT, SEARCH_RELAY } from "../constants";

/** Closing the sockets nobody needs any more, and what is remembered about a
 *  relay once its connection is gone (that it wants AUTH, that it refuses wraps). */

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
  }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = MockWebSocket.CLOSED; }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  receive(frame: unknown[]) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  frames(type: string) { return this.sent.map((s) => JSON.parse(s) as unknown[]).filter((m) => m[0] === type); }
}
let sockets: MockWebSocket[] = [];
const last = (url: string) => sockets.filter((s) => s.url === url).pop()!;
const has = (url: string) => relayManager.getAllConnections().has(url);
const noop = () => {};
const OUTBOX = "wss://outbox.example";
const PEER = "wss://peer-inbox.example";
const DAMUS = "wss://relay.damus.io";
const BOB = "b".repeat(64);
const CAROL = "c".repeat(64);

function wrap(id: string, to: string): NostrEvent {
  return { id, pubkey: "9".repeat(64), created_at: 1, kind: 1059, tags: [["p", to]], content: "", sig: "0" };
}
/** Let the AUTH handler's dynamic imports and the signer settle. */
async function settle() {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  sockets = [];
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no nip11")));
  vi.spyOn(console, "warn").mockImplementation(noop);
  relayManager.disconnectAll();
});
afterEach(() => {
  relayManager.disconnectAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("idle fan-out sockets", () => {
  it("closes an outbox relay two minutes after the last subscription that named it", () => {
    const sub = relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [OUTBOX], onEvent: noop });
    last(OUTBOX).open();
    vi.advanceTimersByTime(30 * 60_000);
    expect(has(OUTBOX)).toBe(true); // the profile is still on screen

    relayManager.closeSubscription(sub);
    vi.advanceTimersByTime(RECONNECT.IDLE_CLOSE_AFTER - RECONNECT.IDLE_SWEEP_EVERY);
    expect(has(OUTBOX)).toBe(true); // going back to it costs no new dial
    vi.advanceTimersByTime(2 * RECONNECT.IDLE_SWEEP_EVERY);
    expect(has(OUTBOX)).toBe(false);
    expect(last(OUTBOX).readyState).toBe(MockWebSocket.CLOSED);

    // Not blacklisted: it is dialed again when something names it.
    relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [OUTBOX], onEvent: noop });
    expect(has(OUTBOX)).toBe(true);
  });

  it("a subscription that goes to every read relay does not keep one open, and is not left waiting for it", () => {
    relayManager.connect(APP_RELAY);
    last(APP_RELAY).open();
    const sub = relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [OUTBOX], onEvent: noop });
    last(OUTBOX).open();
    const onEOSE = vi.fn();
    const everywhere = relayManager.subscribe({ filters: [{ kinds: [1] }], onEvent: noop, onEOSE });
    expect(last(OUTBOX).frames("REQ").map((f) => f[1])).toContain(everywhere);

    relayManager.closeSubscription(sub);
    vi.advanceTimersByTime(RECONNECT.IDLE_CLOSE_AFTER + RECONNECT.IDLE_SWEEP_EVERY);
    expect(has(OUTBOX)).toBe(false);
    expect(onEOSE).toHaveBeenCalledWith(everywhere, OUTBOX);
    expect(relayManager.getSubscriptionDelivery(everywhere).relays).toBe(1); // still on the app relay
  });

  it("never closes the app relay, a bootstrap or indexer relay, or one the user chose", () => {
    const chosen = "wss://space-host.example";
    const mine = "wss://mine.example";
    for (const url of [APP_RELAY, DAMUS, INDEXER_RELAYS[0]]) relayManager.connect(url, "read", { transient: true });
    relayManager.connect(chosen);
    relayManager.reconcileUserRelays([{ url: mine, mode: "read+write" }]);
    relayManager.connect(OUTBOX, "read", { transient: true }); // keeps the sweep running
    vi.advanceTimersByTime(1_000);
    for (const url of [APP_RELAY, DAMUS, INDEXER_RELAYS[0], chosen, mine, OUTBOX]) last(url).open();
    const app = last(APP_RELAY);
    vi.advanceTimersByTime(60 * 60_000);
    expect(has(OUTBOX)).toBe(false);
    for (const url of [APP_RELAY, DAMUS, INDEXER_RELAYS[0], chosen, mine]) expect(has(url)).toBe(true);
    expect(last(APP_RELAY)).toBe(app);
    expect(app.readyState).toBe(MockWebSocket.OPEN);
  });

  it("closes a socket opened for a peer's inbox half a minute after the last wrap", () => {
    relayManager.connectPeer(PEER);
    last(PEER).open();
    relayManager.publish(wrap("w1", BOB), [PEER]);
    vi.advanceTimersByTime(RECONNECT.PEER_IDLE_CLOSE_AFTER - 1_000);
    expect(has(PEER)).toBe(true);
    vi.advanceTimersByTime(RECONNECT.IDLE_SWEEP_EVERY + 1_000);
    expect(has(PEER)).toBe(false);
  });

  it("does not throw away a wrap that is still waiting for the socket", () => {
    relayManager.connectPeer(PEER); // no network: never opens, and nothing proves the relay is dead
    relayManager.publish(wrap("w1", BOB), [PEER]);
    vi.advanceTimersByTime(5 * 60_000);
    expect(has(PEER)).toBe(true);
    for (let i = 0; i < 120 && last(PEER).readyState !== MockWebSocket.CONNECTING; i++) vi.advanceTimersByTime(1_000);
    last(PEER).open();
    expect(last(PEER).frames("EVENT")).toHaveLength(1);
  });

  it("runs no timer when there is nothing to close", () => {
    relayManager.connect(APP_RELAY);
    last(APP_RELAY).open();
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
    relayManager.connect(OUTBOX, "read", { transient: true });
    vi.advanceTimersByTime(1_000);
    last(OUTBOX).open();
    vi.advanceTimersByTime(10 * 60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("profile lookups, which name every connected relay, do not keep one open", () => {
    relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [APP_RELAY], onEvent: noop });
    const sub = relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [OUTBOX], onEvent: noop });
    last(OUTBOX).open();
    relayManager.closeSubscription(sub);
    for (let t = 0; t < 180_000; t += 10_000) {
      const lookup = relayManager.subscribe({ filters: [{ kinds: [0] }], relayUrls: [...relayManager.getAllConnections().keys()], onEvent: noop, priority: "lookup" });
      vi.advanceTimersByTime(1_000);
      relayManager.closeSubscription(lookup);
      vi.advanceTimersByTime(9_000);
    }
    expect(has(OUTBOX)).toBe(false);
  });

  it("does not hang up in the middle of a lookup or a page", () => {
    const sub = relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [OUTBOX], onEvent: noop });
    last(OUTBOX).open();
    relayManager.closeSubscription(sub);
    vi.advanceTimersByTime(RECONNECT.IDLE_CLOSE_AFTER - 1_000);
    const lookup = relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [OUTBOX], onEvent: noop, priority: "lookup" });
    vi.advanceTimersByTime(5_000 + RECONNECT.IDLE_SWEEP_EVERY);
    expect(has(OUTBOX)).toBe(true);
    // "Load more" goes to every read relay: an end-of-events made up by the
    // sweep would read as "nothing older".
    const onEOSE = vi.fn();
    relayManager.subscribe({ filters: [{ kinds: [1] }], onEvent: noop, onEOSE, priority: "page" });
    relayManager.closeSubscription(lookup);
    vi.advanceTimersByTime(30_000);
    expect(onEOSE).not.toHaveBeenCalled();
  });

  it("release() hangs up on a relay that never opened, so a late challenge cannot be answered", async () => {
    const slow = "wss://slow-host.example";
    relayManager.suppressAuth(slow);
    relayManager.connect(slow, "read", { transient: true });
    const sub = relayManager.subscribe({ filters: [{ kinds: [39000] }], relayUrls: [slow], onEvent: noop });
    relayManager.closeSubscription(sub); // the preview gave up waiting
    relayManager.release(slow);
    relayManager.allowAuth(slow);
    expect(has(slow)).toBe(false);
    const ws = last(slow);
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
    ws.open();
    ws.receive(["AUTH", "c1"]);
    await settle();
    expect(ws.sent).toEqual([]);
  });

  it("release() hangs up at once, but not on a relay something else needs", () => {
    relayManager.connect(OUTBOX, "read", { transient: true });
    relayManager.release(OUTBOX);
    expect(has(OUTBOX)).toBe(false);

    const sub = relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [OUTBOX], onEvent: noop });
    relayManager.release(OUTBOX);
    expect(has(OUTBOX)).toBe(true);
    relayManager.closeSubscription(sub);
    relayManager.connect(OUTBOX); // the user joined the space there
    relayManager.release(OUTBOX);
    expect(has(OUTBOX)).toBe(true);
  });
});

describe("a relay that asked for AUTH before", () => {
  it("is not closed for being idle: the next connection would cost another signature", async () => {
    const sub = relayManager.subscribe({ filters: [{ kinds: [0] }], relayUrls: [SEARCH_RELAY], onEvent: noop });
    last(SEARCH_RELAY).open();
    last(SEARCH_RELAY).receive(["AUTH", "c1"]);
    await settle();
    relayManager.closeSubscription(sub);
    vi.advanceTimersByTime(60 * 60_000);
    expect(has(SEARCH_RELAY)).toBe(true);
    expect(last(SEARCH_RELAY).frames("AUTH")).toHaveLength(1);
  });

  it("is closed all the same when it is only a peer's inbox, which we never AUTH to", async () => {
    relayManager.connect(SEARCH_RELAY, "read", { transient: true });
    last(SEARCH_RELAY).open();
    last(SEARCH_RELAY).receive(["AUTH", "c1"]);
    await settle();
    relayManager.disconnect(SEARCH_RELAY);
    relayManager.connectPeer(SEARCH_RELAY);
    last(SEARCH_RELAY).open();
    vi.advanceTimersByTime(RECONNECT.PEER_IDLE_CLOSE_AFTER + 2 * RECONNECT.IDLE_SWEEP_EVERY);
    expect(has(SEARCH_RELAY)).toBe(false);
  });

  it("gets the first REQs of its next connection after the AUTH, not before it", async () => {
    const sub = relayManager.subscribe({ filters: [{ kinds: [0] }], relayUrls: [SEARCH_RELAY], onEvent: noop });
    last(SEARCH_RELAY).open();
    last(SEARCH_RELAY).receive(["AUTH", "c1"]);
    await settle();
    relayManager.closeSubscription(sub);
    relayManager.disconnect(SEARCH_RELAY);

    const again = relayManager.subscribe({ filters: [{ kinds: [0] }], relayUrls: [SEARCH_RELAY], onEvent: noop });
    const ws = last(SEARCH_RELAY);
    ws.open();
    expect(ws.frames("REQ")).toEqual([]);
    ws.receive(["AUTH", "c2"]);
    await settle();
    expect(ws.frames("AUTH")).toHaveLength(1);
    ws.receive(["OK", "e".repeat(64), true, ""]);
    expect(ws.frames("REQ").map((f) => f[1])).toEqual([again]);
  });

  it("asks again for a space whose REQ went out before the AUTH, and only for that", async () => {
    relayManager.connect(APP_RELAY);
    const ws = last(APP_RELAY);
    ws.open();
    const chat = relayManager.subscribe({ filters: [{ kinds: [9], "#h": ["g1"] }], relayUrls: [APP_RELAY], onEvent: noop });
    const other = relayManager.subscribe({ filters: [{ kinds: [0] }], relayUrls: [APP_RELAY], onEvent: noop });
    ws.receive(["EOSE", chat]); // empty: the relay hides what we may not read
    ws.receive(["AUTH", "c1"]);
    await settle();
    ws.receive(["OK", "e".repeat(64), true, ""]);
    expect(ws.frames("REQ").map((f) => f[1])).toEqual([chat, other, chat]);
    expect(ws.frames("CLOSE")).toEqual([]);
  });

  it("a peer's inbox relay is not remembered as one we AUTH to", async () => {
    relayManager.connectPeer(PEER);
    last(PEER).open();
    last(PEER).receive(["AUTH", "c1"]);
    await settle();
    expect(last(PEER).frames("AUTH")).toEqual([]);
    relayManager.release(PEER);
    relayManager.subscribe({ filters: [{ kinds: [1] }], relayUrls: [PEER], onEvent: noop });
    last(PEER).open();
    expect(last(PEER).frames("REQ")).toHaveLength(1);
  });
});

describe("a relay that refuses gift wraps", () => {
  function refuse(url: string, id: string, to: string, message: string, peer = true) {
    if (peer) relayManager.connectPeer(url);
    else relayManager.connect(url);
    if (last(url).readyState === MockWebSocket.CONNECTING) last(url).open();
    relayManager.publish(wrap(id, to), [url]);
    last(url).receive(["OK", id, false, message]);
  }

  it("auth-required on a peer's inbox: left out for that peer, for the session", () => {
    refuse(PEER, "w1", BOB, "auth-required: log in first");
    expect(relayManager.refusesWraps(PEER, BOB)).toBe(true);
    expect(relayManager.refusesWraps(`${PEER}/`, BOB)).toBe(true);
    vi.advanceTimersByTime(60 * 60_000); // the socket is long closed by then
    expect(relayManager.refusesWraps(PEER, BOB)).toBe(true);
    relayManager.disconnectAll();
    expect(relayManager.refusesWraps(PEER, BOB)).toBe(false);
  });

  it("auth-required on a relay of our own only means the AUTH is still under way", () => {
    refuse("wss://mine.example", "w1", BOB, "auth-required: …", false);
    expect(relayManager.refusesWraps("wss://mine.example", BOB)).toBe(false);
  });

  it("blocked or restricted is about that recipient", () => {
    refuse(PEER, "w1", BOB, "blocked: recipient is not a member here");
    expect(relayManager.refusesWraps(PEER, BOB)).toBe(true);
    expect(relayManager.refusesWraps(PEER, CAROL)).toBe(false);
  });

  it("rate-limited passes after a minute", () => {
    refuse(PEER, "w1", BOB, "rate-limited: slow down");
    expect(relayManager.refusesWraps(PEER, CAROL)).toBe(true);
    vi.advanceTimersByTime(60_001);
    expect(relayManager.refusesWraps(PEER, CAROL)).toBe(false);
  });

  it("a duplicate, an error or a refusal of something else says nothing about wraps", () => {
    refuse(PEER, "w1", BOB, "duplicate: have it");
    refuse(PEER, "w2", BOB, "error: could not store");
    relayManager.publish({ ...wrap("n1", BOB), kind: 1 }, [PEER]);
    last(PEER).receive(["OK", "n1", false, "blocked: no notes"]);
    expect(relayManager.refusesWraps(PEER, BOB)).toBe(false);
  });
});
