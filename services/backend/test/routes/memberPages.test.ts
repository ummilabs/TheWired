import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, JAYDEE } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { memberRoles, spaceMembers } from "../../src/db/schema/members.js";
import { bans } from "../../src/db/schema/moderation.js";
import { spaceRoles } from "../../src/db/schema/permissions.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { PROFILE_JOIN_CAP } from "../../src/services/profileCacheService.js";
import { config } from "../../src/config.js";

let server: FastifyInstance;
const SPACE = "paged-space";

type Row = { pubkey: string; roles: { id: string; position: number }[]; joinedAt: number; profile: { name: string } | null };
type Answer = { data: Row[]; meta?: { nextCursor: string | null } };

/** A stand-in pubkey: 64 hex digits that end in the number. */
const person = (n: number) => n.toString(16).padStart(64, "0");
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000);

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

async function get(query = ""): Promise<Answer> {
  const res = await server.inject({ method: "GET", url: `/spaces/${SPACE}/member-roles${query}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

/** Every page in turn, with whatever happens between two of them. */
async function readPages(limit: number, between?: (soFar: Row[]) => Promise<void>): Promise<Row[][]> {
  const pages: Row[][] = [];
  let cursor: string | null = null;
  do {
    const answer: Answer = await get(`?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
    pages.push(answer.data);
    cursor = answer.meta!.nextCursor;
    if (cursor) await between?.(pages.flat());
  } while (cursor);
  return pages;
}

beforeEach(async () => {
  await db.insert(spaces).values({
    id: SPACE,
    name: "Paged",
    hostRelay: "wss://relay.test.com",
    creatorPubkey: LUNA.pubkey,
    listed: true,
    createdAt: 1_700_000_000,
  });
  await db.insert(spaceRoles).values([
    { id: "admin", spaceId: SPACE, name: "Admin", position: 0, isAdmin: true },
    { id: "mod", spaceId: SPACE, name: "Mod", position: 1 },
    { id: "member", spaceId: SPACE, name: "Member", position: 2, isDefault: true },
  ]);
});

/** Eleven members. Joining order runs against the pubkeys' order. */
async function seedRoster() {
  await db.insert(spaceMembers).values([
    ...Array.from({ length: 8 }, (_, i) => ({ spaceId: SPACE, pubkey: person(i + 1), joinedAt: at(100 - i) })),
    // Joined last and holds no role row, like the creator of an older space.
    { spaceId: SPACE, pubkey: LUNA.pubkey, joinedAt: at(500) },
    { spaceId: SPACE, pubkey: person(20), joinedAt: at(50) },
    { spaceId: SPACE, pubkey: person(21), joinedAt: at(50) },
  ]);
  await db.insert(memberRoles).values([
    ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({ spaceId: SPACE, pubkey: person(n), roleId: "member" })),
    { spaceId: SPACE, pubkey: person(2), roleId: "mod" },
    { spaceId: SPACE, pubkey: person(6), roleId: "mod" },
    { spaceId: SPACE, pubkey: person(5), roleId: "admin" },
  ]);
}
const IN_ORDER = [
  person(5), LUNA.pubkey, // admins, the creator among them
  person(6), person(2), // mods, whoever joined first
  person(20), person(21), // the same moment: by pubkey
  person(8), // no role: ranks with the default role
  person(7), person(4), person(3), person(1),
];

