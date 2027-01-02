/** The collector against relays that answer, break, lie and flood. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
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
  const c = new Collector({ relays: roles, isKnown, intake, pageMs: 0, relay: { dialGuard, timing: { ...timing, ...over } } });
  stops.push(() => c.stop());
  c.start();
  return c;
}
/** As if written this moment: a live request asks for nothing older. */
const fresh = () => Math.floor(Date.now() / 1000);
const caughtUp = (c: Collector) => until("the gap to be read", () => c.states().every((s) => s.caughtUp));
const ids = async (table = "posts", column = "id") =>
  (await rowsOf<Record<string, string>>(`SELECT ${column} FROM app.nostr_feed_${table}`)).map((r) => r[column]).sort();

describe("reading a relay", () => {
  it("stores what people who count wrote and did, and nothing else", async () => {
    const post = note(ann, "hello from ann");
    const r = await relay(
      post, note(stranger, "hello from nobody"), like(bob, post), like(stranger, post), note(ann, "wait", [["h", "space"]]),
      note(ann, "buy https://a.example https://b.example https://c.example"), note(bob, "nice", [["e", post.id, "", "root"]]),
      note(ann, "from tomorrow", [], NOW + 90_000), note(ann, "gone by now", [["expiration", String(NOW - 5)]]),
    );
    const c = collect([{ url: r.url, notes: true }]);
    await caughtUp(c);
    await c.intake.idle();
    expect(await ids()).toEqual([post.id]);
    expect(await rowsOf("SELECT pubkey, act FROM app.nostr_feed_acts ORDER BY act")).toEqual([
      { pubkey: bob.pubkey, act: "comment" }, { pubkey: bob.pubkey, act: "reaction" },
    ]);
  });

  it("reads back page by page, however few a relay gives at a time", async () => {
    const posts = Array.from({ length: 45 }, (_, i) => note(ann, `number ${i}`, [], NOW - 100 - Math.floor(i / 3)));
    const r = await relay(...posts);
    r.pageCap = 7;
    const c = collect([{ url: r.url, notes: true }]);
    await caughtUp(c);
    await c.intake.idle();
    expect(await countOf("posts")).toBe(45);
  });

  it("gets past a second with more events than a page holds", async () => {
    const same = Array.from({ length: 12 }, (_, i) => note(ann, `same second ${i}`, [], NOW - 500));
    const older = note(ann, "older", [], NOW - 900);
    const r = await relay(...same, older);
    r.pageCap = 5;
    await caughtUp(collect([{ url: r.url, notes: true }]));
    await until("the older one", async () => (await ids()).includes(older.id));
  });

  it("takes what comes in live, and goes on after the line breaks", async () => {
    const r = await relay();
    const c = collect([{ url: r.url, notes: true }]);
    await caughtUp(c);
    r.publish(note(ann, "live one", [], fresh()));
    await until("the live one", async () => (await countOf("posts")) === 1);
    r.dropAll();
    r.events.push(note(bob, "written while we were away"));
    await until("the missed one", async () => (await countOf("posts")) === 2);
    expect(r.connections).toBe(2);
  });

  it("does not ask our own relay for reports, which it refuses together with the rest", async () => {
    const post = note(ann, "on our own relay");
    const r = await relay(post, like(bob, post));
    r.onRequest = (ws, id, filters) => {
      if (!filters.some((f) => f.kinds?.includes(1984))) return false;
      ws.send(JSON.stringify(["CLOSED", id, "auth-required: reports are served only to their author"]));
      return true;
    };
    const c = collect([{ url: r.url, notes: true, own: true }]);
    await caughtUp(c);
    await c.topUp([post.id]);
    await c.intake.idle();
    expect(await countOf("acts")).toBe(1);
    expect(c.states()[0]).toMatchObject({ connected: true, failures: 0, lastProblem: null });
  });

  it("starts where it stopped, with some overlap", async () => {
    const r = await relay(note(ann, "long ago", [], NOW - 40_000), note(ann, "lately", [], NOW - 300));
    await saveCursor(r.url, NOW - 400);
    await caughtUp(collect([{ url: r.url, notes: true }]));
    await until("the late one", async () => (await countOf("posts")) === 1);
    const gap = r.requests.find((q) => q.id.startsWith("q"))!;
    expect(gap.filters[0].since).toBe(NOW - 400 - COLLECT.overlapSec);
  });

  it("does not ask a noisy relay for every note, and finds the liked ones by id", async () => {
    const post = note(stranger, "nobody knows me yet");
    const ignored = note(stranger, "nobody likes this one");
    const r = await relay(post, ignored, like(ann, post), like(bob, post), like(ann, ignored));
    const c = collect([{ url: r.url, notes: false }]);
    await caughtUp(c);
    expect(await countOf("posts")).toBe(0);
    await c.lookUp();
    expect(await ids()).toEqual([post.id]);
  });

  it("does not bring back a liked note that its author deleted", async () => {
    const post = note(stranger, "on second thought");
    const r = await relay(post, like(ann, post), like(bob, post), signed(stranger, 5, "", [["e", post.id]]));
    const c = collect([{ url: r.url, notes: false }]);
    await caughtUp(c);
    await c.lookUp();
    await c.intake.idle();
    expect(await countOf("posts")).toBe(0);
    expect(await countOf("deleted")).toBe(1);
  });

  it("asks once for a liked note that turns out to be a reply", async () => {
    const reply = note(stranger, "me too", [["e", "a".repeat(64), "", "root"]]);
    const r = await relay(reply, like(ann, reply), like(bob, reply));
    const c = collect([{ url: r.url, notes: false }]);
    await caughtUp(c);
    await c.lookUp();
    expect(await rowsOf("SELECT final FROM app.nostr_feed_lookups")).toEqual([{ final: true }]);
  });

  it("finds answers to a shown note where it does not read every note", async () => {
    const post = note(ann, "what do you think");
    const r = await relay(note(bob, "great", [["e", post.id, "", "root"]]), like(cat, post, NOW - 200_000));
    const c = collect([{ url: r.url, notes: false }]);
    await caughtUp(c);
    await c.topUp([post.id]);
    await c.intake.idle();
    expect(await ids("acts", "act")).toEqual(["comment", "reaction"]);
  });

  it("moves the cursor only when everything before it is stored", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const r = await relay(note(ann, "x"));
    const c = collect([{ url: r.url, notes: true }]);
    await caughtUp(c);
    await vi.advanceTimersByTimeAsync(31_000);
    await until("the cursor", async () => ((await readCursor(r.url)) ?? 0) >= NOW);
    vi.useRealTimers();
  });

  it("does not say it has read up to now when a relay has been quiet, as its live request may be dead", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const [other, own] = [await relay(), await relay()];
    const c = new Collector({
      relays: [{ url: other.url, notes: true }, { url: own.url, notes: true, own: true }], isKnown, pageMs: 0,
      relay: { dialGuard, timing }, now: () => NOW + 900,
    });
    stops.push(() => c.stop());
    c.start();
    await caughtUp(c);
    await vi.advanceTimersByTimeAsync(31_000);
    await until("both cursors", async () => (await readCursor(other.url)) !== null && (await readCursor(own.url)) !== null);
    // The line came up just now, and nothing has come since.
    expect(await readCursor(other.url)).toBeLessThan(NOW + 300);
    expect(await readCursor(own.url)).toBe(NOW + 900);
    vi.useRealTimers();
  });

  it("dates what it reads after a break no earlier than the break", async () => {
    const r = await relay(note(ann, "in the break", [], NOW - 300), note(ann, "says it is older", [], NOW - 900));
    await saveCursor(r.url, NOW - 400);
    await caughtUp(collect([{ url: r.url, notes: true }]));
    const stored = await rowsOf<{ content: string; at: number }>(
      "SELECT content, EXTRACT(EPOCH FROM stored_at)::float8 AS at FROM app.nostr_feed_posts ORDER BY created_at");
    expect(stored).toEqual([{ content: "says it is older", at: NOW - 340 }, { content: "in the break", at: NOW - 300 }]);
  });

  it("does not give up on a liked note because only our own relay answered", async () => {
    await trust(ann.pubkey, bob.pubkey);
    const post = note(stranger, "nobody knows me yet");
    await save({ acts: [actRow(post.id, ann.pubkey), actRow(post.id, bob.pubkey)] });
    const [other, own] = [await relay(), await relay()];
    other.onRequest = (_ws, id) => id !== "live";
    const c = collect([{ url: other.url, notes: true }, { url: own.url, notes: true, own: true }]);
    await until("our own", () => c.states()[1].caughtUp);
    await until("the other", () => c.states()[0].connected);
    const looking = c.lookUp();
    await until("the question", () => other.requests.some((q) => q.filters.some((f) => f.ids)));
    await until("our own answer", () => own.requests.some((q) => q.filters.some((f) => f.ids)));
    other.dropAll();
    await looking;
    expect(await countOf("lookups")).toBe(0);
    other.onRequest = null;
    await until("the other again", () => c.states()[0].connected);
    await c.lookUp();
    expect(await countOf("lookups")).toBe(1);
  });
});

