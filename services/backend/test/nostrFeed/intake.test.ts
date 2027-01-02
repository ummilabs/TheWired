/** The collector against relays that answer, break, lie and flood. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLLECT } from "../../src/lib/nostrFeed/params.js";
import { Collector, type RelayRole } from "../../src/workers/nostrFeed/collector.js";
import { Intake, RecentSet } from "../../src/workers/nostrFeed/intake.js";
import { RelayFeed, type RelayTiming } from "../../src/workers/nostrFeed/relayFeed.js";
import { readCursor, saveCursor, type Batch } from "../../src/services/nostrFeed/store.js";
import { invoiceForSats } from "../helpers/bolt11.js";
import { actRow, countOf, rowsOf, save, trust } from "./db.js";
import { FakeRelay, until } from "./fakeRelay.js";
import { like, note, NOW, signed, somebody, type Somebody } from "./people.js";

const ann = somebody("ann");
const bob = somebody("bob");
const cat = somebody("cat");
const stranger = somebody("stranger");
const known = new Set([ann, bob, cat].map((p) => p.pubkey));
const isKnown = (pubkey: string) => known.has(pubkey);
const dialGuard = async () => ({ ok: true as const, addresses: [{ address: "127.0.0.1", family: 4 as const }] });
const timing: Partial<RelayTiming> = { retryMs: 30, maxRetryMs: 60, stableMs: 0 };

let relays: FakeRelay[] = [];
let stops: (() => unknown)[] = [];
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  for (const stop of stops) await stop();
  for (const relay of relays) await relay.stop();
  relays = [];
  stops = [];
  vi.restoreAllMocks();
});
async function relay(...events: unknown[]): Promise<FakeRelay> {
  const r = await FakeRelay.start();
  r.events = events;
  relays.push(r);
  return r;
}
function collect(roles: RelayRole[], over: Partial<RelayTiming> = {}, intake?: Intake): Collector {
  const c = new Collector({ relays: roles, isKnown, intake, relay: { dialGuard, timing: { ...timing, ...over } } });
  stops.push(() => c.stop());
  c.start();
  return c;
}
/** As if written this moment: a live request asks for nothing older. */
const fresh = () => Math.floor(Date.now() / 1000);
const caughtUp = (c: Collector) => until("the gap to be read", () => c.states().every((s) => s.caughtUp));
const ids = async (table = "posts", column = "id") =>
  (await rowsOf<Record<string, string>>(`SELECT ${column} FROM app.nostr_feed_${table}`)).map((r) => r[column]).sort();

