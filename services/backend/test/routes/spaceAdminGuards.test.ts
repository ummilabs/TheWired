/**
 * PATCH /spaces/:id, the member-role hierarchy mirrored on remove,
 * the creator as the top of the hierarchy, and the space-config-changed
 * nudge each admin write queues.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, and } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, ZARA } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { spaceMembers, memberRoles, spaceFeedSources } from "../../src/db/schema/members.js";
import { bans } from "../../src/db/schema/moderation.js";
import { spaceRoles } from "../../src/db/schema/permissions.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { config } from "../../src/config.js";
import {
  flushSpaceSignal,
  resetSpaceSignalForTests,
  setSpaceSignalPublisherForTests,
  type SpaceSignalEvent,
} from "../../src/services/spaceSignalService.js";

let server: FastifyInstance;
const SPACE_ID = "admin-guard-space";

beforeAll(async () => {
  server = await buildTestServer();
});

afterAll(async () => {
  await closeTestServer();
});

let published: SpaceSignalEvent[];
let restorePublisher: () => void;
let savedKey: string;

beforeEach(() => {
  published = [];
  restorePublisher = setSpaceSignalPublisherForTests(async (ev) => {
    published.push(ev);
  });
  savedKey = config.ingestSecretKey;
  config.ingestSecretKey = "7".repeat(64);
  resetSpaceSignalForTests();
});

afterEach(() => {
  restorePublisher();
  config.ingestSecretKey = savedKey;
  resetSpaceSignalForTests();
});

/** LUNA creates the space (creator + Admin). */
async function seedSpace(id = SPACE_ID) {
  const res = await server.inject({
    method: "POST",
    url: "/spaces",
    headers: { "x-auth-pubkey": LUNA.pubkey },
    payload: { id, name: "Guarded", hostRelay: "wss://relay.test.com", mode: "read-write" },
  });
  expect(res.statusCode).toBe(200);
}

async function roles(id = SPACE_ID) {
  const res = await server.inject({ method: "GET", url: `/spaces/${id}/roles` });
  return res.json().data as Array<{ id: string; name: string; position: number; isAdmin: boolean; isDefault: boolean }>;
}

/** Add a member straight into the tables (test spaces are unlisted, so the
 *  public join route 403s) with the given role. */
async function addMember(pubkey: string, roleId: string, id = SPACE_ID) {
  await db.insert(spaceMembers).values({ spaceId: id, pubkey }).onConflictDoNothing();
  await db.insert(memberRoles).values({ spaceId: id, pubkey, roleId }).onConflictDoNothing();
}

/** Everything announced so far, each change once: on a slow machine the signal's
 *  window can end between two requests, and then it takes two events. How a burst
 *  becomes one event is tested in spaceSignal.test.ts. */
async function whats(spaceId = SPACE_ID): Promise<string[]> {
  await flushSpaceSignal(spaceId);
  return [...new Set(published.flatMap((ev) => ev.tags.filter((t) => t[0] === "what").map((t) => t[1])))];
}

