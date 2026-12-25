import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RelayConnection } from "../relayConnection";
import { StormDetector } from "../reconnect";
import type { SubClass } from "../subClass";

/**
 * Who gets a slot on a relay whose subscription cap is full. Driven against a
 * relay that behaves like ours: it refuses a REQ past its cap with
 * `CLOSED … error: too many subscriptions`, acknowledges every CLOSE with
 * `CLOSED <id> ""`, and answers a REQ with EOSE when told to.
 */

class CapRelay {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = CapRelay.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  /** Live subscriptions, and the ones not yet sent EOSE. */
  live = new Set<string>();
  unanswered = new Set<string>();
  refused: string[] = [];
  peak = 0;
  log: string[] = [];
  private outbox: unknown[] = [];

  constructor(public url: string) {
    relay = this;
  }
  send(data: string) {
    const [type, id] = JSON.parse(data) as [string, string];
    this.log.push(`${type} ${id}`);
    if (type === "REQ") {
      if (!this.live.has(id) && this.live.size >= cap) {
        this.refused.push(id);
        this.outbox.push(["CLOSED", id, "error: too many subscriptions"]);
        return;
      }
      this.live.add(id);
      this.unanswered.add(id);
      this.peak = Math.max(this.peak, this.live.size);
    } else if (type === "CLOSE") {
      this.live.delete(id);
      this.unanswered.delete(id);
      this.outbox.push(["CLOSED", id, ""]);
    }
  }
  close() {
    this.readyState = CapRelay.CLOSED;
  }
  open() {
    this.readyState = CapRelay.OPEN;
    this.onopen?.();
  }
  drop() {
    this.readyState = CapRelay.CLOSED;
    this.onclose?.();
  }
  /** Deliver everything the relay has said so far. */
  flush() {
    while (this.outbox.length > 0) this.onmessage?.({ data: JSON.stringify(this.outbox.shift()) });
  }
  eose(id: string) {
    if (!this.unanswered.delete(id)) return;
    this.outbox.push(["EOSE", id]);
    this.flush();
  }
}

const CLASSES: SubClass[] = ["page", "view", "alert", "background", "lookup"];

let relay: CapRelay;
let cap = 10;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", CapRelay);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** `advertised` is what NIP-11 says; the relay enforces `real`. */
function connected(real: number, advertised = real): RelayConnection {
  cap = real;
  const conn = new RelayConnection("wss://test.relay", "read+write", new StormDetector());
  conn.setMaxSubscriptions(advertised);
  conn.connect();
  relay.open();
  return conn;
}
function open(conn: RelayConnection, name: string, priority: SubClass, count = 1): string[] {
  const ids = Array.from({ length: count }, (_, i) => (count === 1 ? name : `${name}-${i + 1}`));
  for (const id of ids) conn.subscribe(id, [{ kinds: [1] }], { priority });
  relay.flush();
  return ids;
}
const liveOf = (prefix: string) => [...relay.live].filter((id) => id.startsWith(prefix));

describe("a chat or feed on screen, on a relay full of lookups", () => {
  it("gets a slot at once, taking it from a lookup that was already answered", () => {
    const conn = connected(10);
    open(conn, "look", "lookup", 25);
    relay.eose("look-4");
    // look-4's slot went to the next lookup in line; answer another one.
    expect(relay.live.has("look-4")).toBe(false);
    open(conn, "chat", "view");
    expect(relay.live.has("chat")).toBe(true);
    expect(relay.refused).toEqual([]);
    expect(relay.peak).toBe(10);
  });

  it("gets a slot at once even when no lookup has been answered yet", () => {
    const conn = connected(10);
    open(conn, "look", "lookup", 25);
    open(conn, "chat", "view");
    open(conn, "dm", "alert");
    expect(relay.live.has("chat")).toBe(true);
    expect(relay.live.has("dm")).toBe(true);
    // The lookups that lost their slot are asked again before new ones.
    relay.eose("look-1");
    expect(relay.log[relay.log.length - 1]).toMatch(/^REQ look-(9|10)$/);
  });

  it("keeps its slot whatever is opened after it", () => {
    const conn = connected(10);
    open(conn, "chat", "view");
    open(conn, "dm", "alert");
    open(conn, "bg", "background", 8);
    open(conn, "look", "lookup", 40);
    open(conn, "page", "page", 3);
    for (let i = 0; i < 40; i++) {
      for (const id of [...relay.unanswered]) relay.eose(id);
      expect(relay.live.has("chat")).toBe(true);
    }
    expect(relay.log).not.toContain("CLOSE chat");
    expect(relay.log).not.toContain("CLOSE dm");
  });

  it("waits only behind other views, in the order they were opened", () => {
    const conn = connected(3);
    open(conn, "view", "view", 3);
    open(conn, "dm", "alert");
    open(conn, "look", "lookup");
    open(conn, "late", "view");
    expect(liveOf("view")).toHaveLength(3);
    conn.closeSubscription("view-1");
    expect(relay.live.has("late")).toBe(true); // ahead of the DM and the lookup, opened earlier
    conn.closeSubscription("view-2");
    expect(relay.live.has("dm")).toBe(true);
    conn.closeSubscription("view-3");
    expect(relay.live.has("look")).toBe(true);
  });
});

