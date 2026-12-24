import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { DECKARD, JAYDEE, LUNA, MARCUS, ZARA, type TestUser } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { invites } from "../../src/db/schema/invites.js";
import { memberRoles, spaceMembers } from "../../src/db/schema/members.js";

let server: FastifyInstance;

beforeAll(async () => {
  server = await buildTestServer();
});

afterAll(async () => {
  await closeTestServer();
});

describe("invites routes", () => {
  describe("POST /invites", () => {
    it("returns 401 without auth", async () => {
      const response = await server.inject({
        method: "POST",
        url: "/invites",
        payload: { spaceId: "space-1" },
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe("GET /invites/:code", () => {
    it("returns 404 for nonexistent invite code", async () => {
      const response = await server.inject({
        method: "GET",
        url: "/invites/nonexistent-code",
      });
      expect([404, 410]).toContain(response.statusCode);
    });
  });

  describe("POST /invites/:code/redeem", () => {
    it("returns 401 without auth", async () => {
      const response = await server.inject({
        method: "POST",
        url: "/invites/some-code/redeem",
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe("whose invites a member handles", () => {
    const SPACE = "invite-owners";
    const as = (user: TestUser) => ({ "x-auth-pubkey": user.pubkey });

    /** LUNA made the space. MARCUS and JAYDEE hold the default role, which may
     *  create invites; DECKARD holds a role that may manage them. ZARA is no
     *  member. */
    async function setup() {
      const created = await server.inject({
        method: "POST",
        url: "/spaces",
        headers: as(LUNA),
        payload: { id: SPACE, name: SPACE, hostRelay: "wss://relay.test" },
      });
      expect(created.statusCode).toBe(200);
      const roles = (await server.inject({ method: "GET", url: `/spaces/${SPACE}/roles` })).json()
        .data as Array<{ id: string; isDefault: boolean }>;
      const member = roles.find((r) => r.isDefault)!;
      const greeter = await server.inject({
        method: "POST",
        url: `/spaces/${SPACE}/roles`,
        headers: as(LUNA),
        payload: { name: "Greeter", permissions: ["MANAGE_INVITES"] },
      });
      expect(greeter.statusCode).toBe(200);
      await db
        .insert(spaceMembers)
        .values([MARCUS, JAYDEE, DECKARD].map((u) => ({ spaceId: SPACE, pubkey: u.pubkey })));
      await db.insert(memberRoles).values([
        { spaceId: SPACE, pubkey: MARCUS.pubkey, roleId: member.id },
        { spaceId: SPACE, pubkey: JAYDEE.pubkey, roleId: member.id },
        { spaceId: SPACE, pubkey: DECKARD.pubkey, roleId: greeter.json().data.id },
      ]);
      await db.insert(invites).values([
        { code: "of-luna", spaceId: SPACE, createdBy: LUNA.pubkey },
        { code: "of-luna-2", spaceId: SPACE, createdBy: LUNA.pubkey },
        { code: "of-marcus", spaceId: SPACE, createdBy: MARCUS.pubkey },
        { code: "of-marcus-revoked", spaceId: SPACE, createdBy: MARCUS.pubkey, revoked: true },
      ]);
    }

    const list = (user: TestUser) =>
      server.inject({ method: "GET", url: `/invites/space/${SPACE}`, headers: as(user) });
    const codes = async (user: TestUser) => {
      const res = await list(user);
      expect(res.statusCode).toBe(200);
      return (res.json().data as Array<{ code: string }>).map((i) => i.code).sort();
    };
    const revoke = async (user: TestUser, code: string) =>
      (await server.inject({ method: "DELETE", url: `/invites/${code}`, headers: as(user) })).statusCode;
    const isRevoked = async (code: string) =>
      (await db.select().from(invites).where(eq(invites.code, code)))[0]?.revoked;

    it("the list holds the caller's own invites, and everyone's with MANAGE_INVITES", async () => {
      await setup();
      expect(await codes(MARCUS)).toEqual(["of-marcus"]);
      expect(await codes(JAYDEE)).toEqual([]);
      expect(await codes(DECKARD)).toEqual(["of-luna", "of-luna-2", "of-marcus"]);
      expect(await codes(LUNA)).toEqual(["of-luna", "of-luna-2", "of-marcus"]);
      expect((await list(ZARA)).statusCode).toBe(403);
    });

    it("a member revokes their own invites, and other people's with MANAGE_INVITES", async () => {
      await setup();
      expect(await revoke(JAYDEE, "of-luna")).toBe(403);
      expect(await revoke(MARCUS, "of-luna")).toBe(403);
      expect(await revoke(ZARA, "of-luna")).toBe(403);
      expect(await isRevoked("of-luna")).toBe(false);

      expect(await revoke(MARCUS, "of-marcus")).toBe(200);
      expect(await revoke(DECKARD, "of-luna")).toBe(200);
      expect(await revoke(LUNA, "of-luna-2")).toBe(200);
      expect(await isRevoked("of-luna")).toBe(true);
      expect(await codes(LUNA)).toEqual([]);
    });
  });
});