describe("PATCH /spaces/:id", () => {
  it("401s anonymously, 404s an unknown space", async () => {
    await seedSpace();
    const anon = await server.inject({ method: "PATCH", url: `/spaces/${SPACE_ID}`, payload: { name: "x" } });
    expect(anon.statusCode).toBe(401);
    const missing = await server.inject({
      method: "PATCH",
      url: "/spaces/nope",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { name: "x" },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("lets the creator rename, describe and clear the picture, returning the GET shape, and queues a meta nudge", async () => {
    await seedSpace();
    const res = await server.inject({
      method: "PATCH",
      url: `/spaces/${SPACE_ID}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { name: "Renamed", about: "  late nights  ", picture: null },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json().data;
    expect(body.id).toBe(SPACE_ID);
    expect(body.name).toBe("Renamed");
    expect(body.about).toBe("late nights");
    expect(body.picture).toBeNull();
    expect(Array.isArray(body.tags)).toBe(true);

    const get = await server.inject({ method: "GET", url: `/spaces/${SPACE_ID}` });
    expect(get.json().data.name).toBe("Renamed");
    expect(await whats()).toEqual(["meta"]);
  });

  it("refuses a plain member (no MANAGE_SPACE) and an empty patch", async () => {
    await seedSpace();
    const member = (await roles()).find((r) => r.isDefault)!;
    await addMember(MARCUS.pubkey, member.id);
    const forbidden = await server.inject({
      method: "PATCH",
      url: `/spaces/${SPACE_ID}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { name: "hijack" },
    });
    expect(forbidden.statusCode).toBe(403);
    const empty = await server.inject({
      method: "PATCH",
      url: `/spaces/${SPACE_ID}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
    expect(await whats()).toEqual([]);
  });

  it("lets a non-creator Admin edit too (admin bypass), unchanged fields stay", async () => {
    await seedSpace();
    const admin = (await roles()).find((r) => r.isAdmin)!;
    await addMember(MARCUS.pubkey, admin.id);
    const res = await server.inject({
      method: "PATCH",
      url: `/spaces/${SPACE_ID}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { about: "by an admin" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.name).toBe("Guarded");
    expect(res.json().data.about).toBe("by an admin");
  });
});

describe("member-role hierarchy", () => {
  it("an Admin assigns and removes roles below Admin, never Admin itself; the creator can", async () => {
    await seedSpace();
    const all = await roles();
    const admin = all.find((r) => r.isAdmin)!;
    const member = all.find((r) => r.isDefault)!;
    await addMember(MARCUS.pubkey, admin.id);
    await addMember(ZARA.pubkey, member.id);

    // Admin → Member role on ZARA: fine (position 1 > 0).
    const assignOk = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/members/${ZARA.pubkey}/roles`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { roleId: member.id },
    });
    expect(assignOk.statusCode).toBe(200);

    // Admin → Admin role on ZARA: refused (equal rank).
    const assignAdmin = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/members/${ZARA.pubkey}/roles`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { roleId: admin.id },
    });
    expect(assignAdmin.statusCode).toBe(403);

    // Creator → Admin role on ZARA: allowed.
    const creatorAssign = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/members/${ZARA.pubkey}/roles`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { roleId: admin.id },
    });
    expect(creatorAssign.statusCode).toBe(200);

    // Admin MARCUS cannot strip Admin from ZARA (equal rank)…
    const peerDemote = await server.inject({
      method: "DELETE",
      url: `/spaces/${SPACE_ID}/members/${ZARA.pubkey}/roles/${admin.id}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
    });
    expect(peerDemote.statusCode).toBe(403);
    // …nor touch the creator's roles at all.
    const demoteOwner = await server.inject({
      method: "DELETE",
      url: `/spaces/${SPACE_ID}/members/${LUNA.pubkey}/roles/${admin.id}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
    });
    expect(demoteOwner.statusCode).toBe(403);
    // …but can remove the Member role from ZARA.
    const stripMember = await server.inject({
      method: "DELETE",
      url: `/spaces/${SPACE_ID}/members/${ZARA.pubkey}/roles/${member.id}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
    });
    expect(stripMember.statusCode).toBe(200);
    // The creator demotes ZARA from Admin.
    const creatorDemote = await server.inject({
      method: "DELETE",
      url: `/spaces/${SPACE_ID}/members/${ZARA.pubkey}/roles/${admin.id}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(creatorDemote.statusCode).toBe(200);

    const left = await db
      .select()
      .from(memberRoles)
      .where(and(eq(memberRoles.spaceId, SPACE_ID), eq(memberRoles.pubkey, ZARA.pubkey)));
    expect(left).toHaveLength(0);
    // Requests slower than the coalescing window send the same nudge again.
    expect(new Set(await whats())).toEqual(new Set(["members"]));
  });

  it("404s a role id from another space on assign and remove (no cross-space admin grant)", async () => {
    await seedSpace();
    await seedSpace("other-space");
    const foreignAdmin = (await roles("other-space")).find((r) => r.isAdmin)!;
    const member = (await roles()).find((r) => r.isDefault)!;
    await addMember(ZARA.pubkey, member.id);
    const assign = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/members/${ZARA.pubkey}/roles`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { roleId: foreignAdmin.id },
    });
    expect(assign.statusCode).toBe(404);
    const remove = await server.inject({
      method: "DELETE",
      url: `/spaces/${SPACE_ID}/members/${ZARA.pubkey}/roles/${foreignAdmin.id}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(remove.statusCode).toBe(404);
    const rows = await db.select().from(spaceRoles).where(eq(spaceRoles.id, foreignAdmin.id));
    expect(rows).toHaveLength(1);
  });
});

describe("moderation hierarchy with the creator at the top", () => {
  it("nobody kicks the creator; the creator kicks an admin; an admin can't kick a peer admin", async () => {
    await seedSpace();
    const admin = (await roles()).find((r) => r.isAdmin)!;
    await addMember(MARCUS.pubkey, admin.id);
    await addMember(ZARA.pubkey, admin.id);

    const kickOwner = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/moderation/kick/${LUNA.pubkey}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
    });
    expect(kickOwner.statusCode).toBe(403);
    expect(kickOwner.json().error).toMatch(/creator/i);

    const peer = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/moderation/kick/${ZARA.pubkey}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
    });
    expect(peer.statusCode).toBe(403);

    const creatorKick = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/moderation/kick/${ZARA.pubkey}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(creatorKick.statusCode).toBe(200);
    const left = await db
      .select()
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, SPACE_ID), eq(spaceMembers.pubkey, ZARA.pubkey)));
    expect(left).toHaveLength(0);
    // The roster changed, and so did the space's moderation log.
    expect(await whats()).toEqual(["members", "moderation"]);
  });

  it("channel and role writes queue their own nudges", async () => {
    await seedSpace();
    const created = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/channels`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { type: "chat", label: "#ops" },
    });
    expect(created.statusCode).toBe(200);
    const del = await server.inject({
      method: "DELETE",
      url: `/spaces/${SPACE_ID}/channels/${created.json().data.id}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(del.statusCode).toBe(200);
    const role = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE_ID}/roles`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { name: "crew", permissions: ["SEND_MESSAGES"] },
    });
    expect(role.statusCode).toBe(200);
    expect(await whats()).toEqual(["channels", "roles"]);
  });
});

describe("feed sources", () => {
  const SOURCE = "a".repeat(64);
  const OTHER = "b".repeat(64);
  const url = (id = SPACE_ID) => `/spaces/${id}/feed-sources`;
  const list = async () => (await server.inject({ method: "GET", url: url() })).json().data as string[];

  it("401s anonymously and 404s an unknown space", async () => {
    await seedSpace();
    const anon = await server.inject({ method: "POST", url: url(), payload: { pubkeys: [SOURCE] } });
    expect(anon.statusCode).toBe(401);
    const anonDel = await server.inject({ method: "DELETE", url: `${url()}/${SOURCE}` });
    expect(anonDel.statusCode).toBe(401);
    const missing = await server.inject({
      method: "POST",
      url: url("nope"),
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { pubkeys: [SOURCE] },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("lets the creator add (deduped) and remove, queueing a feed nudge each time", async () => {
    await seedSpace();
    const add = await server.inject({
      method: "POST",
      url: url(),
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { pubkeys: [SOURCE, SOURCE, OTHER] },
    });
    expect(add.statusCode).toBe(200);
    expect([...add.json().data].sort()).toEqual([SOURCE, OTHER]);
    expect(await whats()).toEqual(["feed"]);

    published = [];
    const del = await server.inject({
      method: "DELETE",
      url: `${url()}/${SOURCE}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(del.statusCode).toBe(200);
    expect(await list()).toEqual([OTHER]);
    expect(await whats()).toEqual(["feed"]);
  });

  it("holds at most 500 per space; one already on the list needs no room", async () => {
    await seedSpace();
    const key = (n: number) => n.toString(16).padStart(64, "0");
    await db
      .insert(spaceFeedSources)
      .values(Array.from({ length: 499 }, (_, n) => ({ spaceId: SPACE_ID, pubkey: key(n) })));
    const add = async (pubkeys: string[]) =>
      server.inject({ method: "POST", url: url(), headers: { "x-auth-pubkey": LUNA.pubkey }, payload: { pubkeys } });

    const over = await add([SOURCE, OTHER]);
    expect(over.statusCode).toBe(400);
    expect(over.json().code).toBe("FEED_SOURCE_LIMIT");
    expect(await list()).toHaveLength(499);

    expect((await add([SOURCE])).json().data).toHaveLength(500);
    expect((await add([SOURCE, key(0)])).statusCode).toBe(200);
    expect((await add([OTHER])).statusCode).toBe(400);
    expect(await list()).toHaveLength(500);
  });

  it("lets a non-creator Admin manage the list (it used to 403 every admin but the creator)", async () => {
    await seedSpace();
    const admin = (await roles()).find((r) => r.isAdmin)!;
    await addMember(MARCUS.pubkey, admin.id);
    const add = await server.inject({
      method: "POST",
      url: url(),
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { pubkeys: [SOURCE] },
    });
    expect(add.statusCode).toBe(200);
    expect(await list()).toEqual([SOURCE]);
    const del = await server.inject({
      method: "DELETE",
      url: `${url()}/${SOURCE}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
    });
    expect(del.statusCode).toBe(200);
    expect(await list()).toEqual([]);
  });

  it("refuses a plain member both ways and leaves the list and the relay alone", async () => {
    await seedSpace();
    await server.inject({
      method: "POST",
      url: url(),
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { pubkeys: [SOURCE] },
    });
    await whats();
    published = [];
    const member = (await roles()).find((r) => r.isDefault)!;
    await addMember(MARCUS.pubkey, member.id);
    const add = await server.inject({
      method: "POST",
      url: url(),
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { pubkeys: [OTHER] },
    });
    expect(add.statusCode).toBe(403);
    expect(add.json().error).toBe("Missing MANAGE_SPACE permission");
    const del = await server.inject({
      method: "DELETE",
      url: `${url()}/${SOURCE}`,
      headers: { "x-auth-pubkey": MARCUS.pubkey },
    });
    expect(del.statusCode).toBe(403);
    // A stranger (not even a member) is refused the same way.
    const stranger = await server.inject({
      method: "POST",
      url: url(),
      headers: { "x-auth-pubkey": ZARA.pubkey },
      payload: { pubkeys: [OTHER] },
    });
    expect(stranger.statusCode).toBe(403);
    expect(await list()).toEqual([SOURCE]);
    expect(await whats()).toEqual([]);
  });

  it("removing a pubkey that isn't a source succeeds without a nudge", async () => {
    await seedSpace();
    const del = await server.inject({
      method: "DELETE",
      url: `${url()}/${OTHER}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(del.statusCode).toBe(200);
    expect(await whats()).toEqual([]);
  });

  describe("and a ban", () => {
    const as = (who: { pubkey: string }) => ({ "x-auth-pubkey": who.pubkey });
    const add = (...pubkeys: string[]) =>
      server.inject({ method: "POST", url: url(), headers: as(LUNA), payload: { pubkeys } });
    const ban = (pubkey: string, body: object = {}) =>
      server.inject({
        method: "POST",
        url: `/spaces/${SPACE_ID}/moderation/bans`,
        headers: as(LUNA),
        payload: { pubkey, ...body },
      });
    const unban = (pubkey: string) =>
      server.inject({ method: "DELETE", url: `/spaces/${SPACE_ID}/moderation/bans/${pubkey}`, headers: as(LUNA) });

    /** Everywhere an app learns whose posts to show: the list, "my spaces", and the answer to a join. */
    async function shown() {
      const mine = await server.inject({ method: "GET", url: "/spaces/my-spaces", headers: as(LUNA) });
      const join = await server.inject({ method: "POST", url: `/spaces/${SPACE_ID}/members/me`, headers: as(MARCUS) });
      expect([mine.statusCode, join.statusCode]).toEqual([200, 200]);
      return [await list(), mine.json().data[0].feedPubkeys, join.json().data.feedPubkeys].map((l) => [...l].sort());
    }
    const everywhere = (...pubkeys: string[]) => [pubkeys, pubkeys, pubkeys];

    beforeEach(async () => {
      await seedSpace();
      await db.update(spaces).set({ mode: "read", listed: true }).where(eq(spaces.id, SPACE_ID));
      expect((await add(SOURCE, OTHER)).statusCode).toBe(200);
      await whats();
      published = [];
    });

    it("leaves the person out of the feed until it is lifted", async () => {
      expect(await shown()).toEqual(everywhere(SOURCE, OTHER));
      expect((await ban(SOURCE)).statusCode).toBe(200);
      expect(await shown()).toEqual(everywhere(OTHER));
      expect((await unban(SOURCE)).statusCode).toBe(200);
      expect(await shown()).toEqual(everywhere(SOURCE, OTHER));
    });

    it("for a time leaves them out for that time", async () => {
      expect((await ban(SOURCE, { durationSeconds: 600 })).statusCode).toBe(200);
      expect(await shown()).toEqual(everywhere(OTHER));
      await db.update(bans).set({ expiresAt: Math.floor(Date.now() / 1000) - 1 }).where(eq(bans.pubkey, SOURCE));
      expect(await shown()).toEqual(everywhere(SOURCE, OTHER));
    });

    it("in another space changes nothing here", async () => {
      await seedSpace("admin-guard-other");
      const other = await server.inject({
        method: "POST",
        url: "/spaces/admin-guard-other/moderation/bans",
        headers: as(LUNA),
        payload: { pubkey: SOURCE },
      });
      expect(other.statusCode).toBe(200);
      expect(await list()).toEqual([SOURCE, OTHER]);
    });

    it("tells open apps that the feed changed, and only when it did", async () => {
      await ban(SOURCE);
      expect(await whats()).toEqual(["members", "moderation", "feed"]);
      published = [];
      await unban(SOURCE);
      expect(await whats()).toEqual(["moderation", "feed"]);
      published = [];
      await ban(ZARA.pubkey);
      expect(await whats()).toEqual(["members", "moderation"]);
      published = [];
      await unban(ZARA.pubkey);
      expect(await whats()).toEqual(["moderation"]);
    });

    it("keeps them from being added, and says why", async () => {
      await ban(ZARA.pubkey);
      await whats();
      published = [];
      const res = await add(ZARA.pubkey);
      expect([res.statusCode, res.json().code]).toEqual([409, "TARGET_BANNED"]);
      expect(await list()).toEqual([SOURCE, OTHER]);
      expect(await whats()).toEqual([]);
      // Nor along with someone who may be: all of them or none.
      expect((await add("c".repeat(64), ZARA.pubkey)).statusCode).toBe(409);
      expect(await list()).toEqual([SOURCE, OTHER]);
      await unban(ZARA.pubkey);
      expect((await add(ZARA.pubkey)).statusCode).toBe(200);
    });
  });
});