describe("a page the reader asked for", () => {
  it("gives a borrowed slot back once this relay has answered, however long the others take", () => {
    const conn = connected(4);
    open(conn, "chat", "view");
    const alerts = open(conn, "dm", "alert", 3);
    for (const id of [...relay.unanswered]) relay.eose(id);
    open(conn, "page", "page");
    expect(liveOf("dm")).toHaveLength(2);

    relay.eose("page");
    relay.flush();
    for (const id of alerts) expect(relay.live.has(id)).toBe(true);
    // Still open for the relays that have not answered, and not asked twice here.
    expect(conn.hasSubscription("page")).toBe(true);
    expect(relay.log.filter((l) => l === "REQ page")).toHaveLength(1);
    expect(relay.refused).toEqual([]);
  });

  it("does not give up its slot before the answer", () => {
    const conn = connected(3);
    open(conn, "bg", "background", 3);
    for (const id of [...relay.unanswered]) relay.eose(id);
    open(conn, "page", "page");
    open(conn, "dm", "alert");
    open(conn, "chat", "view");
    expect(relay.live.has("page")).toBe(true);
    relay.eose("page");
    expect(relay.live.has("page")).toBe(false);
    expect(relay.live.has("chat") && relay.live.has("dm")).toBe(true);
  });
});

describe("lookups are never starved", () => {
  it("all of them are answered on a relay full of standing subs, which all come back", () => {
    const conn = connected(10);
    const standing = [...open(conn, "chat", "view"), ...open(conn, "dm", "alert"), ...open(conn, "bg", "background", 8)];
    const answered = new Set<string>();
    const lookups = open(conn, "look", "lookup", 30);
    for (let i = 0; i < 60; i++) {
      for (const id of [...relay.unanswered]) {
        relay.eose(id);
        answered.add(id);
      }
    }
    for (const id of lookups) expect(answered.has(id)).toBe(true);
    for (const id of standing) expect(relay.live.has(id)).toBe(true);
    // They took turns in two slots: a background sub was not closed and
    // re-opened (replaying its history) once per lookup.
    expect(relay.log.filter((l) => l.startsWith("CLOSE bg")).length).toBeLessThanOrEqual(2);
    expect(relay.peak).toBe(10);
    expect(relay.refused).toEqual([]);
  });

  it("lookups that close as soon as they are answered do not make a background sub replay each time", () => {
    const conn = connected(10);
    const standing = open(conn, "bg", "background", 10);
    for (const id of standing) relay.eose(id);
    const answered = new Set<string>();
    open(conn, "look", "lookup", 30);
    for (let i = 0; i < 60; i++) {
      for (const id of liveOf("look").filter((l) => relay.unanswered.has(l))) {
        relay.eose(id);
        answered.add(id);
        conn.closeSubscription(id);
        relay.flush();
      }
    }
    expect(answered.size).toBe(30);
    expect(relay.log.filter((l) => l.startsWith("CLOSE bg")).length).toBeLessThanOrEqual(2);
    for (const id of standing) expect(relay.live.has(id)).toBe(true);
    expect(relay.peak).toBe(10);
  });

  it("borrows one slot from an alert, now and then, when only alerts and views hold the relay", () => {
    const conn = connected(6);
    open(conn, "chat", "view", 2);
    open(conn, "alert", "alert", 4);
    open(conn, "look", "lookup", 3);
    expect(liveOf("look")).toEqual([]); // not before the alerts have their own answer
    relay.eose("alert-4");
    expect(liveOf("look")).toEqual(["look-1"]);
    expect(liveOf("alert")).toHaveLength(3);
    relay.eose("look-1");
    expect(liveOf("alert")).toHaveLength(4); // straight back
    expect(liveOf("look")).toEqual([]);
    vi.advanceTimersByTime(10_000);
    open(conn, "look-new", "lookup");
    expect(liveOf("look")).toEqual(["look-2"]);
  });

  it("a background sub is not starved by lookups either", () => {
    const conn = connected(10);
    open(conn, "look", "lookup", 50);
    open(conn, "bg", "background", 4);
    expect(liveOf("bg")).toHaveLength(4);
    expect(liveOf("look")).toHaveLength(6);
  });
});

