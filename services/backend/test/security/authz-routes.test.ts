/**
 * PROBE #57 / #58 / #102 — unauthenticated invite revoke, unauthenticated
 * analytics, force-list a space you don't own.
 *
 * pre-fix: DELETE /invites/:code with no auth revokes anyone's invite; GET
 *   /analytics/spaces/:id returns 30-day activity to anonymous callers; POST
 *   /discovery/listing-requests flips a victim's space to listed with
 *   attacker-chosen category/tags.
 * post-fix asserts: invite revoke needs ownership; analytics needs VIEW_ANALYTICS;
 *   listing-requests needs creator/MANAGE_SPACE.
 *
 * Harness TRUNCATEs app.* between tests → build state inline.
 * Needs Postgres `thewired_test` (pnpm dev:infra).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, JAYDEE, DECKARD, type TestUser } from "../helpers/testUsers.js";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { invites } from "../../src/db/schema/invites.js";
import { memberRoles, spaceMembers } from "../../src/db/schema/members.js";

let server: FastifyInstance;

async function createSpace(id: string, creator: string) {
  const res = await server.inject({
    method: "POST",
    url: "/spaces",
    headers: { "x-auth-pubkey": creator },
    payload: { id, name: id, hostRelay: "wss://relay.test" },
  });
  expect(res.statusCode).toBe(200);
}

beforeAll(async () => { server = await buildTestServer(); });
afterAll(async () => { await closeTestServer(); });

describe("PROBE #57 — invite revoke authz", () => {
  it("rejects anonymous and outsider revoke; allows the space creator", async () => {
    await createSpace("inv-space", LUNA.pubkey);
    const created = await server.inject({
      method: "POST",
      url: "/invites",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { spaceId: "inv-space" },
    });
    expect(created.statusCode).toBe(200);
    const code = created.json().data.code ?? created.json().data.invite?.code ?? created.json().data.inviteCode;
    expect(code).toBeTruthy();

    // anonymous → 401
    const anon = await server.inject({ method: "DELETE", url: `/invites/${code}` });
    expect(anon.statusCode).toBe(401);

    // outsider → 403
    const outsider = await server.inject({
      method: "DELETE",
      url: `/invites/${code}`,
      headers: { "x-auth-pubkey": JAYDEE.pubkey },
    });
    expect(outsider.statusCode).toBe(403);

    // unknown code → 404
    const unknown = await server.inject({
      method: "DELETE",
      url: `/invites/does-not-exist`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(unknown.statusCode).toBe(404);

    // creator → 200
    const ok = await server.inject({
      method: "DELETE",
      url: `/invites/${code}`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("someone else's invite takes MANAGE_INVITES; CREATE_INVITES covers your own", async () => {
    await createSpace("inv-own", LUNA.pubkey);
    const roles = (await server.inject({ method: "GET", url: "/spaces/inv-own/roles" })).json().data as Array<{ id: string; isAdmin: boolean; isDefault: boolean }>;
    await db.insert(spaceMembers).values([JAYDEE, DECKARD].map((u) => ({ spaceId: "inv-own", pubkey: u.pubkey })));
    await db.insert(memberRoles).values([
      { spaceId: "inv-own", pubkey: JAYDEE.pubkey, roleId: roles.find((r) => r.isDefault)!.id },
      { spaceId: "inv-own", pubkey: DECKARD.pubkey, roleId: roles.find((r) => r.isAdmin)!.id },
    ]);
    await db.insert(invites).values([
      { code: "of-luna", spaceId: "inv-own", createdBy: LUNA.pubkey },
      { code: "of-jaydee", spaceId: "inv-own", createdBy: JAYDEE.pubkey },
      { code: "of-jaydee-2", spaceId: "inv-own", createdBy: JAYDEE.pubkey },
    ]);
    const revoke = async (user: TestUser, code: string) =>
      (await server.inject({ method: "DELETE", url: `/invites/${code}`, headers: { "x-auth-pubkey": user.pubkey } })).statusCode;

    expect(await revoke(JAYDEE, "of-luna")).toBe(403);
    expect((await db.select().from(invites).where(eq(invites.code, "of-luna")))[0]?.revoked).toBe(false);
    expect(await revoke(JAYDEE, "of-jaydee")).toBe(200);
    expect(await revoke(DECKARD, "of-jaydee-2")).toBe(200);
    expect(await revoke(DECKARD, "of-luna")).toBe(200);
  });

  it("MANAGE_INVITES alone shows and revokes everyone's; a member who made none sees none", async () => {
    await createSpace("inv-manage", LUNA.pubkey);
    const as = (user: TestUser) => ({ "x-auth-pubkey": user.pubkey });
    const roles = (await server.inject({ url: "/spaces/inv-manage/roles" })).json().data as Array<{ id: string; isDefault: boolean }>;
    const member = roles.find((r) => r.isDefault)!.id;
    const keeper = await server.inject({
      method: "POST",
      url: "/spaces/inv-manage/roles",
      headers: as(LUNA),
      payload: { name: "Keeper", permissions: ["MANAGE_INVITES"] },
    });
    expect(keeper.statusCode).toBe(200);
    await db.insert(spaceMembers).values([MARCUS, JAYDEE, DECKARD].map((u) => ({ spaceId: "inv-manage", pubkey: u.pubkey })));
    await db.insert(memberRoles).values([
      { spaceId: "inv-manage", pubkey: MARCUS.pubkey, roleId: member },
      { spaceId: "inv-manage", pubkey: JAYDEE.pubkey, roleId: member },
      { spaceId: "inv-manage", pubkey: DECKARD.pubkey, roleId: keeper.json().data.id },
    ]);
    await db.insert(invites).values([
      { code: "by-luna", spaceId: "inv-manage", createdBy: LUNA.pubkey },
      { code: "by-marcus", spaceId: "inv-manage", createdBy: MARCUS.pubkey },
    ]);
    const listed = async (user: TestUser) => {
      const res = await server.inject({ url: "/invites/space/inv-manage", headers: as(user) });
      expect(res.statusCode).toBe(200);
      return (res.json().data as Array<{ code: string }>).map((i) => i.code).sort();
    };

    expect(await listed(JAYDEE)).toEqual([]);
    expect(await listed(MARCUS)).toEqual(["by-marcus"]);
    expect(await listed(DECKARD)).toEqual(["by-luna", "by-marcus"]);
    for (const code of ["by-luna", "by-marcus"]) {
      const res = await server.inject({ method: "DELETE", url: `/invites/${code}`, headers: as(DECKARD) });
      expect(res.statusCode).toBe(200);
    }
    expect(await listed(DECKARD)).toEqual([]);
  });
});

describe("PROBE #58 — analytics authz", () => {
  it("rejects anonymous and non-member; allows admin", async () => {
    await createSpace("an-space", LUNA.pubkey);

    const anon = await server.inject({ method: "GET", url: "/analytics/spaces/an-space" });
    expect(anon.statusCode).toBe(401);

    const outsider = await server.inject({
      method: "GET",
      url: "/analytics/spaces/an-space",
      headers: { "x-auth-pubkey": JAYDEE.pubkey },
    });
    expect(outsider.statusCode).toBe(403);

    const admin = await server.inject({
      method: "GET",
      url: "/analytics/spaces/an-space",
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(admin.statusCode).toBe(200);
  });
});

describe("push routes authz — device tokens", () => {
  const TOKEN = "ExponentPushToken[authzLuna]";

  it("rejects anonymous callers on both routes", async () => {
    const reg = await server.inject({
      method: "POST",
      url: "/push/devices",
      payload: { provider: "expo", token: TOKEN, platform: "ios" },
    });
    expect(reg.statusCode).toBe(401);

    const del = await server.inject({ method: "DELETE", url: "/push/devices", payload: { token: TOKEN } });
    expect(del.statusCode).toBe(401);
  });

  it("scopes deletion to the caller's own pubkey", async () => {
    const { pushService } = await import("../../src/services/pushService.js");
    await pushService.registerDevice({ pubkey: LUNA.pubkey, provider: "expo", token: TOKEN, platform: "ios" });

    // MARCUS cannot remove LUNA's token.
    const del = await server.inject({
      method: "DELETE",
      url: "/push/devices",
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { token: TOKEN },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().data.removed).toBe(false);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(1);
  });
});

describe("PROBE #102 — force-list authz", () => {
  it("rejects a non-owner listing-request and does not list the space", async () => {
    await createSpace("ll-space", LUNA.pubkey);

    const attack = await server.inject({
      method: "POST",
      url: "/discovery/listing-requests",
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { spaceId: "ll-space", category: "tech", tags: ["x"] },
    });
    expect(attack.statusCode).toBe(403);

    const space = await server.inject({ method: "GET", url: "/spaces/ll-space" });
    expect(space.json().data.listed).toBe(false);
  });
});
