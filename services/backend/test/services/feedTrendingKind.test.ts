/**
 * What GET /feeds/trending and the music pages answer from the lists the
 * trending computer wrote: what was asked for, best first, each with its event
 * as it is now.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { db } from "../../src/db/connection.js";
import { trendingSnapshots } from "../../src/db/schema/feeds.js";
import { getRedis } from "../../src/lib/redis.js";
import { insertRelayEvent } from "../helpers/relayEvents.js";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA } from "../helpers/testUsers.js";

let server: FastifyInstance;
let seq = 0;

/** A post in the list of its kind. */
async function listed(kind: number, score: number, tags: string[][] = []) {
  seq += 1;
  const id = `${seq}`.padStart(64, "0");
  const d = kind >= 30000 ? [["d", `d${seq}`]] : [];
  const created_at = Math.floor(Date.now() / 1000) - 60;
  await insertRelayEvent({ id, pubkey: LUNA.pubkey, created_at, kind, tags: [...d, ...tags], content: "", sig: "" });
  await db.insert(trendingSnapshots).values({ id: `snap-${seq}`, period: "24h", kind, eventId: id, score });
  return id;
}
interface Item {
  eventId: string;
  kind: number;
  score: number;
  event: { id: string; tags: string[][] };
}
const trending = async (query = ""): Promise<Item[]> =>
  (await server.inject({ method: "GET", url: `/feeds/trending${query}` })).json().data;
const ids = async (query = "") => (await trending(query)).map((r) => r.eventId);

beforeAll(async () => {
  server = await buildTestServer();
});
beforeEach(async () => {
  await db.execute(sql`DELETE FROM relay.events`);
  await getRedis().flushall();
});
afterAll(async () => {
  await db.execute(sql`DELETE FROM relay.events`);
  await closeTestServer();
});

describe("GET /feeds/trending", () => {
  it("answers one kind, one type or all of them, best first", async () => {
    const low = await listed(22, 100);
    const high = await listed(22, 900);
    const article = await listed(30023, 5000);
    const picture = await listed(20, 500);
    const track = await listed(31683, 700);

    expect(await ids("?kind=22")).toEqual([high, low]);
    expect(await ids("?type=media")).toEqual([high, picture, low]);
    expect(await ids("?type=article")).toEqual([article]);
    expect(await ids("?type=note")).toEqual([]);
    expect(await ids()).toEqual([article, high, track, picture, low]);
    expect(await ids("?limit=2")).toEqual([article, high]);
  });

  it("brings the event, so that a client need not ask a relay for it", async () => {
    const id = await listed(22, 100, [["title", "A video"]]);
    const [item] = await trending("?kind=22");
    expect(item).toMatchObject({ eventId: id, kind: 22, score: 100, event: { id, tags: [["title", "A video"]] } });
  });

  it("says which are listed only because they are new", async () => {
    await listed(1, 1000);
    await listed(1, 999);
    expect((await trending("?kind=1")).map((r) => r.engaged)).toEqual([true, false]);
  });

  it("leaves out what is gone or private since the list was made", async () => {
    const kept = await listed(1, 10);
    const deleted = await listed(1, 30);
    const madePrivate = await listed(1, 20);
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${deleted}`);
    await db.execute(sql`UPDATE relay.events SET visibility = 'private' WHERE id = ${madePrivate}`);
    expect(await ids("?kind=1")).toEqual([kept]);
  });

  it("answers a genre from its own list, unless something else than tracks was asked for", async () => {
    const techno = await listed(31683, 42);
    const video = await listed(22, 900);
    await getRedis().zadd("trending:music:tracks:genre:techno", 42, techno);
    expect(await ids("?genre=Techno")).toEqual([techno]);
    expect(await ids("?genre=Techno&kind=31683")).toEqual([techno]);
    expect(await ids("?genre=Techno&kind=22")).toEqual([video]);
    expect(await ids("?genre=jazz")).toEqual([]);
  });

  it("refuses an unknown type, and does not mind the old period", async () => {
    const id = await listed(1, 10);
    expect((await server.inject({ method: "GET", url: "/feeds/trending?type=__proto__" })).statusCode).toBe(400);
    expect(await ids("?period=7d")).toEqual([id]);
  });
});

describe("GET /music/browse?sort=trending", () => {
  const browse = async (path: string) =>
    (await server.inject({ method: "GET", url: `/music/browse${path}` })).json().data;

  it("says how many of the list people engaged with: the first ones", async () => {
    const liked = await listed(31683, 5000);
    const lastLiked = await listed(31683, 1000);
    const fresh = await listed(31683, 999);
    const album = await listed(33123, 1200);
    await getRedis().zadd("trending:music:tracks", 5000, liked, 1000, lastLiked, 999, fresh);
    await getRedis().zadd("trending:music:tracks:genre:r&b \"live\"", 999, fresh);
    await getRedis().zadd("trending:music:albums", 1200, album);

    expect(await browse("?sort=trending")).toMatchObject({
      tracks: [{ id: liked }, { id: lastLiked }, { id: fresh }],
      engaged: 2,
    });
    expect(await browse("?sort=trending&offset=1")).toMatchObject({ tracks: [{ id: lastLiked }, { id: fresh }], engaged: 1 });
    expect(await browse(`?sort=trending&genre=${encodeURIComponent('R&B "Live"')}`)).toMatchObject({
      tracks: [{ id: fresh }],
      engaged: 0,
    });
    expect(await browse("/albums?sort=trending")).toMatchObject({ albums: [{ id: album }], engaged: 1 });
  });

  it("does not count one that is gone", async () => {
    const liked = await listed(31683, 5000);
    const deleted = await listed(31683, 6000);
    await getRedis().zadd("trending:music:tracks", 5000, liked, 6000, deleted);
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${deleted}`);
    expect(await browse("?sort=trending")).toMatchObject({ tracks: [{ id: liked }], engaged: 1 });
  });
});