describe("a cap lower than the advertised one", () => {
  it("is learned from the refusals: nothing is lost and the chat still gets in", () => {
    const conn = connected(8, 100);
    open(conn, "bg", "background", 12);
    open(conn, "look", "lookup", 20);
    const refusedSoFar = relay.refused.length;
    open(conn, "chat", "view");
    expect(relay.live.has("chat")).toBe(true);
    for (let i = 0; i < 60; i++) for (const id of [...relay.unanswered]) relay.eose(id);
    // From then on it is never asked for more than it takes.
    expect(relay.refused).toHaveLength(refusedSoFar);
    for (let i = 1; i <= 12; i++) expect(conn.hasSubscription(`bg-${i}`)).toBe(true);
    for (let i = 1; i <= 20; i++) expect(conn.hasSubscription(`look-${i}`)).toBe(true);
  });

  it("is not mistaken for lower because subs were closed while the refusal was on its way", () => {
    const conn = connected(20, 100);
    const first = Array.from({ length: 21 }, (_, i) => `a${i}`);
    for (const id of first) conn.subscribe(id, [{ kinds: [1] }]);
    for (const id of first.slice(0, 15)) conn.closeSubscription(id); // the refusal of a20 is not in yet
    relay.flush();
    open(conn, "b", "background", 20);
    vi.advanceTimersByTime(2_000);
    relay.flush();
    expect(relay.live.size).toBe(20);
    expect(relay.live.has("a20")).toBe(true);
  });

  it("a REQ refused while nothing else is live is asked again by itself", () => {
    const conn = connected(0, 100);
    open(conn, "only", "view");
    expect(relay.live.size).toBe(0);
    cap = 5; // the relay was full of someone else's
    vi.advanceTimersByTime(1_000);
    expect(relay.live.has("only")).toBe(true);
  });

  it("is forgotten with the socket", () => {
    const conn = connected(4, 100);
    open(conn, "bg", "background", 9);
    expect(relay.live.size).toBe(4);
    vi.advanceTimersByTime(6_000);
    cap = 100;
    relay.drop();
    vi.advanceTimersByTime(1_500);
    relay.open();
    vi.advanceTimersByTime(2_000);
    expect(relay.live.size).toBe(9);
    conn.disconnect();
  });
});

describe("after a reconnect", () => {
  it("sends the view first and keeps lookups moving", () => {
    const conn = connected(10);
    open(conn, "look", "lookup", 20);
    open(conn, "bg", "background", 20);
    open(conn, "dm", "alert");
    open(conn, "chat", "view");
    for (const id of liveOf("bg")) relay.eose(id);
    vi.advanceTimersByTime(6_000);
    relay.drop();
    vi.advanceTimersByTime(1_500);
    relay.open();
    vi.advanceTimersByTime(3_000);
    relay.flush();
    expect(relay.log.slice(0, 2)).toEqual(["REQ chat", "REQ dm"]);
    expect(liveOf("look")).toHaveLength(2);
    expect(relay.live.size).toBe(10);
    expect(relay.refused).toEqual([]);
    conn.disconnect();
  });

  it("a view opened while the REQs are still going out in batches does not wait", () => {
    const conn = connected(30);
    open(conn, "look", "lookup", 60);
    vi.advanceTimersByTime(6_000);
    relay.drop();
    vi.advanceTimersByTime(1_500);
    relay.open();
    expect(relay.live.size).toBeLessThan(30);
    open(conn, "chat", "view");
    expect(relay.live.has("chat")).toBe(true);
    vi.advanceTimersByTime(3_000);
    relay.flush();
    expect(relay.live.size).toBe(30);
    expect(relay.refused).toEqual([]);
    conn.disconnect();
  });
});

describe("any mix of requests", () => {
  // A small deterministic generator: the failures must be repeatable.
  function rng(seed: number) {
    let s = seed;
    return (n: number) => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return (s >> 8) % n;
    };
  }

  it("never exceeds the cap, never leaves a slot unused, and never leaves a view waiting behind something lower", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rand = rng(seed);
      const size = 1 + rand(12);
      const conn = connected(size);
      const open = new Map<string, SubClass>();
      let n = 0;
      for (let step = 0; step < 150; step++) {
        const what = rand(10);
        if (what < 5) {
          const id = `s${++n}`;
          const cls = CLASSES[rand(5)];
          open.set(id, cls);
          conn.subscribe(id, [{ kinds: [1] }], { priority: cls });
        } else if (what < 7 && open.size > 0) {
          const id = [...open.keys()][rand(open.size)];
          open.delete(id);
          conn.closeSubscription(id);
        } else if (relay.unanswered.size > 0) {
          relay.eose([...relay.unanswered][rand(relay.unanswered.size)]);
        } else {
          vi.advanceTimersByTime(3_000);
        }
        if (rand(2)) relay.flush(); // acknowledgements may lag behind

        expect(relay.refused).toEqual([]);
        expect(relay.live.size).toBe(Math.min(size, open.size));
        for (const id of relay.live) expect(open.has(id)).toBe(true);
        const waitingView = [...open].some(([id, c]) => c === "view" && !relay.live.has(id));
        if (waitingView) {
          for (const id of relay.live) expect(["page", "view", "alert"]).toContain(open.get(id));
        }
      }
      // Whatever happened, everything still open is still tracked.
      for (const id of open.keys()) expect(conn.hasSubscription(id)).toBe(true);
      conn.disconnect();
    }
  });
});
