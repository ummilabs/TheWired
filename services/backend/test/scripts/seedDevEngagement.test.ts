/** The dev seeder: what its test people do counts in the rankings, running it
 *  again changes nothing but the dates, and cleaning leaves no trace. */
import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { getRedis } from "../../src/lib/redis.js";
import { verifyEvent } from "../../src/lib/nostr/eventVerifier.js";
import { discoveryService } from "../../src/services/discoveryService.js";
import { computeTrending } from "../../src/workers/trendingComputer.js";
import { removeSeeded, seedEngagement, type EventRow } from "../../src/scripts/seedDevEngagement.js";
import { insertRelayEvent } from "../helpers/relayEvents.js";
import { LUNA } from "../helpers/testUsers.js";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 24 * 3600;

async function posts(kind: number, count: number, hTag?: string): Promise<EventRow[]> {
  return Promise.all(
    Array.from({ length: count }, async (_, i) => {
      const id = createHash("sha256").update(`${kind} ${i} ${hTag}`).digest("hex");
      const tags = [...(kind >= 30000 ? [["d", `d${i}`]] : []), ...(hTag ? [["h", hTag]] : [])];
      // Posted long ago: only what happens to them now is new.
      await insertRelayEvent({ id, pubkey: LUNA.pubkey, created_at: NOW - 20 * DAY, kind, tags, content: "", sig: "" });
      return { id, pubkey: LUNA.pubkey, kind, tags, h_tag: hTag ?? null };
    }),
  );
}
const allEvents = async () =>
  (await db.execute(sql`SELECT * FROM relay.events ORDER BY id`)) as unknown as (Parameters<typeof verifyEvent>[0] & {
    created_at: number | string;
  })[];
const listeners = async () =>
  ((await db.execute(sql`SELECT COUNT(*)::int AS n FROM app.music_play_listeners`)) as unknown as { n: number }[])[0].n;

beforeEach(async () => {
  await db.execute(sql`DELETE FROM relay.events`);
  await getRedis().flushall();
});
afterAll(() => db.execute(sql`DELETE FROM relay.events`));

describe("the dev seeder", () => {
  it("gives the rankings something to rank", async () => {
    await db.insert(spaces).values({ id: "seeded", hostRelay: "wss://r", name: "Seeded", listed: true, createdAt: 0 });
    const tracks = await posts(31683, 12);
    const inSpace = await posts(1, 12, "seeded");
    const { acts, plays } = await seedEngagement([...tracks, ...inSpace], NOW);
    expect(acts).toBeGreaterThan(20);
    expect(plays).toBeGreaterThan(20);
    expect(await listeners()).toBe(plays);

    expect((await computeTrending(getRedis(), NOW)).engaged).toBeGreaterThan(6);
    await discoveryService.rollupSpaceZaps();
    await discoveryService.computeDiscoveryScores();
    const [space] = await db.select().from(spaces).where(eq(spaces.id, "seeded"));
    expect(space.zapCount24h).toBeGreaterThan(0);
    expect(space.zapSats24h).toBeGreaterThan(0);
    expect(space.discoveryScore).toBeGreaterThan(0);
  });

  it("writes events a client accepts", async () => {
    await seedEngagement(await posts(30023, 5), NOW);
    const seeded = (await allEvents()).filter((e) => e.pubkey !== LUNA.pubkey);
    expect(seeded.length).toBeGreaterThan(13);
    for (const event of seeded) expect(verifyEvent({ ...event, created_at: Number(event.created_at) })).toBe(true);
  });

  it("does the same again on the next run, today", async () => {
    const rows = await posts(31683, 8);
    const first = await seedEngagement(rows, NOW - 5 * DAY);
    const second = await seedEngagement(rows, NOW);
    expect(second).toEqual(first);
    expect(await listeners()).toBe(second.plays);
    const acts = (await allEvents()).filter((e) => e.pubkey !== LUNA.pubkey && e.kind !== 0);
    expect(acts).toHaveLength(second.acts);
    expect(acts.every((e) => Number(e.created_at) > NOW - DAY)).toBe(true);
  });

  it("cleans up after itself, and only that", async () => {
    const rows = await posts(31683, 8);
    await db.execute(sql`INSERT INTO app.music_play_listeners (addressable_id, pubkey) VALUES ('kept', ${LUNA.pubkey})`);
    const before = await allEvents();
    await seedEngagement(rows, NOW);
    await insertRelayEvent({ id: "deadseed".padEnd(64, "0"), pubkey: LUNA.pubkey, created_at: NOW, kind: 9735, tags: [], content: "", sig: "" });
    await removeSeeded();
    expect(await allEvents()).toEqual(before);
    expect(await listeners()).toBe(1);
  });
});
