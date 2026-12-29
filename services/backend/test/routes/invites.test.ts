import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, SAGE, JAYDEE } from "../helpers/testUsers.js";
import { hold, waiting } from "../helpers/atOnce.js";
import { db } from "../../src/db/connection.js";
import { invites } from "../../src/db/schema/invites.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { roleService } from "../../src/services/roleService.js";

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
});

/**
 * A ban takes someone out of a space. The invites they made must not let them
 * back in as somebody else (docs/MODERATION.md § Who may act).
 *
 * LUNA created the space, MARCUS is a member with an invite of his own, SAGE
 * is another member, JAYDEE stands for the second account.
 */
describe("the invite of someone who is banned", () => {
  const SPACE = "invites-of-the-banned";
  const OTHER = "invites-of-the-banned-other";
  type Who = { pubkey: string };
  const call = (method: "GET" | "POST" | "DELETE", url: string, who?: Who, payload?: object) =>
    server.inject({ method, url, ...(who ? { headers: { "x-auth-pubkey": who.pubkey } } : {}), ...(payload ? { payload } : {}) });
  const invite = async (who: Who, space = SPACE) =>
    (await call("POST", "/invites", who, { spaceId: space })).json().data.code as string;
  const redeem = (code: string, who: Who = JAYDEE) => call("POST", `/invites/${code}/redeem`, who);
  const listed = async (who: Who = LUNA) =>
    ((await call("GET", `/invites/space/${SPACE}`, who)).json().data as Array<{ code: string }>).map((i) => i.code).sort();
  const ban = (target: Who, body: object = {}, space = SPACE) =>
    call("POST", `/spaces/${space}/moderation/bans`, LUNA, { pubkey: target.pubkey, ...body });
  const isIn = async (who: Who) =>
    (await db.select().from(spaceMembers).where(and(eq(spaceMembers.spaceId, SPACE), eq(spaceMembers.pubkey, who.pubkey))))
      .length === 1;
  const uses = async (code: string) => (await db.select().from(invites).where(eq(invites.code, code)))[0].useCount;
  const GONE = [404, "NOT_FOUND"];
  const answer = (res: Awaited<ReturnType<typeof redeem>>) => [res.statusCode, res.json().code];
  let theirs = "";
  let someoneElses = "";

  beforeEach(async () => {
    for (const id of [SPACE, OTHER]) {
      expect((await call("POST", "/spaces", LUNA, { id, name: id, hostRelay: "wss://relay.example.com" })).statusCode).toBe(200);
      const member = (await roleService.listRoles(id)).find((r) => r.isDefault)!;
      for (const who of [MARCUS, SAGE]) {
        await db.insert(spaceMembers).values({ spaceId: id, pubkey: who.pubkey });
        await roleService.assignRole(id, who.pubkey, member.id);
      }
    }
    theirs = await invite(MARCUS);
    someoneElses = await invite(SAGE);
  });

  it("admits nobody, and is told apart from a revoked one by nothing", async () => {
    expect((await ban(MARCUS)).statusCode).toBe(200);

    const refused = await redeem(theirs);
    expect(answer(refused)).toEqual(GONE);
    expect(await isIn(JAYDEE)).toBe(false);
    expect(await uses(theirs)).toBe(0);
    // MARCUS is told of his own ban on an invite that works, and of nothing on his own.
    expect(answer(await redeem(someoneElses, MARCUS))).toEqual([403, "BANNED"]);
    expect(answer(await redeem(theirs, MARCUS))).toEqual(GONE);

    await call("DELETE", `/invites/${someoneElses}`, LUNA);
    for (const who of [JAYDEE, MARCUS]) {
      expect((await redeem(theirs, who)).json()).toEqual((await redeem(someoneElses, who)).json());
    }
  });

  // What else is true of the invite must not show through: a revocation is
  // looked at before the expiry and the uses, and so is the ban.
  it.each([
    ["has expired", sql`expires_at = 1`],
    ["is used up", sql`max_uses = 1, use_count = 1`],
  ])("answers like a revoked one when it also %s", async (_what, state) => {
    await db.execute(sql`UPDATE app.invites SET ${state} WHERE space_id = ${SPACE}`);
    const preview = (code: string) => call("GET", `/invites/${code}`);
    // As they stand, both say what is wrong with them.
    for (const ask of [preview, redeem]) expect((await ask(theirs)).statusCode).toBe(410);

    await ban(MARCUS);
    await call("DELETE", `/invites/${someoneElses}`, LUNA);
    for (const ask of [preview, redeem]) {
      expect(answer(await ask(theirs))).toEqual(GONE);
      expect((await ask(theirs)).json()).toEqual((await ask(someoneElses)).json());
    }
  });

  it("shows no preview and is on nobody's list", async () => {
    expect((await call("GET", `/invites/${theirs}`)).statusCode).toBe(200);
    expect(await listed()).toEqual([theirs, someoneElses].sort());

    await ban(MARCUS);
    expect(answer(await call("GET", `/invites/${theirs}`))).toEqual(GONE);
    expect(await listed()).toEqual([someoneElses]);
    // The others are as they were.
    expect((await call("GET", `/invites/${someoneElses}`)).statusCode).toBe(200);
    expect((await redeem(someoneElses)).statusCode).toBe(200);
  });

  it("can still be revoked by whoever may, and isn't there for anyone else", async () => {
    // An invite that works says "not allowed" to someone who may not revoke it.
    expect(answer(await call("DELETE", `/invites/${theirs}`, SAGE))).toEqual([403, "FORBIDDEN"]);
    await ban(MARCUS);
    for (const who of [SAGE, JAYDEE]) expect(answer(await call("DELETE", `/invites/${theirs}`, who))).toEqual(GONE);
    expect((await call("DELETE", `/invites/${theirs}`, LUNA)).statusCode).toBe(200);
    await call("DELETE", `/spaces/${SPACE}/moderation/bans/${MARCUS.pubkey}`, LUNA);
    expect(answer(await redeem(theirs))).toEqual(GONE);
  });

  it("is held only for as long as the ban stands, and only in the space of the ban", async () => {
    // Banned somewhere else: nothing to do with this space.
    await ban(MARCUS, {}, OTHER);
    expect(await listed()).toContain(theirs);

    await ban(MARCUS, { durationSeconds: 3600 });
    expect(answer(await redeem(theirs))).toEqual(GONE);
    // A ban that ran out counts for nothing, whether or not its row is still there.
    await db.execute(sql`UPDATE app.bans SET expires_at = EXTRACT(EPOCH FROM now())::bigint - 1 WHERE space_id = ${SPACE}`);
    expect(await listed()).toContain(theirs);
    expect((await redeem(theirs)).statusCode).toBe(200);
    expect(await isIn(JAYDEE)).toBe(true);
  });

  it("is refused when the ban lands between the first look and the claim", async () => {
    // The redeem has looked at the invite and its maker, and waits to read the roles.
    const roles = await hold(sql`LOCK TABLE app.space_roles IN ACCESS EXCLUSIVE MODE`);
    const redeeming = redeem(theirs);
    await waiting();
    await db.execute(
      sql`INSERT INTO app.bans (id, space_id, pubkey, banned_by) VALUES ('held-invite', ${SPACE}, ${MARCUS.pubkey}, ${LUNA.pubkey})`,
    );
    await roles.letGo();

    expect(answer(await redeeming)).toEqual(GONE);
    expect(await isIn(JAYDEE)).toBe(false);
    expect(await uses(theirs)).toBe(0);
  });

  // Not a decision: what a kick has always left behind. Whether the invite of
  // someone who was kicked or who left should go on working is still open.
  it("is left alone by a kick, as before", async () => {
    expect((await call("POST", `/spaces/${SPACE}/moderation/kick/${MARCUS.pubkey}`, LUNA, {})).statusCode).toBe(200);
    expect((await redeem(theirs)).statusCode).toBe(200);
    expect(await isIn(JAYDEE)).toBe(true);
  });
});
