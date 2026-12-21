/**
 * Private channels: the channel permission order (an allow on a role beats an
 * @everyone deny and another role's deny) and VIEW_CHANNEL enforced on every
 * backend path that hands out channels. Contract: docs/CHANNEL_LAYOUT.md
 * § Permissions; code: src/services/channelAccess.ts.
 *
 * The harness TRUNCATEs app.* before every `it`. Needs Postgres (pnpm dev:infra).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, ZARA, DECKARD, type TestUser } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { spaceMembers, memberRoles } from "../../src/db/schema/members.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceRoles, rolePermissions, channelOverrides, categoryOverrides } from "../../src/db/schema/permissions.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { blobs, blobOwners } from "../../src/db/schema/blobs.js";
import { config } from "../../src/config.js";
import { clearBlobAccessCache } from "../../src/services/blobAccess.js";
import { clearBlobReadAccessCaches } from "../../src/services/blobReadAccess.js";
import { ensureRelayEventsTable, insertMusicEvent, deleteRelayEventsBySlugPrefix } from "../helpers/relayEvents.js";
import { permissionService } from "../../src/services/permissionService.js";
import { mayViewEvent, resolveChannelPermission } from "../../src/services/channelAccess.js";

let server: FastifyInstance;

const SPACE = "private-space";

type Channel = { id: string; label: string; type: string; categoryId: string | null };
type Category = { id: string; name: string };
type Layout = { revision: number; categories: Category[]; channels: Channel[] };

const as = (u: TestUser) => ({ "x-auth-pubkey": u.pubkey });

const MUSIC_SLUG = "privch-vault";
const SHA = createHash("sha256").update("private-channels vault track").digest("hex");
const BLOB_DIR = resolve(process.cwd(), config.blobDir);

beforeAll(async () => {
  server = await buildTestServer();
  await ensureRelayEventsTable();
});

afterAll(async () => {
  await deleteRelayEventsBySlugPrefix(MUSIC_SLUG);
  await rm(join(BLOB_DIR, SHA), { force: true }).catch(() => {});
  await closeTestServer();
});

async function createSpace(owner: TestUser) {
  const res = await server.inject({
    method: "POST",
    url: "/spaces",
    headers: as(owner),
    payload: {
      id: SPACE,
      name: "Private space",
      hostRelay: "wss://relay.test.com",
      mode: "read-write",
      channels: [
        { type: "chat", label: "#general" },
        { type: "chat", label: "#staff" },
        { type: "voice", label: "#backroom" },
      ],
    },
  });
  expect(res.statusCode).toBe(200);
}

async function getLayout(user: TestUser | null): Promise<Layout> {
  const res = await server.inject({
    method: "GET",
    url: `/spaces/${SPACE}/channels/layout`,
    headers: user ? as(user) : {},
  });
  expect(res.statusCode).toBe(200);
  return res.json().data;
}

async function listChannels(user: TestUser | null): Promise<Channel[]> {
  const res = await server.inject({
    method: "GET",
    url: `/spaces/${SPACE}/channels`,
    headers: user ? as(user) : {},
  });
  expect(res.statusCode).toBe(200);
  return res.json().data;
}

const labels = (rows: Channel[]) => rows.map((c) => c.label).sort();

async function addRole(name: string, position: number, permissions: string[]) {
  const id = `${SPACE}-${name}`.toLowerCase();
  await db.insert(spaceRoles).values({ id, spaceId: SPACE, name, position, isDefault: false, isAdmin: false });
  if (permissions.length > 0) {
    await db.insert(rolePermissions).values(permissions.map((permission) => ({ roleId: id, permission })));
  }
  return id;
}

async function addMember(user: TestUser, roleIds: string[]) {
  await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: user.pubkey }).onConflictDoNothing();
  for (const roleId of roleIds) {
    await db.insert(memberRoles).values({ spaceId: SPACE, pubkey: user.pubkey, roleId }).onConflictDoNothing();
  }
}

async function override(roleId: string, channelId: string, permission: string, effect: "allow" | "deny") {
  await db.insert(channelOverrides).values({ roleId, channelId, permission, effect });
}

const can = async (user: TestUser, permission: string, channelId?: string) =>
  (await permissionService.check(SPACE, user.pubkey, permission, channelId)).allowed;

/**
 * LUNA owns the space. MARCUS is a plain member. ZARA is a member and a Mod.
 * DECKARD holds only the Mods role (the default role was taken away).
 * #staff: @everyone may not view it, Mods may.
 */
