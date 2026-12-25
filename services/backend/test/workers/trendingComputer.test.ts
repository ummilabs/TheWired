/**
 * The trending lists from end to end: which posts are in them, in what order,
 * and that a pass replaces everything the last one wrote. Whose engagement
 * counts is in test/services/engagement.test.ts, the points in
 * test/lib/ranking/trending.test.ts.
 */
import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { desc, sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { trendingSnapshots } from "../../src/db/schema/feeds.js";
import { getRedis } from "../../src/lib/redis.js";
import { TRENDING } from "../../src/lib/ranking/params.js";
import { computeTrending } from "../../src/workers/trendingComputer.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { insertRelayEvent, resetRelayModeration } from "../helpers/relayEvents.js";

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const key = (name: string) => createHash("sha256").update(name).digest("hex");

/** Our relay has known these accounts for a month, like most in these tests. */
async function known(...names: string[]) {
  for (const name of names) {
    await insertRelayEvent({ id: key(`hello ${name}`), pubkey: key(name), created_at: NOW - 720 * HOUR, kind: 0, tags: [], content: "{}", sig: "" });
  }
  await db.execute(sql`UPDATE relay.events SET first_seen = NOW() - INTERVAL '30 days' WHERE kind = 0`);
}

let seq = 0;
interface PostOptions {
  ageHours?: number;
  tags?: string[][];
}
async function post(kind: number, author: string, { ageHours = 1, tags = [] }: PostOptions = {}): Promise<string> {
  seq += 1;
  const id = key(`post ${seq}`);
  const d = kind >= 30000 ? [["d", `d${seq}`]] : [];
  await insertRelayEvent({ id, pubkey: key(author), created_at: NOW - Math.round(ageHours * HOUR), kind, tags: [...d, ...tags], content: "", sig: "" });
  return id;
}
async function react(name: string, id: string) {
  seq += 1;
  await insertRelayEvent({ id: key(`like ${seq}`), pubkey: key(name), created_at: NOW - 60, kind: 7, tags: [["e", id]], content: "+", sig: "" });
}

const tracks = () => getRedis().zrevrange("trending:music:tracks", 0, -1);
async function listOf(kind: number): Promise<string[]> {
  const rows = await db.select().from(trendingSnapshots).where(sql`kind = ${kind}`).orderBy(desc(trendingSnapshots.score));
  return rows.map((r) => r.eventId);
}

beforeEach(async () => {
  await db.execute(sql`DELETE FROM relay.events`);
  await resetRelayModeration();
  suspensionService.invalidate();
  await getRedis().flushall();
});
afterAll(async () => {
  await db.execute(sql`DELETE FROM relay.events`);
  await resetRelayModeration();
  suspensionService.invalidate();
});

describe("what trends", () => {
  it("is what people engaged with, then the newest", async () => {
    await known("a", "b", "c", "d", "fan", "fan 2");
    const liked = await post(31683, "a", { ageHours: 20 });
    const lovedLongAgo = await post(31683, "b", { ageHours: 24 * 20 });
    const older = await post(31683, "c", { ageHours: 5 });
    const newest = await post(31683, "d", { ageHours: 0 });
    await react("fan", liked);
    await react("fan 2", liked);
    await react("fan", lovedLongAgo);

    const expected = [liked, lovedLongAgo, newest, older];
    expect(await computeTrending(getRedis(), NOW)).toEqual({ engaged: 2, stored: 4 });
    expect(await tracks()).toEqual(expected);
    expect(await listOf(31683)).toEqual(expected);
  });

  it("is the newest on a day without any engagement, and nothing when there is nothing", async () => {
    expect(await computeTrending(getRedis(), NOW)).toEqual({ engaged: 0, stored: 0 });
    expect(await tracks()).toEqual([]);

    await known("a", "b");
    const older = await post(33123, "a", { ageHours: 23.9 });
    const newest = await post(33123, "b");
    await computeTrending(getRedis(), NOW);
    const [first, , second, score] = await getRedis().zrevrange("trending:music:albums", 0, -1, "WITHSCORES");
    expect([first, second]).toEqual([newest, older]);
    expect(Number(score)).toBeGreaterThan(0);
  });

  it("is one list per kind: a loud day for notes leaves room for an article", async () => {
    const authors = Array.from({ length: TRENDING.listSize + 20 }, (_, i) => `writer ${i}`);
    await known("fan", "fan 2", ...authors);
    for (const author of authors) {
      const note = await post(1, author);
      await react("fan", note);
      await react("fan 2", note);
    }
    const article = await post(30023, "writer 1", { ageHours: 20 });
    const video = await post(34236, "writer 2", { ageHours: 20 });
    await computeTrending(getRedis(), NOW);
    expect(await listOf(1)).toHaveLength(TRENDING.listSize);
    expect(await listOf(30023)).toEqual([article]);
    expect(await listOf(34236)).toEqual([video]);
  });

  it("is not one busy account, however much it posts", async () => {
    await known("busy", "quiet");
    const quiet = await post(1, "quiet", { ageHours: 23 });
    await db.execute(sql`
      INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig, e_tags)
      SELECT encode(sha256(('busy ' || i)::bytea), 'hex'), ${key("busy")}, ${NOW} - i, 1, '[]'::jsonb, '', '', '{}'
      FROM generate_series(1, 2500) i`);
    await computeTrending(getRedis(), NOW);
    const notes = await listOf(1);
    expect(notes).toContain(quiet);
    expect(notes).toHaveLength(TRENDING.author.maxPosts + 1);
  });

  it("is not what is private, in a space, off its author's shelf, moved away, expired or by a suspended account", async () => {
    await known("a", "suspended", "fan");
    const listed = await post(31683, "a");
    const hidden = [
      await post(31683, "a", { tags: [["visibility", "private"]] }),
      await post(31683, "a", { tags: [["visibility", "unlisted"]] }),
      await post(31683, "a", { tags: [["h", "space"]] }),
      await post(31683, "a", { tags: [["catalog", "none"]] }),
      await post(31683, "a", { tags: [["moved", `31683:${key("b")}:x`]] }),
      await post(31683, "a", { tags: [["expiration", String(NOW - 5)]] }),
      await post(31683, "suspended"),
    ];
    for (const id of [listed, ...hidden]) await react("fan", id);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${key("suspended")}, 'test')`);
    await computeTrending(getRedis(), NOW);
    expect(await tracks()).toEqual([listed]);
    expect(await listOf(31683)).toEqual([listed]);
  });

  it("is an artist's listed track, also after five newer ones that are not listed", async () => {
    await known("new here", "well liked", "fan");
    const expected = [];
    for (const artist of ["well liked", "new here"]) {
      expected.push(await post(31683, artist, { ageHours: 9 }));
      for (let i = 0; i < TRENDING.author.maxPosts; i++) await post(31683, artist, { tags: [["catalog", "none"]] });
    }
    const byLiked = (await db.execute(
      sql`SELECT id FROM relay.events WHERE kind = 31683 AND pubkey = ${key("well liked")}`,
    )) as unknown as { id: string }[];
    for (const { id } of byLiked) await react("fan", id);
    await computeTrending(getRedis(), NOW);
    expect(await tracks()).toEqual(expected);
  });
});

describe("a pass", () => {
  it("replaces what the last one wrote, in the table and in every list", async () => {
    await known("a", "b");
    const redis = getRedis();
    await db.insert(trendingSnapshots).values([
      { id: "old", period: "24h", kind: 1, eventId: "gone", score: 9 },
      { id: "older", period: "7d", kind: 1, eventId: "long gone", score: 9 },
    ]);
    const techno = await post(31683, "a", { tags: [["genre", "Techno"]] });
    const jazz = await post(31683, "b", { tags: [["genre", "Jazz"]] });
    await computeTrending(redis, NOW);
    expect(await redis.zrange("trending:music:tracks:genre:techno", 0, -1)).toEqual([techno]);
    expect(await redis.zrange("trending:music:tracks:genre:jazz", 0, -1)).toEqual([jazz]);
    expect(await redis.ttl("trending:music:tracks:genre:jazz")).toBeGreaterThan(0);

    await db.execute(sql`DELETE FROM relay.events WHERE id = ${jazz}`);
    await computeTrending(redis, NOW);
    expect(await redis.exists("trending:music:tracks:genre:jazz")).toBe(0);
    expect(await redis.zrange("trending:music:tracks:genre:techno", 0, -1)).toEqual([techno]);
    expect(await tracks()).toEqual([techno]);
    expect((await db.select().from(trendingSnapshots)).map((r) => r.eventId)).toEqual([techno]);
  });
});
