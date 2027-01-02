/** The whole worker against one relay that plays a small network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { STORE, TRUST } from "../../src/lib/nostrFeed/params.js";
import { forgetNostrFeed, readNostrFeed, type FeedPage } from "../../src/services/nostrFeed/read.js";
import { FeedWorker, type FeedWorkerOptions } from "../../src/workers/nostrFeed/worker.js";
import { circleOf } from "../../src/lib/nostrFeed/trust.js";
import { countOf, postRow, rowsOf, save } from "./db.js";
import { FakeRelay, until } from "./fakeRelay.js";
import { like, note, NOW, signed, somebody } from "./people.js";

const seed = somebody("seed");
const friends = Array.from({ length: 6 }, (_, i) => somebody(`friend ${i}`));
const crowd = Array.from({ length: TRUST.minPeople }, (_, i) => i.toString(16).padStart(4, "0").padStart(64, "d"));
const follows = signed(seed, 3, "", [...friends.map((f) => f.pubkey), ...crowd].map((p) => ["p", p]), NOW - 1000);
const dialGuard = async () => ({ ok: true as const, addresses: [{ address: "127.0.0.1", family: 4 as const }] });

let relay: FakeRelay;
let worker: FeedWorker | null = null;
beforeEach(async () => {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  forgetNostrFeed();
  relay = await FakeRelay.start();
});
afterEach(async () => {
  await worker?.stop();
  worker = null;
  await relay.stop();
  vi.restoreAllMocks();
});

function run(over: Partial<FeedWorkerOptions> = {}): { alive: ReturnType<typeof vi.fn>; fatal: ReturnType<typeof vi.fn> } {
  const alive = vi.fn();
  const fatal = vi.fn();
  worker = new FeedWorker({
    relays: [{ url: relay.url, notes: true }], graphRelays: [relay.url], seeds: [seed.pubkey], onAlive: alive, onFatal: fatal,
    relay: { dialGuard, timing: { retryMs: 30, maxRetryMs: 60 } },
    ...over,
    schedule: { buildSec: 0.3, firstBuildSec: 0, peopleRetrySec: 0.2, reportSec: 0.1, ...over.schedule },
  });
  worker.start();
  return { alive, fatal };
}
const built = () => until("a list", async () => (await countOf("lists", "name = 'algorithm'")) > 0);

describe("FeedWorker", () => {
  it("goes from nothing to a list somebody can read", async () => {
    const [a, b] = [note(friends[0], "the good one"), note(friends[1], "the other one")];
    relay.events = [follows, a, b, like(friends[2], a), like(friends[3], a), like(friends[4], b), note(somebody("x"), "nobody")];
    const { alive, fatal } = run();
    await built();
    const page = (await readNostrFeed("algorithm", 10)) as FeedPage;
    expect(page.items.map((i) => i.event)).toEqual([a, b]);
    expect(page).toMatchObject({ stale: false, next: null });
    await until("a report", async () => (await rowsOf<{ status: { lastBuildAt: string | null } }>("SELECT status FROM app.nostr_feed_status"))[0]?.status.lastBuildAt);
    expect(alive).toHaveBeenCalled();
    expect(fatal).not.toHaveBeenCalled();
  });

  it("waits for the follow lists when no relay has them yet", async () => {
    run();
    await until("a second try", () => relay.requests.length >= 2);
    expect(await countOf("people")).toBe(0);
    relay.events = [follows, note(friends[0], "hi"), like(friends[1], note(friends[0], "hi"))];
    await built();
  });

  it("goes on after the database refused a pass", async () => {
    relay.events = [follows, note(friends[0], "hi"), like(friends[1], note(friends[0], "hi"))];
    await db.execute(sql`ALTER TABLE app.nostr_feed_lists RENAME TO nostr_feed_lists_gone`);
    try {
      run();
      await until("a failed pass", async () => (await countOf("builds", "NOT ok")) > 0);
    } finally {
      await db.execute(sql`ALTER TABLE app.nostr_feed_lists_gone RENAME TO nostr_feed_lists`);
    }
    await built();
  });

  it("gives up when nothing is finished for too long", async () => {
    const { fatal } = run({ schedule: { giveUpSec: 0.3 } });
    await until("it to give up", () => fatal.mock.calls.length > 0);
    expect(fatal.mock.calls[0][0]).toMatch(/no list was finished/);
  });

  it("leaves the lists alone when no relay has sent anything", async () => {
    relay.events = [follows, note(friends[0], "hi"), like(friends[1], note(friends[0], "hi"))];
    run();
    await built();
    await worker!.stop();
    await relay.stop();
    await db.execute(sql`UPDATE app.nostr_feed_lists SET built_at = NOW() - INTERVAL '2 hours'`);
    run({ schedule: { deafSec: 0.2 } });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    forgetNostrFeed();
    expect(await readNostrFeed("algorithm", 10)).toMatchObject({ stale: true });
    relay = await FakeRelay.start();
  });

  it("reports also when a relay gives a reason no database takes", async () => {
    relay.events = [follows];
    relay.onRequest = (ws, id) => {
      if (id === "live") ws.send('["CLOSED","live","no \\u0000 \\ud83d"]');
      return id === "live";
    };
    run();
    await until("the reason in a report", async () => {
      const [row] = await rowsOf<{ status: { relays: { lastProblem: string | null }[] } }>("SELECT status FROM app.nostr_feed_status");
      return row?.status.relays[0]?.lastProblem?.startsWith("refused the live request");
    });
  });

  it("does not ask for thousands of lists again right after a result nobody believes", async () => {
    await db.execute(sql`INSERT INTO app.nostr_feed_people (pubkey, weight, followers, ranked_at)
      SELECT LPAD(TO_HEX(n), 64, '0'), 1, 9, NOW() - INTERVAL '2 days' FROM GENERATE_SERIES(1, 500) n`);
    relay.events = [signed(seed, 3, "", [["p", friends[0].pubkey]], NOW - 5)];
    run();
    const asked = () => relay.requests.filter((r) => r.filters.some((f) => f.kinds?.includes(3))).length;
    await until("the question", () => asked() > 0);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const before = asked();
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(asked()).toBe(before);
    expect(await countOf("people")).toBe(500);
  });

  it("still deletes for somebody who does not count any more", async () => {
    const left = somebody("used to count");
    const post = note(left, "from better days");
    await db.execute(sql`INSERT INTO app.nostr_feed_people (pubkey, weight, followers, circle)
      SELECT LPAD(TO_HEX(n), 64, '0'), 1, 9, ${circleOf([seed.pubkey])} FROM GENERATE_SERIES(1, 300) n`);
    await db.execute(sql`INSERT INTO app.nostr_feed_people (pubkey, weight, followers, circle) VALUES (${left.pubkey}, 1, 9, ${circleOf([seed.pubkey])})`);
    await save({ posts: [postRow(post)] });
    relay.events = [follows];
    run();
    await until("the live request", () => relay.requests.some((r) => r.id === "live"));
    // The worker has read who counts, and now it is a day later.
    await db.execute(sql`UPDATE app.nostr_feed_people SET ranked_at = NOW() - INTERVAL '2 days'`);
    await until("the new people", async () => (await countOf("people", `pubkey = '${left.pubkey}'`)) === 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    relay.publish(signed(left, 5, "", [["e", post.id]], Math.floor(Date.now() / 1000)));
    await until("the deletion", async () => (await countOf("posts")) === 0);
  });

  it("takes nothing new and makes no lists without room, says so, and goes on later", async () => {
    const store = STORE as { maxBytes: number };
    const max = store.maxBytes;
    store.maxBytes = 0;
    try {
      const post = note(friends[0], "hello");
      relay.events = [follows, post, ...friends.slice(1).map((f) => like(f, post))];
      run({ schedule: { roomSec: 0.1 } });
      const status = async () => (await rowsOf<{ status: { storeFull: boolean; problem: string | null } }>("SELECT status FROM app.nostr_feed_status"))[0]?.status;
      await until("the report", async () => (await status())?.storeFull === true && (await status())?.problem?.includes("no room"));
      expect([await countOf("posts"), await countOf("lists")]).toEqual([0, 0]);
    } finally {
      store.maxBytes = max;
    }
    await until("the room", async () => (await rowsOf<{ status: { storeFull: boolean } }>("SELECT status FROM app.nostr_feed_status"))[0].status.storeFull === false);
    relay.dropAll();
    await built();
  });

  it("stops in good time while it reads the follow lists, and does not note them as read", async () => {
    relay.onRequest = () => true;
    run();
    await until("the question", () => relay.requests.length > 0);
    await db.execute(sql`INSERT INTO app.nostr_feed_follows (pubkey, created_at, follows, checked_at) VALUES (${seed.pubkey}, 1, '', 'epoch')`);
    const started = Date.now();
    await worker!.stop();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await countOf("follows", "checked_at = 'epoch'")).toBe(1);
  });

  it("stops in good time at whatever moment of the start it is told to", async () => {
    await relay.stop();
    for (const ms of [0, 1, 3, 6, 10, 20]) {
      run();
      await new Promise((resolve) => setTimeout(resolve, ms));
      const started = Date.now();
      await worker!.stop();
      expect(Date.now() - started, `after ${ms} ms`).toBeLessThan(3_000);
    }
    relay = await FakeRelay.start();
  });

  it("stops in good time, in the middle of everything", async () => {
    relay.events = [follows, ...Array.from({ length: 50 }, (_, i) => note(friends[0], `n ${i}`))];
    run();
    await until("the first rows", async () => (await countOf("posts")) > 0);
    const started = Date.now();
    await worker!.stop();
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