async function setup() {
  await createSpace(LUNA);
  const [member] = await db
    .select()
    .from(spaceRoles)
    .where(and(eq(spaceRoles.spaceId, SPACE), eq(spaceRoles.isDefault, true)));
  const mods = await addRole("Mods", 1, ["VIEW_CHANNEL", "SEND_MESSAGES"]);
  await addMember(MARCUS, [member.id]);
  await addMember(ZARA, [member.id, mods]);
  await addMember(DECKARD, [mods]);
  const all = await listChannels(LUNA);
  const ch = (label: string) => all.find((c) => c.label === label)!;
  const staff = ch("#staff");
  await override(member.id, staff.id, "VIEW_CHANNEL", "deny");
  await override(mods, staff.id, "VIEW_CHANNEL", "allow");
  return { member: member.id, mods, general: ch("#general"), staff, backroom: ch("#backroom") };
}

describe("the permission order", () => {
  it("resolves layer by layer: roles, then @everyone, then base", () => {
    const none = { allow: false, deny: false };
    const allow = { allow: true, deny: false };
    const deny = { allow: false, deny: true };
    const both = { allow: true, deny: true };
    expect(resolveChannelPermission(true, undefined, undefined)).toBe(true);
    expect(resolveChannelPermission(false, undefined, undefined)).toBe(false);
    expect(resolveChannelPermission(true, deny, undefined)).toBe(false);
    expect(resolveChannelPermission(false, allow, undefined)).toBe(true);
    expect(resolveChannelPermission(true, deny, allow)).toBe(true);
    expect(resolveChannelPermission(true, allow, deny)).toBe(false);
    expect(resolveChannelPermission(true, deny, both)).toBe(true);
    expect(resolveChannelPermission(false, none, none)).toBe(false);
  });

  it("an @everyone deny hides a channel from members; a role's allow brings it back", async () => {
    const { staff, general } = await setup();
    expect(await can(MARCUS, "VIEW_CHANNEL", staff.id)).toBe(false);
    expect(await can(ZARA, "VIEW_CHANNEL", staff.id)).toBe(true);
    expect(await can(LUNA, "VIEW_CHANNEL", staff.id)).toBe(true);
    // Not holding the default role doesn't dodge the @everyone layer.
    expect(await can(DECKARD, "VIEW_CHANNEL", staff.id)).toBe(true);
    expect(await can(MARCUS, "VIEW_CHANNEL", general.id)).toBe(true);
  });

  it("the @everyone deny applies to someone who no longer holds the default role", async () => {
    const { staff } = await setup();
    const other = await addRole("Other", 2, ["VIEW_CHANNEL", "SEND_MESSAGES"]);
    // MARCUS loses the default role and gets a role that grants VIEW_CHANNEL.
    await db.delete(memberRoles).where(eq(memberRoles.pubkey, MARCUS.pubkey));
    await addMember(MARCUS, [other]);
    expect(await can(MARCUS, "VIEW_CHANNEL", staff.id)).toBe(false);
  });

  it("one role's allow beats another role's deny", async () => {
    const { general } = await setup();
    const vip = await addRole("VIP", 2, []);
    const quiet = await addRole("Quiet", 3, []);
    await addMember(MARCUS, [vip, quiet]);
    await override(quiet, general.id, "SEND_MESSAGES", "deny");
    await override(vip, general.id, "SEND_MESSAGES", "allow");
    expect(await can(MARCUS, "SEND_MESSAGES", general.id)).toBe(true);
  });

  it("a role's deny beats an @everyone allow", async () => {
    const { member, general } = await setup();
    const quiet = await addRole("Quiet", 2, []);
    await addMember(MARCUS, [quiet]);
    await override(member, general.id, "SEND_MESSAGES", "allow");
    await override(quiet, general.id, "SEND_MESSAGES", "deny");
    expect(await can(MARCUS, "SEND_MESSAGES", general.id)).toBe(false);
    expect(await can(ZARA, "SEND_MESSAGES", general.id)).toBe(true);
  });

  it("taking the default role away doesn't hide channels by itself", async () => {
    const { general } = await setup();
    const bare = await addRole("Bare", 2, []);
    await db.delete(memberRoles).where(eq(memberRoles.pubkey, MARCUS.pubkey));
    await addMember(MARCUS, [bare]);
    expect(await can(MARCUS, "VIEW_CHANNEL", general.id)).toBe(true);
    expect(labels(await listChannels(MARCUS))).toEqual(["#backroom", "#general"]);
  });
  it("only channel overrides hide a channel: a default role without VIEW_CHANNEL blanks nothing", async () => {
    const { member, staff, general } = await setup();
    await db.delete(rolePermissions).where(eq(rolePermissions.roleId, member));
    expect(await can(MARCUS, "VIEW_CHANNEL", general.id)).toBe(true);
    expect(await can(MARCUS, "VIEW_CHANNEL", staff.id)).toBe(false);
    expect(labels(await listChannels(MARCUS))).toEqual(["#backroom", "#general"]);
  });
});