describe("attacks", () => {
  it("is not fooled by a copy with a true id and other words", async () => {
    const post = note(ann, "what i really said", [], fresh());
    const forged = { ...post, content: "something awful" };
    const liar = await relay(forged);
    const c = collect([{ url: liar.url, notes: true }]);
    await caughtUp(c);
    await c.intake.idle();
    expect(await countOf("posts")).toBe(0);
    // The false copy came first and must not keep the real one out.
    liar.publish(post);
    await until("the real one", async () => (await countOf("posts")) === 1);
    expect(await rowsOf("SELECT content FROM app.nostr_feed_posts")).toEqual([{ content: post.content }]);
  });

  it("takes nobody's word for a like, a deletion or a zap", async () => {
    const post = note(ann, "mine");
    const as = (who: Somebody, e: ReturnType<typeof note>) => ({ ...e, pubkey: who.pubkey });
    const request = { ...signed(stranger, 9734, "", [["e", post.id], ["p", ann.pubkey], ["amount", "1000000000"]]), pubkey: bob.pubkey };
    const receipt = signed(stranger, 9735, "", [
      ["e", post.id], ["p", ann.pubkey], ["bolt11", invoiceForSats(1_000_000)], ["description", JSON.stringify(request)],
    ]);
    const r = await relay(post, as(bob, like(stranger, post)), as(ann, signed(stranger, 5, "", [["e", post.id]])), receipt,
      signed(bob, 5, "", [["e", post.id]]));
    const c = collect([{ url: r.url, notes: true }]);
    await caughtUp(c);
    await c.intake.idle();
    expect(await ids()).toEqual([post.id]);
    expect(await countOf("acts")).toBe(0);
    // All three got as far as the signature (a live request can bring each
    // again), so it was that which kept them out.
    expect(c.intake.counts["false signature"]).toBeGreaterThanOrEqual(3);
  });

  it("counts a zap once, however many receipts are made around it", async () => {
    const post = note(ann, "zap me");
    const request = signed(bob, 9734, "", [["e", post.id], ["p", ann.pubkey], ["amount", "21000"]]);
    const receipts = Array.from({ length: 5 }, (_, i) => signed(somebody(`wallet ${i}`), 9735, "", [
      ["e", post.id], ["p", ann.pubkey], ["bolt11", invoiceForSats(21)], ["description", JSON.stringify(request)],
    ]));
    const c = collect([{ url: (await relay(post, ...receipts)).url, notes: true }]);
    await caughtUp(c);
    await c.intake.idle();
    expect(await rowsOf("SELECT pubkey, act FROM app.nostr_feed_acts")).toEqual([{ pubkey: bob.pubkey, act: "zap" }]);
  });

  it("leaves a relay that sends false events, and keeps reading the others", async () => {
    const good = await relay();
    const bad = await relay();
    const c = collect([{ url: good.url, notes: true }, { url: bad.url, notes: true }], { pauseMs: 60_000 });
    await caughtUp(c);
    const real = note(ann, "x", [], fresh());
    bad.publish(...Array.from({ length: 30 }, (_, i) => ({ ...real, id: i.toString(16).padStart(64, "0") })));
    await until("the bad one to be left", () => !c.states()[1].connected);
    good.publish(note(ann, "still here", [], fresh()));
    await until("the good one's note", async () => (await countOf("posts")) === 1);
    expect(c.states()[1].lastProblem).toBe("false or broken events");
    expect(bad.connections).toBe(1);
  });

  it("stores only so many notes of one author a day, and counts a copy once", async () => {
    const many = Array.from({ length: COLLECT.notesPerAuthor + 15 }, (_, i) => note(ann, `note number ${i}`));
    const [a, b] = [await relay(...many), await relay(...many)];
    const c = collect([{ url: a.url, notes: true }, { url: b.url, notes: true }]);
    await caughtUp(c);
    await c.intake.idle();
    expect(await countOf("posts")).toBe(COLLECT.notesPerAuthor);
    expect(c.intake.counts["too many by one"]).toBe(15);
  });

  it("does not give up on a liked note because a relay sends junk with its id", async () => {
    const post = note(stranger, "a real one");
    const fake = { ...post, tags: [["e", "a".repeat(64), "", "root"]] };
    const r = await relay(fake, like(ann, post), like(bob, post));
    const c = collect([{ url: r.url, notes: false }]);
    await caughtUp(c);
    await c.lookUp();
    expect(await rowsOf("SELECT final FROM app.nostr_feed_lookups")).toEqual([{ final: false }]);
    r.events.splice(0, 1, post);
    await db.execute(sql`UPDATE app.nostr_feed_lookups SET tried_at = NOW() - INTERVAL '1 hour'`);
    await c.lookUp();
    expect(await ids()).toEqual([post.id]);
  });

  it("reads a stretch again when something in it was dropped, and leaves the cursor until then", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const r = await relay(note(ann, "x"));
    const intake = new Intake({ isKnown });
    let drops = 1;
    vi.spyOn(intake, "dropsOf").mockImplementation(() => drops);
    // Dropped while the page is being read.
    r.onRequest = (_ws, id) => (id.startsWith("q") && drops < 3 ? (drops += 1, false) : false);
    const c = collect([{ url: r.url, notes: true }], {}, intake);
    await until("the first reading", () => r.requests.filter((q) => q.id.startsWith("q")).length >= 2);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(c.states()[0].caughtUp).toBe(false);
    expect(await readCursor(r.url)).toBeNull();
    vi.useRealTimers();
  });

  it("does not take our own relay for the network", async () => {
    const own = await relay(note(ann, "on ours"));
    const away = await relay();
    await away.stop();
    const c = collect([{ url: away.url, notes: true }, { url: own.url, notes: true, own: true }]);
    await until("ours to be read", () => c.states()[1].caughtUp);
    await until("the event", async () => (await countOf("posts")) === 1);
    expect(c.ready).toBe(false);
    expect(c.heardAt).toBe(0);
    relays = relays.filter((x) => x !== away);
    // With nothing but ours, ours it is.
    const alone = collect([{ url: own.url, notes: true, own: true }]);
    await caughtUp(alone);
    expect(alone.ready).toBe(true);
  });

  it("is not stopped by what no database takes", async () => {
    const c = collect([{ url: (await relay(note(ann, "a\0b"), note(ann, "half \ud83d"), note(ann, "fine"))).url, notes: true }]);
    await caughtUp(c);
    await c.intake.idle();
    expect(await rowsOf("SELECT content FROM app.nostr_feed_posts")).toEqual([{ content: "fine" }]);
  });
});

it("looks up only what several people who count liked", async () => {
  await trust(ann.pubkey, bob.pubkey);
  await save({ acts: [actRow("f".repeat(64), ann.pubkey)] });
  const r = await relay();
  const c = collect([{ url: r.url, notes: false }]);
  await caughtUp(c);
  const before = r.requests.length;
  await c.lookUp();
  expect(r.requests).toHaveLength(before);
});