describe("GET /spaces/:spaceId/member-roles, in pages", () => {
  it.each([1, 3, 4, 11, 50])("%i at a time: everyone once, highest role first", async (limit) => {
    await seedRoster();
    const pages = await readPages(limit);
    expect(pages.flat().map((m) => m.pubkey)).toEqual(IN_ORDER);
    expect(pages.map((p) => p.length).slice(0, -1).every((n) => n === limit)).toBe(true);
    expect(pages).toHaveLength(Math.ceil(IN_ORDER.length / limit));
  });

  it("sends the same rows as the whole roster, each member's highest role first", async () => {
    await seedRoster();
    await db
      .update(spaceMembers)
      .set({ joinedAt: sql`'2026-01-01 00:00:00.123999'` })
      .where(eq(spaceMembers.pubkey, person(3)));
    await db.insert(cachedProfiles).values({ pubkey: person(4), name: "four", fetchedAt: Date.now() });

    const paged = (await readPages(4)).flat();
    expect(paged.find((m) => m.pubkey === person(5))!.roles.map((r) => r.id)).toEqual(["admin", "member"]);
    const byPubkey = (a: Row, b: Row) => a.pubkey.localeCompare(b.pubkey);
    const whole = (await get()).data.map((m) => ({ ...m, roles: m.roles.sort((a, b) => a.position - b.position) }));
    expect(paged.sort(byPubkey)).toEqual(whole.sort(byPubkey));
  });

  it("goes on where it was when the last one sent has left, or someone joined", async () => {
    await seedRoster();
    const pages = await readPages(4, async (soFar) => {
      if (soFar.length !== 4) return;
      await db
        .delete(spaceMembers)
        .where(and(eq(spaceMembers.spaceId, SPACE), eq(spaceMembers.pubkey, soFar[3].pubkey)));
      await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: person(30), joinedAt: at(900) });
    });
    expect(pages.flat().map((m) => m.pubkey)).toEqual([...IN_ORDER, person(30)]);
  });

  it("sends the profile with every row, past the ones the whole roster carries too", async () => {
    const count = PROFILE_JOIN_CAP + 5;
    await db.insert(spaceMembers).values(
      Array.from({ length: count }, (_, i) => ({ spaceId: SPACE, pubkey: person(i + 1), joinedAt: at(i) })),
    );
    await db.insert(cachedProfiles).values(
      Array.from({ length: count }, (_, i) => ({ pubkey: person(i + 1), name: `user-${i}`, fetchedAt: Date.now() })),
    );
    const pages = await readPages(PROFILE_JOIN_CAP);
    expect(pages.map((p) => p.length)).toEqual([PROFILE_JOIN_CAP, 5]);
    expect(pages.flat().map((m) => m.profile?.name)).toEqual(Array.from({ length: count }, (_, i) => `user-${i}`));
  });

  it("answers a request without a limit as before: everyone, and no cursor", async () => {
    await seedRoster();
    const answer = await get();
    expect(Object.keys(answer)).toEqual(["data"]);
    expect(answer.data.map((m) => m.pubkey).sort()).toEqual([...IN_ORDER].sort());
  });

  it("leaves out whoever is banned though their row is still there, until the ban runs out", async () => {
    await seedRoster();
    const nowSeconds = Math.floor(Date.now() / 1000);
    await db.insert(bans).values(
      [[person(2), null], [person(4), nowSeconds + 600], [person(7), nowSeconds - 1]].map(([pubkey, expiresAt], i) => ({
        id: `ban${i}`,
        spaceId: SPACE,
        pubkey: pubkey as string,
        bannedBy: LUNA.pubkey,
        expiresAt: expiresAt as number | null,
      })),
    );
    const left = IN_ORDER.filter((pk) => pk !== person(2) && pk !== person(4));
    for (const limit of [3, 50]) expect((await readPages(limit)).flat().map((m) => m.pubkey)).toEqual(left);
    expect((await get()).data.map((m) => m.pubkey).sort()).toEqual([...left].sort());
  });

  it("takes a cursor alone, and an empty space", async () => {
    expect(await get("?limit=5")).toEqual({ data: [], meta: { nextCursor: null } });
    await seedRoster();
    const { meta } = await get("?limit=9");
    const rest = await get(`?cursor=${meta!.nextCursor}`);
    expect(rest.data.map((m) => m.pubkey)).toEqual(IN_ORDER.slice(9));
  });

  it("refuses a page too long and a cursor it did not give out", async () => {
    await seedRoster();
    for (const query of [
      "limit=0",
      `limit=${PROFILE_JOIN_CAP + 1}`,
      "limit=5&cursor=",
      "limit=5&cursor=nonsense",
      `limit=5&cursor=1.2.${"z".repeat(64)}`,
      `limit=5&cursor=1.${"9".repeat(40)}.${person(1)}`,
    ]) {
      const res = await server.inject({ method: "GET", url: `/spaces/${SPACE}/member-roles?${query}` });
      expect(res.statusCode, query).toBe(400);
    }
    // The largest numbers it reads are only a place after everybody.
    const far = await get(`?limit=5&cursor=${"9".repeat(10)}.${"9".repeat(16)}.${"f".repeat(64)}`);
    expect(far.data).toEqual([]);
  });

  it("is for the same people as the whole roster", async () => {
    await seedRoster();
    await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: MARCUS.pubkey });
    await db.update(spaces).set({ listed: false }).where(eq(spaces.id, SPACE));
    const saved = config.spaceReadGate;
    config.spaceReadGate = "enforce";
    try {
      const ask = (pubkey?: string) =>
        server.inject({
          method: "GET",
          url: `/spaces/${SPACE}/member-roles?limit=5`,
          headers: pubkey ? { "x-auth-pubkey": pubkey } : {},
        });
      expect((await ask()).statusCode).toBe(404);
      expect((await ask(JAYDEE.pubkey)).statusCode).toBe(404);
      expect((await ask(MARCUS.pubkey)).statusCode).toBe(200);
    } finally {
      config.spaceReadGate = saved;
    }
  });
});

describe("GET /spaces/:id", () => {
  it("carries the roles, in their order and with their permissions", async () => {
    const [detail, roles] = await Promise.all(
      ["", "/roles"].map(async (path) => (await server.inject({ method: "GET", url: `/spaces/${SPACE}${path}` })).json()),
    );
    expect(detail.data.roles.map((r: { id: string }) => r.id)).toEqual(["admin", "mod", "member"]);
    expect(detail.data.roles).toEqual(roles.data);
  });
});
