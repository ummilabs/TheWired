/**
 * What the permission answers say about the limits the relay holds on posting
 * (docs/MODERATION.md § Limits on channels and roles): a member who holds no
 * role has the default role's rights, and `isAdmin` is exactly who the limits
 * don't apply to. The relay's side is services/relay/tests/space_limits.rs.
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
import { spaceRoles, rolePermissions, channelOverrides } from "../../src/db/schema/permissions.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { permissionService } from "../../src/services/permissionService.js";
import { KNOWN_PERMISSIONS } from "../../src/services/roleService.js";

let server: FastifyInstance;

const SPACE = "rights-space";
const as = (u: TestUser) => ({ "x-auth-pubkey": u.pubkey });

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(closeTestServer);

/** LUNA's space, with the roles every new space gets. */
async function createSpace() {
  const res = await server.inject({
    method: "POST",
    url: "/spaces",
    headers: as(LUNA),
    payload: {
      id: SPACE,
      name: "Rights",
      hostRelay: "wss://relay.test.com",
      mode: "read-write",
      channels: [{ type: "chat", label: "#general" }, { type: "chat", label: "#random" }],
    },
  });
  expect(res.statusCode).toBe(200);
  const roles = await db.select().from(spaceRoles).where(eq(spaceRoles.spaceId, SPACE));
  const channels = await db.select().from(spaceChannels).where(eq(spaceChannels.spaceId, SPACE));
  return {
    member: roles.find((r) => r.isDefault)!.id,
    admin: roles.find((r) => r.isAdmin)!.id,
    random: channels.find((c) => c.label === "#random")!.id,
  };
}

async function join(user: TestUser, ...roleIds: string[]) {
  await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: user.pubkey }).onConflictDoNothing();
  for (const roleId of roleIds) {
    await db.insert(memberRoles).values({ spaceId: SPACE, pubkey: user.pubkey, roleId }).onConflictDoNothing();
  }
}

async function addRole(id: string, permissions: readonly string[]) {
  await db.insert(spaceRoles).values({ id, spaceId: SPACE, name: id, position: 5, isDefault: false, isAdmin: false });
  if (permissions.length > 0) {
    await db.insert(rolePermissions).values(permissions.map((permission) => ({ roleId: id, permission })));
  }
}

const take = (roleId: string, permission: string) =>
  db.delete(rolePermissions).where(and(eq(rolePermissions.roleId, roleId), eq(rolePermissions.permission, permission)));

async function mine(user: TestUser) {
  const [batch, list] = await Promise.all(
    ["permissions/me/channels", "permissions/me"].map((path) =>
      server.inject({ method: "GET", url: `/spaces/${SPACE}/${path}`, headers: as(user) }),
    ),
  );
  expect([batch.statusCode, list.statusCode]).toEqual([200, 200]);
  const data = batch.json().data as {
    isAdmin: boolean;
    spacePermissions: string[];
    channelOverrides: Record<string, { allow: string[]; deny: string[] }>;
  };
  expect([...data.spacePermissions].sort()).toEqual([...(list.json().data as string[])].sort());
  return data;
}

const allowed = async (user: TestUser, permission: string, channelId?: string) =>
  (await permissionService.check(SPACE, user.pubkey, permission, channelId)).allowed;

describe("a member who holds no role", () => {
  it("has the default role's rights, also where a channel changes them", async () => {
    const { member, random } = await createSpace();
    await take(member, "ATTACH_FILES");
    await db.insert(channelOverrides).values({ roleId: member, channelId: random, permission: "SEND_MESSAGES", effect: "deny" });
    await join(MARCUS);
    await join(ZARA, member);

    const roleless = await mine(MARCUS);
    expect(roleless).toEqual(await mine(ZARA));
    expect(roleless.isAdmin).toBe(false);
    expect(roleless.spacePermissions).toContain("SEND_MESSAGES");
    expect(roleless.spacePermissions).not.toContain("ATTACH_FILES");
    expect(roleless.channelOverrides[random]).toEqual({ allow: [], deny: ["SEND_MESSAGES"] });

    for (const user of [MARCUS, ZARA]) {
      expect(await allowed(user, "SEND_MESSAGES")).toBe(true);
      expect(await allowed(user, "SEND_MESSAGES", random)).toBe(false);
      expect(await allowed(user, "ATTACH_FILES")).toBe(false);
      expect(await allowed(user, "CONNECT")).toBe(true);
      expect(await allowed(user, "MANAGE_MESSAGES")).toBe(false);
    }
  });

  it("holding another role doesn't add the default one's rights", async () => {
    await createSpace();
    await addRole("dj", ["ADD_REACTIONS"]);
    await join(MARCUS, "dj");
    expect((await mine(MARCUS)).spacePermissions).toEqual(["ADD_REACTIONS"]);
    expect(await allowed(MARCUS, "SEND_MESSAGES")).toBe(false);
  });

  it("may post where the space has no default role, and nothing the backend decides", async () => {
    const { member } = await createSpace();
    await db.delete(spaceRoles).where(eq(spaceRoles.id, member));
    await join(MARCUS);
    const { spacePermissions } = await mine(MARCUS);
    expect([...spacePermissions].sort()).toEqual(
      ["ADD_REACTIONS", "ATTACH_FILES", "EMBED_LINKS", "READ_MESSAGE_HISTORY", "SEND_MESSAGES", "VIEW_CHANNEL"],
    );
    expect(await allowed(MARCUS, "SEND_MESSAGES")).toBe(true);
    for (const permission of ["CONNECT", "CREATE_INVITES", "MANAGE_MESSAGES", "MANAGE_SPACE"]) {
      expect(await allowed(MARCUS, permission)).toBe(false);
    }
  });

  it("someone who is not a member has none", async () => {
    await createSpace();
    expect(await mine(DECKARD)).toEqual({ isAdmin: false, spacePermissions: [], channelOverrides: {} });
    expect(await allowed(DECKARD, "SEND_MESSAGES")).toBe(false);
  });

  it("is still held by a mute", async () => {
    await createSpace();
    await join(MARCUS);
    const res = await server.inject({
      method: "POST",
      url: `/spaces/${SPACE}/moderation/mutes`,
      headers: as(LUNA),
      payload: { pubkey: MARCUS.pubkey, durationSeconds: 600 },
    });
    expect(res.statusCode).toBeLessThan(300);
    expect(await allowed(MARCUS, "SEND_MESSAGES")).toBe(false);
    expect(await allowed(MARCUS, "VIEW_CHANNEL")).toBe(true);
  });
});

describe("isAdmin: who the limits don't apply to", () => {
  it("is the creator and whoever holds an admin role, not whoever holds every right", async () => {
    const { admin, member } = await createSpace();
    await addRole("everything", KNOWN_PERMISSIONS);
    await join(MARCUS, admin);
    await join(ZARA, member, "everything");
    await join(DECKARD, member);

    expect((await mine(LUNA)).isAdmin).toBe(true);
    expect((await mine(MARCUS)).isAdmin).toBe(true);
    expect((await mine(ZARA)).isAdmin).toBe(false);
    expect((await mine(DECKARD)).isAdmin).toBe(false);

    // The creator stays one when they give the Admin role away.
    await db.delete(memberRoles).where(and(eq(memberRoles.spaceId, SPACE), eq(memberRoles.pubkey, LUNA.pubkey)));
    await join(LUNA, member);
    expect((await mine(LUNA)).isAdmin).toBe(true);
  });
});