describe("RelayFeed", () => {
  function feed(r: FakeRelay, over: Partial<RelayTiming> = {}, onEvent = vi.fn(), rest: { live?: undefined } = {}) {
    const f = new RelayFeed({ url: r.url, live: () => [{ kinds: [1] }], onEvent, dialGuard, timing: { ...timing, ...over }, ...rest });
    stops.push(() => f.stop());
    f.start();
    return { f, onEvent };
  }

  it("leaves a relay that floods", async () => {
    const r = await relay();
    const { f } = feed(r, { maxFrames: 50, pauseMs: 60_000 });
    await until("the connection", () => f.connected);
    for (let i = 0; i < 200; i++) r.send('["NOTICE","hi"]');
    await until("it to leave", () => !f.connected);
    expect(f.state().lastProblem).toBe("too much at once");
  });

  it("drops one huge frame and keeps the line", async () => {
    const r = await relay();
    const { f, onEvent } = feed(r);
    await until("the connection", () => r.requests.length === 1);
    r.publish(note(ann, "x".repeat(200_000)), note(ann, "small"));
    await until("the small one", () => onEvent.mock.calls.length === 1);
    expect(f.connected).toBe(true);
  });

  it("survives frames that are no frames", async () => {
    const r = await relay();
    const { f, onEvent } = feed(r);
    await until("the connection", () => r.requests.length === 1);
    for (const text of ["", "{", "null", "7", "[]", '["EVENT"]', '["EVENT","live"]', '["EOSE","nope"]', '["AUTH","x"]', '["CLOSED","q9","x"]']) r.send(text);
    r.publish(note(ann, "after all that"));
    await until("the event", () => onEvent.mock.calls.length === 2);
    expect(f.connected).toBe(true);
  });

  it("is not ended by a reason that is no text", async () => {
    const r = await relay();
    const { f } = feed(r);
    const reasons = ['{"toString":1,"valueOf":1}', "[".repeat(50_000) + "]".repeat(50_000), '"a\\u0000b \\ud83d"', "null"];
    for (const [i, reason] of reasons.entries()) {
      await until(`connection ${i + 1}`, () => r.connections === i + 1 && r.requests.length === i + 1);
      r.send(`["CLOSED","live",${reason}]`);
    }
    await until("the last one", () => r.connections === reasons.length + 1);
    // It is stored with the worker's report, and the database is particular.
    expect(f.state().lastProblem).toMatch(/^refused the live request: [^\0]*$/);
    expect(f.state().lastProblem!.isWellFormed()).toBe(true);
  });

  it("is not ended by whoever listens to it", async () => {
    const r = await relay();
    const { f } = feed(r, {}, vi.fn(() => { throw new Error("we made a mistake"); }));
    await until("the connection", () => r.requests.length === 1);
    r.publish(note(ann, "x"));
    await until("the mistake", () => f.state().lastProblem === "we made a mistake");
    expect(f.connected).toBe(true);
  });

  it("lets a relay send the many long follow lists it was asked for", async () => {
    const r = await relay();
    const pad = "x".repeat(1_900_000);
    r.onRequest = (ws, id) => {
      for (let i = 0; i < 25; i++) ws.send(JSON.stringify(["EVENT", id, { n: i, pad }]));
      ws.send(JSON.stringify(["EOSE", id]));
      return true;
    };
    const { f } = feed(r, {}, vi.fn(), { live: undefined });
    await until("the connection", () => f.connected);
    let got = 0;
    expect((await f.query([{ kinds: [3] }], () => void got++, 15_000)).complete).toBe(true);
    expect(got).toBe(25);
  });

  it("ends a question nobody answers", async () => {
    const r = await relay();
    r.onRequest = (_ws, id) => id.startsWith("q");
    const { f } = feed(r);
    await until("the connection", () => f.connected);
    expect(await f.query([{}], () => {}, 100)).toEqual({ complete: false, count: 0 });
    const waiting = f.query([{}], () => {}, 60_000);
    r.dropAll();
    expect(await waiting).toEqual({ complete: false, count: 0 });
  });

  it("starts again when a live request is refused or has gone quiet", async () => {
    const r = await relay();
    let refusals = 2;
    r.onRequest = (ws, id) => {
      if (id !== "live" || refusals-- <= 0) return false;
      ws.send(JSON.stringify(["CLOSED", id, "error: too many"]));
      return true;
    };
    const { f } = feed(r, { pingMs: 40, quietMs: 150 });
    await until("the third connection", () => r.connections >= 3);
    await until("a new one after the quiet", () => r.connections >= 4);
    expect(f.state().failures).toBeLessThan(8);
  });

  it("waits longer each time, then leaves a dead relay alone", async () => {
    const dials: number[] = [];
    const f = new RelayFeed({
      url: "ws://127.0.0.1:9", onEvent: () => {},
      dialGuard: async () => (dials.push(Date.now()), dialGuard()),
      timing: { retryMs: 10, maxRetryMs: 40, pauseAfter: 4, pauseMs: 60_000 },
    });
    stops.push(() => f.stop());
    f.start();
    await until("four tries", () => f.state().failures === 4);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(dials).toHaveLength(4);
  });

  it("never dials an address the guard refuses", async () => {
    const r = await relay();
    const f = new RelayFeed({ url: r.url, onEvent: () => {}, timing });
    stops.push(() => f.stop());
    f.start();
    await until("the refusal", () => f.state().failures > 0);
    expect(r.connections).toBe(0);
  });
});

