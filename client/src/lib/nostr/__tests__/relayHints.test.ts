import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../eventPipeline", () => ({ processIncomingEvent: vi.fn() }));

import { relayManager } from "../relayManager";
import { subscriptionManager } from "../subscriptionManager";
import type { SubClass } from "../subClass";

/** Relays that only a post names. What loads by itself (embeds, the votes of a
 *  poll) opens a limited number of connections to them, for the whole app. */

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  sent: unknown[][] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
  }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = MockWebSocket.CLOSED; }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  drop() { this.readyState = MockWebSocket.CLOSED; this.onclose?.(); }
}
let sockets: MockWebSocket[] = [];
const last = (url: string) => sockets.filter((s) => s.url === url).pop();
const named = () => [...relayManager.getAllConnections().keys()].filter((url) => url.startsWith("wss://hint-"));
const hint = (n: number) => `wss://hint-${n}.example`;
const noop = () => {};
const LIMIT = 12;
const DAMUS = "wss://relay.damus.io";
/** A burst of dials is spaced out. */
const dialed = () => vi.advanceTimersByTime(1_000);

/** What one embed does: ask three relays that its post names. */
const embed = (i: number, priority: SubClass | undefined = "lookup") =>
  relayManager.subscribe({ filters: [{ ids: ["e".repeat(64)] }], relayUrls: [0, 1, 2].map((n) => hint(3 * i + n)), onEvent: noop, priority });

beforeEach(() => {
  sockets = [];
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no nip11")));
  vi.spyOn(console, "warn").mockImplementation(noop);
  relayManager.disconnectAll();
  relayManager.connect(DAMUS); // proves that the network is up
  last(DAMUS)!.open();
});
afterEach(() => {
  relayManager.disconnectAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("relays that only a post names", () => {
  it("are at most twelve at a time, however many posts are on screen", () => {
    for (let i = 0; i < 100; i++) embed(i, i % 2 ? "lookup" : undefined); // embeds, and polls in them
    expect(named()).toHaveLength(LIMIT);
    vi.advanceTimersByTime(60_000);
    expect(new Set(sockets.map((s) => s.url)).size).toBe(LIMIT + 1);
  });

  it("make room for the next ones once nothing uses them", () => {
    const first = [0, 1, 2, 3].map((i) => embed(i));
    relayManager.closeSubscription(first[1]); // found, or scrolled away
    embed(4);
    expect(named()).toEqual([0, 1, 2, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(hint));
    embed(5);
    dialed();
    expect(named()).toHaveLength(LIMIT);
    expect(last(hint(15))).toBeUndefined();
  });

  it("are not waited for when there is no room", async () => {
    const found = vi.fn();
    for (let i = 0; i < 4; i++) embed(i);
    subscriptionManager.subscribe({ filters: [{ ids: ["e".repeat(64)] }], relayUrls: [hint(12), hint(13)], priority: "lookup", onEOSE: found });
    await vi.advanceTimersByTimeAsync(0);
    expect(found).toHaveBeenCalledWith(expect.objectContaining({ reason: "all-eose", sentTo: 0 }));
  });

  it("answer all the same once they are connected for another reason", () => {
    for (let i = 0; i < 4; i++) embed(i);
    const waiting = embed(4);
    dialed();
    expect(last(hint(12))).toBeUndefined();
    relayManager.connect(hint(12)); // the person adds it to their relays
    dialed();
    last(hint(12))!.open();
    expect(last(hint(12))!.sent.map((f) => f[1])).toEqual([waiting]);
  });

  it("do not keep what the person opens from loading", () => {
    for (let i = 0; i < 10; i++) embed(i);
    embed(20, "view"); // a profile, an article, a shared note
    expect(named()).toEqual(expect.arrayContaining([60, 61, 62].map(hint)));
    relayManager.pinRelay(hint(63)); // a space's host
    embed(21, "alert");
    expect(named()).toContain(hint(63));
    expect(named()).not.toContain(hint(64));
  });

  it("stay within the limit when the network comes back", () => {
    for (let i = 0; i < 20; i++) {
      embed(i);
      // Every one of them is dead, so it makes room for the next.
      for (let t = 0; t < 30; t++) {
        for (const url of named()) if (last(url)!.readyState === MockWebSocket.CONNECTING) last(url)!.drop();
        vi.advanceTimersByTime(1_000);
      }
    }
    expect(named()).toHaveLength(0);
    expect(relayManager.isSessionDropped(hint(59))).toBe(true);
    window.dispatchEvent(new Event("online"));
    expect(named()).toHaveLength(LIMIT);
  });
});
