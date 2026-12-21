/**
 * Private channels: the channel permission order (an allow on a role beats an
 * @everyone deny and another role's deny) and VIEW_CHANNEL enforced on every
 * backend path that hands out channels. Contract: docs/CHANNEL_LAYOUT.md
 * § Permissions; code: src/services/channelAccess.ts.
 *
 * The harness TRUNCATEs app.* before every `it`. Needs Postgres (pnpm dev:infra).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, ZARA, DECKARD, type TestUser } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { spaceMembers, memberRoles } from "../../src/db/schema/members.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceRoles, rolePermissions, channelOverrides, categoryOverrides } from "../../src/db/schema/permissions.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { permissionService } from "../../src/services/permissionService.js";
import { mayViewEvent, resolveChannelPermission } from "../../src/services/channelAccess.js";

let server: FastifyInstance;

const SPACE = "private-space";

type Channel = { id: string; label: string; type: string; categoryId: string | null };
type Category = { id: string; name: string };
type Layout = { revision: number; categories: Category[]; channels: Channel[] };

const as = (u: TestUser) => ({ "x-auth-pubkey": u.pubkey });

beforeAll(async () => {
  server = await buildTestServer();
});

afterAll(async () => {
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