describe("Intake", () => {
  const source = () => ({ strike: vi.fn() });
  const make = (saveFn: (b: Batch) => Promise<void>, over = {}) => {
    const intake = new Intake({ isKnown, save: saveFn, retryMs: 5, ...over });
    stops.push(() => intake.stop());
    return intake;
  };

  it("keeps what it has while the database is away", async () => {
    let down = 3;
    const stored: string[] = [];
    const intake = make(async (b) => {
      if (down-- > 0) throw new Error("connect ECONNREFUSED");
      stored.push(...b.posts.map((p) => p.id));
    });
    const post = note(ann, "wait for it");
    intake.offer(post, source());
    await intake.idle();
    expect(stored).toEqual([post.id]);
    expect(intake.blocked).toBe(false);
  });

  it("finds the one row that cannot be stored, and stores the others", async () => {
    const posts = Array.from({ length: 9 }, (_, i) => note(ann, `row ${i}`));
    const stored: string[] = [];
    const intake = make(async (b) => {
      if (b.posts.some((p) => p.id === posts[4].id)) throw Object.assign(new Error("bad"), { code: "22P05" });
      stored.push(...b.posts.map((p) => p.id));
    });
    for (const p of posts) intake.offer(p, source());
    await intake.idle();
    expect(stored.sort()).toEqual(posts.filter((_, i) => i !== 4).map((p) => p.id).sort());
    expect(intake.counts["refused by the database"]).toBe(1);
  });

  it("drops what does not fit in the queue, and says so", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const intake = make(() => gate);
    // Without true signatures: this is about room, not about them.
    const fat = { ...note(ann, "x"), tags: [["x", "y".repeat(120_000)]], kind: 5 };
    const [loud, quiet] = [source(), source()];
    for (let i = 0; i < 400; i++) {
      intake.offer({ ...fat, id: i.toString(16).padStart(64, "0"), tags: [...fat.tags, ["e", "a".repeat(64)]] }, loud);
    }
    expect(intake.waiting).toBeLessThan(250);
    expect(intake.dropsOf(loud)).toBeGreaterThan(100);
    // One that floods takes its own room and not the others'.
    intake.offer(note(ann, "from an honest relay"), quiet);
    expect(intake.dropsOf(quiet)).toBe(0);
    release();
  });

  it("waits for what was offered, and not for what keeps coming", async () => {
    const stored: string[] = [];
    const intake = make(async (b) => void stored.push(...b.posts.map((p) => p.id)));
    const first = note(ann, "the first");
    intake.offer(first, source());
    let n = 0;
    const busy = setInterval(() => intake.offer(note(bob, `and another ${n++}`), source()), 15);
    await intake.idle();
    clearInterval(busy);
    expect(stored).toContain(first.id);
  });

  it("stores both halves of a note that quotes another", async () => {
    const batches: Batch[] = [];
    const intake = make(async (b) => void batches.push(b));
    intake.offer(note(ann, "listen to this one", [["q", "a".repeat(64)]]), source());
    await intake.idle();
    expect(batches).toHaveLength(1);
    expect([batches[0].posts.length, batches[0].acts.map((a) => a.act)]).toEqual([1, ["repost"]]);
  });

  it("does not blame a relay for an event that is written in another way", async () => {
    // Some relays write DEL as \\u007f when they work out an id. Such an event
    // is a true one to them and a false one to us.
    const intake = make(async () => {});
    const relayOf = source();
    for (let i = 0; i < 40; i++) {
      const e = { ...note(ann, `odd \x7f ${i}`), id: i.toString(16).padStart(64, "0") };
      intake.offer(i % 2 ? e : { ...e, content: "fine", tags: [["x", "\x7f"]] }, relayOf);
    }
    await intake.idle();
    expect(relayOf.strike).not.toHaveBeenCalled();
    expect(intake.counts["cannot be stored"]).toBe(40);
  });

  it("takes an event it cannot verify as one strike, and as more when it does not stop", async () => {
    const intake = make(async () => {});
    const relayOf = source();
    const odd = { ...note(ann, "something only we cannot verify"), id: "c".repeat(64) };
    for (let i = 0; i < 4; i++) intake.offer(odd, relayOf);
    await intake.idle();
    expect(relayOf.strike).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 40; i++) intake.offer(odd, relayOf);
    await intake.idle();
    expect(relayOf.strike.mock.calls.length).toBeGreaterThan(20);
  });

  it("stops reading the receipts of a relay that are all false, and blames nobody", async () => {
    const batches: Batch[] = [];
    const intake = make(async (b) => void batches.push(b));
    const [liar, honest] = [source(), source()];
    const post = note(ann, "zap me");
    const receipt = (by: Somebody, i: number, lie: boolean) => {
      const request = signed(by, 9734, `${i}`, [["e", post.id], ["p", ann.pubkey], ["amount", "21000"]]);
      return {
        ...signed(ann, 9735, "", [
          ["e", post.id], ["bolt11", invoiceForSats(21)],
          ["description", JSON.stringify(lie ? { ...request, id: i.toString(16).padStart(64, "0") } : request)],
        ]),
      };
    };
    const lies = Array.from({ length: COLLECT.falseZaps + 300 }, (_, i) => receipt(bob, i, true));
    for (const e of lies) intake.offer(e, liar);
    intake.offer(receipt(cat, 1, false), honest);
    await intake.idle();
    expect(intake.counts["false signature"]).toBe(COLLECT.falseZaps);
    expect(intake.dropsOf(liar)).toBe(0);
    expect(liar.strike).not.toHaveBeenCalled();
    expect(batches.flatMap((b) => b.acts.map((a) => a.pubkey))).toEqual([cat.pubkey]);
  });

  it("carries out a deletion of a thousand notes", async () => {
    const batches: Batch[] = [];
    const intake = make(async (b) => void batches.push(b));
    intake.offer(signed(ann, 5, "", Array.from({ length: 1_000 }, (_, i) => ["e", i.toString(16).padStart(64, "0")])), source());
    await intake.idle();
    expect(batches.flatMap((b) => b.deleted)).toHaveLength(1_000);
  });

  it("stores only so much text of one author a day, however few notes it is in", async () => {
    const batches: Batch[] = [];
    const intake = make(async (b) => void batches.push(b));
    for (let i = 0; i < 40; i++) intake.offer(note(ann, `${i} ${"many words ".repeat(1_500)}`), source());
    intake.offer(note(bob, "somebody else"), source());
    await intake.idle();
    const posts = batches.flatMap((b) => b.posts);
    const chars = posts.filter((p) => p.pubkey === ann.pubkey).reduce((n, p) => n + p.content.length, 0);
    expect(chars).toBeGreaterThan(COLLECT.charsPerAuthor * 0.9);
    expect(chars).toBeLessThan(COLLECT.charsPerAuthor + 20_000);
    expect(posts.some((p) => p.pubkey === bob.pubkey)).toBe(true);
  });

  it("stores nothing new without room, still deletes, and goes on when there is some", async () => {
    const batches: Batch[] = [];
    const intake = make(async (b) => void batches.push(b));
    const from = source();
    const old = note(ann, "old");
    const post = note(ann, "new");
    intake.full = true;
    // Nothing is wrong with it, so a lookup must not write it off.
    expect(intake.offer(post, from)).toBe(true);
    intake.offer(like(bob, post), from);
    intake.offer(signed(ann, 5, "", [["e", old.id]]), from);
    await intake.idle();
    expect(batches.flatMap((b) => [...b.posts, ...b.acts])).toEqual([]);
    // Without remembering it, which would take room as well.
    expect(batches.flatMap((b) => b.deleted)).toEqual([{ event_id: old.id, pubkey: ann.pubkey, forget: true }]);
    expect(intake.dropsOf(from)).toBe(0);
    intake.full = false;
    intake.offer(post, from);
    await intake.idle();
    expect(batches.flatMap((b) => b.posts.map((p) => p.id))).toEqual([post.id]);
  });

  it("stops at once, also while the database is away", async () => {
    const intake = make(() => Promise.reject(new Error("away")), { retryMs: 60_000 });
    intake.offer(note(ann, "x"), source());
    await until("the failure", () => intake.blocked);
    const started = Date.now();
    await intake.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("forgets the oldest ids it has seen", () => {
    const seen = new RecentSet(3);
    for (const id of ["a", "b", "a", "c", "d"]) seen.add(id);
    expect(["a", "b", "c", "d"].map((id) => seen.has(id))).toEqual([true, false, true, true]);
    expect(seen.size).toBe(3);
  });
});