describe("channel lists", () => {
  it("GET /channels and /layout leave out what the reader may not view", async () => {
    await setup();
    expect(labels(await listChannels(MARCUS))).toEqual(["#backroom", "#general"]);
    expect(labels(await listChannels(ZARA))).toEqual(["#backroom", "#general", "#staff"]);
    expect(labels(await listChannels(LUNA))).toEqual(["#backroom", "#general", "#staff"]);
    // A reader who isn't a member sees what a new member would.
    expect(labels(await listChannels(null))).toEqual(["#backroom", "#general"]);
    expect(labels((await getLayout(MARCUS)).channels)).toEqual(["#backroom", "#general"]);
    expect(labels((await getLayout(ZARA)).channels)).toEqual(["#backroom", "#general", "#staff"]);
  });

  it("channel managers see every channel, so they can send the whole layout", async () => {
    const { staff } = await setup();
    const arrangers = await addRole("Arrangers", 2, ["VIEW_CHANNEL", "MANAGE_CHANNELS"]);
    const [member] = await db
      .select()
      .from(spaceRoles)
      .where(and(eq(spaceRoles.spaceId, SPACE), eq(spaceRoles.isDefault, true)));
    await addMember(MARCUS, [member.id, arrangers]);
    expect(labels(await listChannels(MARCUS))).toEqual(["#backroom", "#general", "#staff"]);
    // Seeing the name is not reading it.
    expect(await can(MARCUS, "VIEW_CHANNEL", staff.id)).toBe(false);
  });

  it("a subfolder is hidden when all its channels are, or when it is empty and its template hides it", async () => {
    const { member, staff, general, backroom } = await setup();
    const layout = await getLayout(LUNA);
    const put = await server.inject({
      method: "PUT",
      url: `/spaces/${SPACE}/channels/layout`,
      headers: as(LUNA),
      payload: {
        baseRevision: layout.revision,
        uncategorized: [general.id, backroom.id],
        categories: [
          { name: "Staff room", channelIds: [staff.id] },
          { name: "Secret", channelIds: [] },
          { name: "Open", channelIds: [] },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    // Moving #staff into a folder must not have reopened it.
    expect(await can(MARCUS, "VIEW_CHANNEL", staff.id)).toBe(false);
    const secret = (await getLayout(LUNA)).categories.find((c) => c.name === "Secret")!;
    await db.insert(categoryOverrides).values({
      roleId: member,
      spaceId: SPACE,
      categoryId: secret.id,
      permission: "VIEW_CHANNEL",
      effect: "deny",
    });
    expect((await getLayout(MARCUS)).categories.map((c) => c.name).sort()).toEqual(["Open"]);
    expect((await getLayout(ZARA)).categories.map((c) => c.name).sort()).toEqual(["Open", "Staff room"]);
    expect((await getLayout(LUNA)).categories.map((c) => c.name).sort()).toEqual(["Open", "Secret", "Staff room"]);
  });

  it("roles left behind after a kick open nothing", async () => {
    await setup();
    // ZARA (a Mod) is removed from the space; her role rows stay behind.
    await db.delete(spaceMembers).where(and(eq(spaceMembers.spaceId, SPACE), eq(spaceMembers.pubkey, ZARA.pubkey)));
    expect(labels(await listChannels(ZARA))).toEqual(["#backroom", "#general"]);
    expect(labels((await getLayout(ZARA)).channels)).toEqual(["#backroom", "#general"]);
  });

  it("my-spaces carries only the channels the member may view", async () => {
    await setup();
    const res = await server.inject({ method: "GET", url: "/spaces/my-spaces", headers: as(MARCUS) });
    expect(res.statusCode).toBe(200);
    const entry = res.json().data.find((d: { space: { id: string } }) => d.space.id === SPACE);
    expect(labels(entry.channels)).toEqual(["#backroom", "#general"]);
  });

  it("the join response carries only the channels the new member may view", async () => {
    await setup();
    await db.update(spaces).set({ listed: true }).where(eq(spaces.id, SPACE));
    const newcomer = { pubkey: "e".repeat(64) } as TestUser;
    const res = await server.inject({ method: "POST", url: `/spaces/${SPACE}/members/me`, headers: as(newcomer) });
    expect(res.statusCode).toBe(200);
    expect(labels(res.json().data.channels)).toEqual(["#backroom", "#general"]);
  });
});

describe("GET /permissions/me/channels", () => {
  it("answers resolved lists: each permission in allow or deny, never both", async () => {
    const { staff } = await setup();
    const forUser = async (u: TestUser) => {
      const res = await server.inject({
        method: "GET",
        url: `/spaces/${SPACE}/permissions/me/channels`,
        headers: as(u),
      });
      expect(res.statusCode).toBe(200);
      return res.json().data.channelOverrides as Record<string, { allow: string[]; deny: string[] }>;
    };
    const marcus = await forUser(MARCUS);
    expect(marcus[staff.id]).toEqual({ allow: [], deny: ["VIEW_CHANNEL"] });
    const zara = await forUser(ZARA);
    expect(zara[staff.id]).toEqual({ allow: ["VIEW_CHANNEL"], deny: [] });
    for (const lists of [...Object.values(marcus), ...Object.values(zara)]) {
      expect(lists.allow.filter((p) => lists.deny.includes(p))).toEqual([]);
    }
  });
});

describe("voice", () => {
  it("a hidden voice channel is not found for a token", async () => {
    const { member, backroom } = await setup();
    await override(member, backroom.id, "VIEW_CHANNEL", "deny");
    const res = await server.inject({
      method: "POST",
      url: "/voice/token",
      headers: as(MARCUS),
      payload: { spaceId: SPACE, channelId: backroom.id, supportsE2EE: true },
    });
    expect(res.statusCode).toBe(404);
    // Control: the owner sees it, so whatever the answer, it isn't "not found".
    const owner = await server.inject({
      method: "POST",
      url: "/voice/token",
      headers: as(LUNA),
      payload: { spaceId: SPACE, channelId: backroom.id, supportsE2EE: true },
    });
    expect(owner.statusCode).not.toBe(404);
  });

  it("a hidden channel of another type answers 404 too, not 400 (no existence oracle)", async () => {
    const { staff } = await setup();
    const token = (u: TestUser) =>
      server.inject({
        method: "POST",
        url: "/voice/token",
        headers: as(u),
        payload: { spaceId: SPACE, channelId: staff.id, supportsE2EE: true },
      });
    expect((await token(MARCUS)).statusCode).toBe(404);
    expect((await token(ZARA)).statusCode).toBe(400);
  });
});

describe("mayViewEvent (the relay's read gate, for pushes)", () => {
  const chat = (channel?: string, spaces: string[] = [SPACE], kind = 9) => ({
    kind,
    tags: [...spaces.map((h) => ["h", h]), ...(channel !== undefined ? [["channel", channel]] : [])],
  });

  it("a channel's events follow VIEW_CHANNEL; untagged chat follows the default channel", async () => {
    const { member, general, staff } = await setup();
    expect(await mayViewEvent(SPACE, MARCUS.pubkey, chat(staff.id))).toBe(false);
    expect(await mayViewEvent(SPACE, ZARA.pubkey, chat(staff.id))).toBe(true);
    expect(await mayViewEvent(SPACE, MARCUS.pubkey, chat(general.id))).toBe(true);
    await override(member, general.id, "VIEW_CHANNEL", "deny");
    expect(await mayViewEvent(SPACE, MARCUS.pubkey, chat())).toBe(false);
    // An empty channel tag is untagged, as clients file it.
    expect(await mayViewEvent(SPACE, MARCUS.pubkey, chat(""))).toBe(false);
    // Kinds other than chat and polls belong to no channel when untagged.
    expect(await mayViewEvent(SPACE, MARCUS.pubkey, chat(undefined, [SPACE], 1))).toBe(true);
    expect(await mayViewEvent(SPACE, LUNA.pubkey, chat())).toBe(true);
  });

  it("a deleted channel's events stay closed to members, not to admins", async () => {
    const { staff, backroom } = await setup();
    await db.delete(channelOverrides).where(eq(channelOverrides.channelId, backroom.id));
    await db.delete(spaceChannels).where(eq(spaceChannels.id, backroom.id));
    expect(await mayViewEvent(SPACE, MARCUS.pubkey, chat(backroom.id))).toBe(false);
    expect(await mayViewEvent(SPACE, ZARA.pubkey, chat("no-such-channel"))).toBe(false);
    expect(await mayViewEvent(SPACE, LUNA.pubkey, chat(backroom.id))).toBe(true);
    // Shared into two spaces: the one channel tag is the uploading space's.
    expect(await mayViewEvent(SPACE, MARCUS.pubkey, chat("elsewhere", [SPACE, "other-space"], 31683))).toBe(true);
    // ...but a hidden channel is still hidden.
    expect(await mayViewEvent(SPACE, MARCUS.pubkey, chat(staff.id, [SPACE, "other-space"], 31683))).toBe(false);
  });
});

describe("role overrides on channels the editor may not view", () => {
  /** MARCUS also holds RoleMgr (MANAGE_ROLES only), above the default role and
   *  a Guest role, so the hierarchy lets him edit both. #staff stays hidden
   *  from him. */
  async function withRoleManager() {
    const ids = await setup();
    await db.update(spaceRoles).set({ position: 3 }).where(eq(spaceRoles.id, ids.member));
    const roleMgr = await addRole("RoleMgr", 2, ["MANAGE_ROLES"]);
    const guest = await addRole("Guest", 4, []);
    await addMember(MARCUS, [roleMgr]);
    return { ...ids, roleMgr, guest };
  }
  const put = (url: string, payload: object) =>
    server.inject({ method: "PUT", url: `/spaces/${SPACE}${url}`, headers: as(MARCUS), payload });
  const get = (url: string) => server.inject({ method: "GET", url: `/spaces/${SPACE}${url}`, headers: as(MARCUS) });

  it("can't open the channel, read its overrides, or clear them in a whole-role replace", async () => {
    const { member, mods, staff, general } = await withRoleManager();
    expect(await can(MARCUS, "VIEW_CHANNEL", staff.id)).toBe(false);

    const read = await get(`/roles/${mods}/overrides`);
    expect(read.statusCode).toBe(200);
    expect(read.json().data.map((o: { channelId: string }) => o.channelId)).not.toContain(staff.id);

    for (const body of [{ allow: ["VIEW_CHANNEL"], deny: [] }, { allow: [], deny: [] }]) {
      expect((await put(`/roles/${member}/overrides/${staff.id}`, body)).statusCode).toBe(404);
    }
    expect(
      (await put(`/roles/${member}/overrides`, { overrides: [{ channelId: staff.id, allow: [], deny: [] }] })).statusCode,
    ).toBe(404);
    // A whole-role replace that leaves #staff out keeps its deny.
    expect((await put(`/roles/${member}/overrides`, { overrides: [] })).statusCode).toBe(200);
    expect(await can(MARCUS, "VIEW_CHANNEL", staff.id)).toBe(false);
    expect(labels(await listChannels(MARCUS))).toEqual(["#backroom", "#general"]);

    // Control: a channel he may view.
    expect((await put(`/roles/${member}/overrides/${general.id}`, { allow: [], deny: ["EMBED_LINKS"] })).statusCode).toBe(200);
    // The owner still sees and edits everything.
    const owner = await server.inject({ method: "GET", url: `/spaces/${SPACE}/roles/${mods}/overrides`, headers: as(LUNA) });
    expect(owner.json().data.map((o: { channelId: string }) => o.channelId)).toContain(staff.id);
  });

  it("grants only what the editor holds in that channel", async () => {
    const { member, guest, general, backroom } = await withRoleManager();
    await override(member, general.id, "SEND_MESSAGES", "deny");
    expect((await put(`/roles/${guest}/overrides/${general.id}`, { allow: ["SEND_MESSAGES"], deny: [] })).statusCode).toBe(403);
    expect((await put(`/roles/${guest}/overrides/${backroom.id}`, { allow: ["SEND_MESSAGES"], deny: [] })).statusCode).toBe(200);
  });

  it("can't touch a subfolder holding a hidden channel, or sync the hidden channel", async () => {
    const { member, staff, general, backroom } = await withRoleManager();
    const layout = await getLayout(LUNA);
    const arranged = await server.inject({
      method: "PUT",
      url: `/spaces/${SPACE}/channels/layout`,
      headers: as(LUNA),
      payload: {
        baseRevision: layout.revision,
        uncategorized: [general.id],
        categories: [
          { name: "Staff room", channelIds: [staff.id] },
          { name: "Lounge", channelIds: [backroom.id] },
        ],
      },
    });
    expect(arranged.statusCode).toBe(200);
    const folders = (await getLayout(LUNA)).categories;
    const staffRoom = folders.find((c) => c.name === "Staff room")!;
    const lounge = folders.find((c) => c.name === "Lounge")!;
    for (const categoryId of [staffRoom.id, lounge.id]) {
      await db.insert(categoryOverrides).values({ roleId: member, spaceId: SPACE, categoryId, permission: "EMBED_LINKS", effect: "deny" });
    }

    const read = await get(`/roles/${member}/category-overrides`);
    expect(read.statusCode).toBe(200);
    expect(read.json().data.map((o: { categoryId: string }) => o.categoryId)).toEqual([lounge.id]);
    expect(
      (await put(`/roles/${member}/category-override`, { categoryId: staffRoom.id, allow: [], deny: [] })).statusCode,
    ).toBe(400);
    expect((await put(`/roles/${member}/category-overrides`, { overrides: [] })).statusCode).toBe(200);
    const kept = await db
      .select()
      .from(categoryOverrides)
      .where(and(eq(categoryOverrides.roleId, member), eq(categoryOverrides.categoryId, staffRoom.id)));
    expect(kept).toHaveLength(1);

    const sync = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE}/channels/${staff.id}/sync-permissions`,
      headers: as(MARCUS),
    });
    expect(sync.statusCode).toBe(404);
    expect(await can(MARCUS, "VIEW_CHANNEL", staff.id)).toBe(false);
  });
});

describe("music filed in a hidden channel", () => {
  it("is not resolved, tokened or served to a member who may not view the channel", async () => {
    const { member, mods } = await setup();
    await db.insert(spaceChannels).values({ id: "privch-vault", spaceId: SPACE, type: "music", label: "#vault", position: 10 });
    await override(member, "privch-vault", "VIEW_CHANNEL", "deny");
    await override(mods, "privch-vault", "VIEW_CHANNEL", "allow");
    clearBlobAccessCache();
    clearBlobReadAccessCaches();
    await mkdir(BLOB_DIR, { recursive: true });
    await writeFile(join(BLOB_DIR, SHA), Buffer.alloc(1024, 1));
    await db
      .insert(blobs)
      .values({ sha256: SHA, size: 1024, type: "audio/mpeg", uploaded: Math.floor(Date.now() / 1000) })
      .onConflictDoNothing();
    await db.insert(blobOwners).values({ sha256: SHA, pubkey: LUNA.pubkey }).onConflictDoNothing();
    await insertMusicEvent({ kind: 31683, pubkey: LUNA.pubkey, slug: MUSIC_SLUG, hTag: SPACE, channel: "privch-vault", imetaSha: SHA });

    const reads = async (u: TestUser) => {
      const resolved = await server.inject({ method: "GET", url: `/music/resolve/track/${LUNA.pubkey}/${MUSIC_SLUG}`, headers: as(u) });
      const access = await server.inject({ method: "GET", url: `/music/access/${LUNA.pubkey}/${MUSIC_SLUG}`, headers: as(u) });
      const blob = await server.inject({ method: "GET", url: `/${SHA}`, headers: as(u) });
      return { resolved: resolved.statusCode, access: access.statusCode, blob: blob.statusCode };
    };
    // MARCUS: a member, the channel hidden from him.
    expect(await reads(MARCUS)).toEqual({ resolved: 404, access: 404, blob: 404 });
    // ZARA (Mods) may view it.
    expect(await reads(ZARA)).toEqual({ resolved: 200, access: 200, blob: 200 });
  });
});
