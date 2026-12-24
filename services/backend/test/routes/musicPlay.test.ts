/**
 * POST /music/play: what counts as a play. The number feeds the trending list
 * and the artist's insights, so one listener can add only so much to it, and a
 * track the listener may not hear is never counted.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { JAYDEE, LUNA, MARCUS, SAGE } from "../helpers/testUsers.js";
import {
  deleteRelayEventsBySlugPrefix,
  ensureRelayEventsTable,
  insertMusicEvent,
  type MusicEventOpts,
} from "../helpers/relayEvents.js";
import { db } from "../../src/db/connection.js";
import { getRedis } from "../../src/lib/redis.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { MAX_DAILY_PLAYS, MAX_DAILY_PLAYS_PER_TRACK } from "../../src/services/musicService.js";

const PREFIX = "play-";
const SPACE = "play-space";

let server: FastifyInstance;

const address = (slug: string) => `31683:${LUNA.pubkey}:${slug}`;

async function track(slug: string, opts: Partial<MusicEventOpts> = {}): Promise<string> {
  await insertMusicEvent({ kind: 31683, pubkey: LUNA.pubkey, slug, ...opts });
  return address(slug);
}

async function play(trackId: string, listener = MARCUS): Promise<boolean> {
  const res = await server.inject({
    method: "POST",
    url: "/music/play",
    headers: { "x-auth-pubkey": listener.pubkey },
    payload: { trackId },
  });
  expect(res.statusCode, res.payload).toBe(200);
  return res.json().data.recorded;
}

/** A play that is not held back by the 30 seconds between two reports. */
async function laterPlay(trackId: string, listener = MARCUS): Promise<boolean> {
  await getRedis().del(`played:${listener.pubkey}:${trackId}`);
  return play(trackId, listener);
}

const counted = async (trackId: string) => Number((await getRedis().get(`play_count:${trackId}`)) ?? 0);

/** ioredis-mock has no HyperLogLog commands: a set stands in for one. */
function standInForHyperLogLog(): void {
  const redis = getRedis();
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = ((...args: Parameters<typeof pipeline>) => {
    const batch = pipeline(...args);
    batch.pfadd = ((key: string, member: string) => batch.sadd(key, member)) as typeof batch.pfadd;
    return batch;
  }) as typeof redis.pipeline;
}

beforeAll(async () => {
  standInForHyperLogLog();
  server = await buildTestServer();
  await ensureRelayEventsTable();
  await deleteRelayEventsBySlugPrefix(PREFIX);
});

beforeEach(async () => {
  await getRedis().flushall();
  await db.insert(spaces).values({ id: SPACE, name: "Play", hostRelay: "ws://localhost:7777", creatorPubkey: LUNA.pubkey, createdAt: 1 });
  await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: SAGE.pubkey });
});

afterAll(async () => {
  await deleteRelayEventsBySlugPrefix(PREFIX);
  await db.execute(sql`DELETE FROM relay.events WHERE pubkey = ${LUNA.pubkey} AND d_tag = ''`);
  await closeTestServer();
});

describe("which plays count", () => {
  it("counts a public track once per 30 seconds and listener", async () => {
    const id = await track(`${PREFIX}public`);
    expect(await play(id)).toBe(true);
    expect(await play(id)).toBe(false);
    expect(await play(id, SAGE)).toBe(true);
    expect(await counted(id)).toBe(2);
    expect(await getRedis().scard(`unique_listeners:${id}`)).toBe(2);
  });

  it("counts a track published with an empty d tag", async () => {
    const id = await track("");
    expect(await play(id)).toBe(true);
  });

  it("counts a private track only for the people it is shared with", async () => {
    const id = await track(`${PREFIX}private`, {
      visibility: "private",
      pTags: [["p", SAGE.pubkey, "", "collaborator"]],
    });
    expect(await play(id, MARCUS)).toBe(false);
    expect(await counted(id)).toBe(0);
    expect(await play(id, SAGE)).toBe(true);
    expect(await play(id, LUNA)).toBe(true);
    expect(await counted(id)).toBe(2);
  });

  it("counts a space track only for the space's members", async () => {
    const id = await track(`${PREFIX}space`, { hTag: SPACE });
    expect(await play(id, JAYDEE)).toBe(false);
    expect(await play(id, SAGE)).toBe(true);
    expect(await counted(id)).toBe(1);
  });

  it("answers a hidden track like one that doesn't exist", async () => {
    const hidden = await track(`${PREFIX}hidden`, { visibility: "private" });
    const report = (trackId: string) =>
      server.inject({
        method: "POST",
        url: "/music/play",
        headers: { "x-auth-pubkey": MARCUS.pubkey },
        payload: { trackId },
      });
    const [forHidden, forMissing] = [await report(hidden), await report(address(`${PREFIX}missing`))];
    expect(forHidden.statusCode).toBe(forMissing.statusCode);
    expect(forHidden.json()).toEqual(forMissing.json());
    expect(await getRedis().keys("play*")).toEqual([]);
  });
});

describe("how many plays count per day", () => {
  it("stops one listener at the daily ceiling of a track, in Redis and in the insights", async () => {
    const id = await track(`${PREFIX}loop`);
    for (let i = 0; i < MAX_DAILY_PLAYS_PER_TRACK; i++) expect(await laterPlay(id), `play ${i + 1}`).toBe(true);
    for (let i = 0; i < 5; i++) expect(await laterPlay(id)).toBe(false);
    expect(await counted(id)).toBe(MAX_DAILY_PLAYS_PER_TRACK);

    // Written to Postgres after the answer.
    await vi.waitFor(async () => {
      const [row] = (await db.execute(
        sql`SELECT (SELECT SUM(play_count) FROM app.music_play_daily WHERE addressable_id = ${id})::int AS daily,
                   (SELECT play_count FROM app.music_play_listeners WHERE addressable_id = ${id})::int AS listener`,
      )) as unknown as { daily: number; listener: number }[];
      expect(row).toEqual({ daily: MAX_DAILY_PLAYS_PER_TRACK, listener: MAX_DAILY_PLAYS_PER_TRACK });
    });

    // Somebody else, and another track, are not affected.
    expect(await laterPlay(id, SAGE)).toBe(true);
    expect(await laterPlay(await track(`${PREFIX}other`))).toBe(true);
  });

  it("stops one listener at the daily total, whatever the tracks", async () => {
    const [a, b] = [await track(`${PREFIX}total-a`), await track(`${PREFIX}total-b`)];
    await getRedis().hset(`plays_today:${MARCUS.pubkey}`, "total", String(MAX_DAILY_PLAYS - 1));
    expect(await play(a)).toBe(true);
    expect(await play(b)).toBe(false);
    expect(await counted(b)).toBe(0);
  });

  it("does not charge a song on repeat to the daily total", async () => {
    const id = await track(`${PREFIX}repeat`);
    for (let i = 0; i < MAX_DAILY_PLAYS_PER_TRACK + 5; i++) await laterPlay(id);
    expect(await getRedis().hget(`plays_today:${MARCUS.pubkey}`, "total")).toBe(String(MAX_DAILY_PLAYS_PER_TRACK));
  });

  it("starts again at midnight UTC", async () => {
    await play(await track(`${PREFIX}midnight`));
    const left = await getRedis().ttl(`plays_today:${MARCUS.pubkey}`);
    const untilMidnight = 86_400 - (Math.floor(Date.now() / 1000) % 86_400);
    expect(Math.abs(left - untilMidnight)).toBeLessThanOrEqual(2);
  });
});
