/**
 * What a space's moderators can do, through REST (docs/MODERATION.md): bans
 * for good and for a time, kicks, mutes of the space and of one channel, what
 * each leaves behind, who can see it, and the log it writes. The relay's half
 * is services/relay/tests/space_moderation.rs.
 *
 * LUNA created the space, DECKARD is a moderator, MARCUS and SAGE are members,
 * ZARA is the one being moderated.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const lk = vi.hoisted(() => ({
  listRooms: vi.fn(async () => [] as Array<{ name: string }>),
  listParticipants: vi.fn(async (_room: string) => [] as unknown[]),
  removeParticipant: vi.fn(async (_room: string, _who: string) => ({})),
  setPermission: vi.fn(async (_room: string, _who: string, _grants: unknown) => ({})),
  createRoom: vi.fn(async () => ({})),
  generateToken: vi.fn(async (..._args: unknown[]) => "mock.jwt"),
}));
vi.mock("../../src/services/livekitService.js", () => ({
  livekitService: { ...lk, getClientUrl: () => "wss://livekit.test" },
}));

import type { FastifyInstance } from "fastify";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, SAGE, ZARA, DECKARD, JAYDEE } from "../helpers/testUsers.js";
import { hold, waiting } from "../helpers/atOnce.js";
import { db } from "../../src/db/connection.js";
import { memberRoles, spaceMembers } from "../../src/db/schema/members.js";
import { bans, timedMutes, moderationAuditLog } from "../../src/db/schema/moderation.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { KNOWN_PERMISSIONS, roleService } from "../../src/services/roleService.js";
import { permissionService } from "../../src/services/permissionService.js";
import { takeTurn } from "../../src/services/membershipService.js";
import { voiceModeration } from "../../src/services/voiceModeration.js";

const SPACE = "space-moderation";
const OTHER = "space-moderation-other";
const DAY = 86_400;
let server: FastifyInstance;
let channelId = "";
let voiceId = "";
let modRole = "";

const now = () => Math.floor(Date.now() / 1000);

type Who = { pubkey: string };
const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, who: Who, payload?: object) =>
  server.inject({ method, url, headers: { "x-auth-pubkey": who.pubkey }, ...(payload ? { payload } : {}) });
const mod = (method: "GET" | "POST" | "DELETE", path: string, who: Who, payload?: object, space = SPACE) =>
  call(method, `/spaces/${space}/moderation/${path}`, who, payload);

const ban = (who: Who, body: object = {}, target: Who = ZARA) => mod("POST", "bans", who, { pubkey: target.pubkey, ...body });
const mute = (who: Who, body: object = {}, target: Who = ZARA) =>
  mod("POST", "mutes", who, { pubkey: target.pubkey, durationSeconds: 600, ...body });
const standing = async (who: Who) => (await mod("GET", "me", who)).json().data;
const log = async (query = "") => (await mod("GET", `audit-log${query}`, LUNA)).json();
const entries = async (action: string) =>
  ((await log(`?action=${action}`)).data as Array<{ actorPubkey: string; targetPubkey: string; details: string | null }>).map(
    (e) => ({ actor: e.actorPubkey, target: e.targetPubkey, details: e.details ? JSON.parse(e.details) : null }),
  );
const isMember = async (who: Who, space = SPACE) =>
  (await db.select().from(spaceMembers).where(and(eq(spaceMembers.spaceId, space), eq(spaceMembers.pubkey, who.pubkey))))
    .length === 1;

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await db.execute(sql`DELETE FROM relay.groups WHERE group_id IN (${SPACE}, ${OTHER})`);
  await closeTestServer();
});
beforeEach(async () => {
  for (const fn of Object.values(lk)) fn.mockClear();
  lk.listRooms.mockResolvedValue([]);
  lk.listParticipants.mockResolvedValue([]);
  await db.execute(sql`DELETE FROM relay.groups WHERE group_id IN (${SPACE}, ${OTHER})`);
  for (const id of [SPACE, OTHER]) {
    const res = await call("POST", "/spaces", LUNA, { id, name: id, hostRelay: "wss://relay.example.com" });
    expect(res.statusCode).toBe(200);
  }
  await db.update(spaces).set({ listed: true }).where(eq(spaces.id, SPACE));
  for (const u of [MARCUS, SAGE, ZARA, DECKARD]) {
    await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: u.pubkey }).onConflictDoNothing();
  }
  modRole = (
    await roleService.createRole(SPACE, {
      name: "Mod",
      permissions: ["BAN_MEMBERS", "MUTE_MEMBERS", "MANAGE_MEMBERS", "MANAGE_MESSAGES"],
    })
  ).id;
  await roleService.assignRole(SPACE, DECKARD.pubkey, modRole);
  const defaults = (await roleService.listRoles(SPACE)).find((r) => r.isDefault)!;
  for (const u of [MARCUS, SAGE, ZARA, DECKARD]) await roleService.assignRole(SPACE, u.pubkey, defaults.id);
  const channel = async (type: string, label: string) =>
    (await call("POST", `/spaces/${SPACE}/channels`, LUNA, { type, label })).json().data.id as string;
  channelId = await channel("chat", "Basement");
  voiceId = await channel("voice", "Lounge");
});

describe("a ban", () => {
  it("takes the person out, keeps them out, and says so in the log", async () => {
    expect((await ban(DECKARD, { reason: "  spam links  " })).statusCode).toBe(200);
    expect(await isMember(ZARA)).toBe(false);
    const [{ memberCount }] = await db.select({ memberCount: spaces.memberCount }).from(spaces).where(eq(spaces.id, SPACE));
    expect(memberCount).toBe(4);

    const join = await call("POST", `/spaces/${SPACE}/members/me`, ZARA, {});
    expect([join.statusCode, join.json().code]).toEqual([403, "BANNED"]);
    const voice = await call("POST", "/voice/token", ZARA, { spaceId: SPACE, channelId: voiceId, supportsE2EE: true });
    expect(voice.statusCode).toBe(403);
    expect((await call("GET", "/spaces/my-spaces", ZARA)).json().data).toEqual([]);

    expect(await entries("ban")).toEqual([
      { actor: DECKARD.pubkey, target: ZARA.pubkey, details: { reason: "spam links" } },
    ]);
    expect(await standing(ZARA)).toEqual({ member: false, ban: { expiresAt: null }, mutes: [], reports: { review: false, open: 0 } });
  });

  it("takes them out of the relay's own group of the same id too", async () => {
    await db.execute(sql`INSERT INTO relay.groups (group_id) VALUES (${SPACE})`);
    for (const table of ["group_members", "group_roles"]) {
      await db.execute(sql`INSERT INTO ${sql.raw(`relay.${table}`)} (group_id, pubkey) VALUES (${SPACE}, ${ZARA.pubkey}), (${SPACE}, ${MARCUS.pubkey})`);
    }
    expect((await ban(LUNA)).statusCode).toBe(200);
    for (const table of ["group_members", "group_roles"]) {
      const left = (await db.execute(sql`SELECT pubkey FROM ${sql.raw(`relay.${table}`)} WHERE group_id = ${SPACE}`)) as unknown as Array<{ pubkey: string }>;
      expect(left.map((r) => r.pubkey), table).toEqual([MARCUS.pubkey]);
    }
  });

  it("takes their roles: they come back as anyone would, not as a moderator", async () => {
    expect((await ban(LUNA, {}, DECKARD)).statusCode).toBe(200);
    expect((await entries("ban"))[0].details).toEqual({ rolesRemoved: ["Mod"] });
    expect((await mod("DELETE", `bans/${DECKARD.pubkey}`, LUNA)).statusCode).toBe(200);
    expect((await call("POST", `/spaces/${SPACE}/members/me`, DECKARD, {})).statusCode).toBe(200);
    expect((await permissionService.check(SPACE, DECKARD.pubkey, "BAN_MEMBERS")).allowed).toBe(false);
    expect((await permissionService.check(SPACE, DECKARD.pubkey, "SEND_MESSAGES")).allowed).toBe(true);
  });

  it("works on someone who already left, or never joined", async () => {
    expect((await ban(DECKARD, {}, JAYDEE)).statusCode).toBe(200);
    expect((await call("POST", `/spaces/${SPACE}/members/me`, JAYDEE, {})).json().code).toBe("BANNED");
  });

  it("for a time: ends on its own, and then they can come back", async () => {
    const before = now();
    const res = await ban(DECKARD, { durationSeconds: 7 * DAY });
    const { expiresAt } = res.json().data;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 7 * DAY);
    expect(expiresAt).toBeLessThanOrEqual(now() + 7 * DAY);
    expect((await standing(ZARA)).ban).toEqual({ expiresAt });
    expect((await call("POST", `/spaces/${SPACE}/members/me`, ZARA, {})).statusCode).toBe(403);

    await db.update(bans).set({ expiresAt: now() - 1 }).where(eq(bans.pubkey, ZARA.pubkey));
    expect((await standing(ZARA)).ban).toBeNull();
    expect((await mod("GET", "bans", LUNA)).json().data).toEqual([]);
    expect((await call("POST", `/spaces/${SPACE}/members/me`, ZARA, {})).statusCode).toBe(200);
    expect(await isMember(ZARA)).toBe(true);
  });

  it("a second ban replaces the first, so it can be made shorter", async () => {
    await ban(DECKARD, { reason: "first" });
    const res = await ban(LUNA, { durationSeconds: DAY, reason: "second" });
    expect(res.statusCode).toBe(200);
    const list = (await mod("GET", "bans", LUNA)).json().data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ pubkey: ZARA.pubkey, reason: "second", bannedBy: LUNA.pubkey });
    expect(list[0].expiresAt).toBeGreaterThan(now());
    expect((await entries("ban"))[0].details).toMatchObject({ reason: "second", changed: true });
    // One lift is enough.
    await mod("DELETE", `bans/${ZARA.pubkey}`, LUNA);
    expect((await call("POST", `/spaces/${SPACE}/members/me`, ZARA, {})).statusCode).toBe(200);
  });

  it("refuses an end that is not a time ahead, and then removes nobody", async () => {
    for (const expiresAt of [now() - 60, 0, -5, (now() + DAY) * 1000, now() + 3651 * DAY]) {
      const res = await ban(LUNA, { expiresAt });
      expect([res.statusCode, res.json().code], String(expiresAt)).toEqual([400, "INVALID_EXPIRY"]);
    }
    for (const body of [{ expiresAt: now() + 60.5 }, { durationSeconds: 0 }, { durationSeconds: -1 }, { durationSeconds: 1.5 }, { reason: "x".repeat(501) }]) {
      expect((await ban(LUNA, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await isMember(ZARA)).toBe(true);
    expect(await db.select().from(bans)).toEqual([]);
    // What clients send today still works.
    expect((await ban(LUNA, { expiresAt: now() + DAY })).statusCode).toBe(200);
  });

  it("lifting one that isn't there is no action", async () => {
    expect((await mod("DELETE", `bans/${ZARA.pubkey}`, LUNA)).statusCode).toBe(200);
    expect(await entries("unban")).toEqual([]);
    // Neither is one that is over: its row can still be there.
    await ban(LUNA, { durationSeconds: DAY });
    await db.update(bans).set({ expiresAt: now() - 1 }).where(eq(bans.pubkey, ZARA.pubkey));
    expect((await mod("DELETE", `bans/${ZARA.pubkey}`, DECKARD)).statusCode).toBe(200);
    expect(await entries("unban")).toEqual([]);

    await ban(DECKARD);
    await mod("DELETE", `bans/${ZARA.pubkey}`, LUNA);
    expect(await entries("unban")).toEqual([{ actor: LUNA.pubkey, target: ZARA.pubkey, details: null }]);
  });

  it("holds against a membership row a racing join left behind", async () => {
    await ban(LUNA);
    await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: ZARA.pubkey });
    expect((await call("GET", "/spaces/my-spaces", ZARA)).json().data).toEqual([]);
    // Every list of members: the plain one, and the one with roles, whole and in pages.
    for (const list of ["members", "member-roles", "member-roles?limit=50"]) {
      const roster = (await call("GET", `/spaces/${SPACE}/${list}`, LUNA)).json().data as Array<{ pubkey: string }>;
      expect(roster.map((m) => m.pubkey), list).toContain(MARCUS.pubkey);
      expect(roster.map((m) => m.pubkey), list).not.toContain(ZARA.pubkey);
    }
    expect((await call("POST", `/spaces/${SPACE}/onboarding/submit`, ZARA, { answers: [] })).statusCode).toBe(403);
    expect((await call("POST", "/voice/token", ZARA, { spaceId: SPACE, channelId: voiceId, supportsE2EE: true })).statusCode).toBe(403);
    expect((await call("GET", `/voice/rooms/${SPACE}`, ZARA)).statusCode).toBe(403);
    expect((await standing(ZARA)).member).toBe(false);
  });
});

describe("a kick", () => {
  it("takes the person out, keeps the reason, and lets them back in", async () => {
    const res = await mod("POST", `kick/${ZARA.pubkey}`, DECKARD, { reason: "cool off" });
    expect(res.statusCode).toBe(200);
    expect(await isMember(ZARA)).toBe(false);
    expect(await entries("kick")).toEqual([{ actor: DECKARD.pubkey, target: ZARA.pubkey, details: { reason: "cool off" } }]);
    expect(await standing(ZARA)).toEqual({ member: false, ban: null, mutes: [], reports: { review: false, open: 0 } });
    expect((await call("POST", `/spaces/${SPACE}/members/me`, ZARA, {})).statusCode).toBe(200);
  });

  it("takes a moderator's roles: coming back, they are a member like any other", async () => {
    expect((await mod("POST", `kick/${DECKARD.pubkey}`, LUNA)).statusCode).toBe(200);
    expect(await entries("kick")).toEqual([
      { actor: LUNA.pubkey, target: DECKARD.pubkey, details: { rolesRemoved: ["Mod"] } },
    ]);
    expect((await call("POST", `/spaces/${SPACE}/members/me`, DECKARD, {})).statusCode).toBe(200);
    expect((await ban(DECKARD)).statusCode).toBe(403);
    expect(await isMember(ZARA)).toBe(true);
  });

  it("works without a body, as the apps send it today, and logs nothing for someone who isn't in", async () => {
    expect((await mod("POST", `kick/${ZARA.pubkey}`, DECKARD)).statusCode).toBe(200);
    expect((await mod("POST", `kick/${ZARA.pubkey}`, DECKARD)).statusCode).toBe(200);
    expect(await entries("kick")).toEqual([{ actor: DECKARD.pubkey, target: ZARA.pubkey, details: null }]);
  });
});

describe("a mute", () => {
  const KEPT = ["VIEW_CHANNEL", "READ_MESSAGE_HISTORY", "CONNECT"];
  const denied = async (who: Who, channel?: string) => {
    const out: string[] = [];
    for (const p of [...KNOWN_PERMISSIONS]) {
      if (!(await permissionService.check(SPACE, who.pubkey, p, channel)).allowed) out.push(p);
    }
    return out;
  };

  it("leaves reading and listening, and nothing else, a creator-made admin included", async () => {
    const admin = await roleService.createRole(SPACE, { name: "Boss", permissions: [], isAdmin: true });
    await roleService.assignRole(SPACE, SAGE.pubkey, admin.id);
    expect(await denied(SAGE)).toEqual([]);
    expect((await mute(LUNA, {}, SAGE)).statusCode).toBe(200);
    const all = [...KNOWN_PERMISSIONS];
    expect((await denied(SAGE)).sort()).toEqual(all.filter((p) => !KEPT.includes(p)).sort());
    expect((await permissionService.check(SPACE, SAGE.pubkey, "SEND_MESSAGES")).reason).toBe("Muted");
  });

  it("in one channel covers that channel only", async () => {
    const other = (await call("POST", `/spaces/${SPACE}/channels`, LUNA, { type: "chat", label: "Attic" })).json().data.id;
    expect((await mute(DECKARD, { channelId })).statusCode).toBe(200);
    const can = async (c?: string) => (await permissionService.check(SPACE, ZARA.pubkey, "SEND_MESSAGES", c)).allowed;
    expect([await can(channelId), await can(other), await can()]).toEqual([false, true, true]);
    expect(await standing(ZARA)).toEqual({
      member: true,
      ban: null,
      mutes: [{ channelId, expiresAt: expect.any(Number) }],
      reports: { review: false, open: 0 },
    });
    // The whole space on top: both are listed, the wider one decides.
    await mute(DECKARD);
    expect([await can(channelId), await can(other)]).toEqual([false, false]);
    expect((await standing(ZARA)).mutes).toHaveLength(2);
  });

  it("needs a channel of this space that the moderator can see", async () => {
    const foreign = (await call("POST", `/spaces/${OTHER}/channels`, LUNA, { type: "chat", label: "Elsewhere" })).json().data.id;
    expect((await mute(LUNA, { channelId: "nope" })).statusCode).toBe(404);
    expect((await mute(LUNA, { channelId: foreign })).statusCode).toBe(404);
    const defaults = (await roleService.listRoles(SPACE)).find((r) => r.isDefault)!;
    for (const roleId of [defaults.id, modRole]) {
      const res = await call("PUT", `/spaces/${SPACE}/roles/${roleId}/overrides/${channelId}`, LUNA, { allow: [], deny: ["VIEW_CHANNEL"] });
      expect(res.statusCode).toBe(200);
    }
    expect((await mute(DECKARD, { channelId })).statusCode).toBe(404);
    expect(await db.select().from(timedMutes)).toEqual([]);
  });

  it("a second one in the same place replaces the first; lifting it is logged", async () => {
    await mute(DECKARD, { durationSeconds: 3600, reason: "caps" });
    const second = (await mute(DECKARD, { durationSeconds: 60, reason: "caps again" })).json().data;
    const list = (await mod("GET", "mutes", LUNA)).json().data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: second.id, reason: "caps again", mutedBy: DECKARD.pubkey });
    expect((await entries("mute")).map((e) => e.details.changed)).toEqual([true, undefined]);

    expect((await mod("DELETE", `mutes/${second.id}`, LUNA)).statusCode).toBe(200);
    expect((await permissionService.check(SPACE, ZARA.pubkey, "SEND_MESSAGES")).allowed).toBe(true);
    expect(await entries("unmute")).toEqual([{ actor: LUNA.pubkey, target: ZARA.pubkey, details: null }]);
  });

  it("a moderator can't lift their own, or act while muted", async () => {
    // In one channel, so the space-wide permission to unmute is still theirs.
    const own = (await mute(LUNA, { channelId }, DECKARD)).json().data;
    const res = await mod("DELETE", `mutes/${own.id}`, DECKARD);
    expect(res.statusCode).toBe(403);
    expect((await mod("GET", "mutes", LUNA)).json().data).toHaveLength(1);

    await mute(LUNA, {}, DECKARD);
    expect((await ban(DECKARD)).statusCode).toBe(403);
    expect((await mod("POST", `kick/${ZARA.pubkey}`, DECKARD)).statusCode).toBe(403);
    expect((await mute(DECKARD)).statusCode).toBe(403);
    expect(await isMember(ZARA)).toBe(true);
  });

  it("is lifted only by someone who could have given it", async () => {
    await roleService.assignRole(SPACE, MARCUS.pubkey, modRole);
    const admin = (await roleService.listRoles(SPACE)).find((r) => r.isAdmin)!;
    for (const u of [SAGE, ZARA]) await roleService.assignRole(SPACE, u.pubkey, admin.id);
    const { id } = (await mute(ZARA, {}, DECKARD)).json().data;
    // A moderator of the same rank would free any other from any mute, whoever
    // gave it: even once that person is no longer above them.
    await db.delete(memberRoles).where(and(eq(memberRoles.pubkey, ZARA.pubkey), eq(memberRoles.roleId, admin.id)));
    const res = await mod("DELETE", `mutes/${id}`, MARCUS);
    expect([res.statusCode, res.json().code]).toEqual([403, "FORBIDDEN"]);
    expect((await standing(DECKARD)).mutes).toHaveLength(1);
    expect(await entries("unmute")).toEqual([]);

    expect((await mod("DELETE", `mutes/${id}`, SAGE)).statusCode).toBe(200);
    expect((await standing(DECKARD)).mutes).toEqual([]);
  });

  it("in one channel of an encrypted space works for voice only: nobody can tell where a sealed post is", async () => {
    const sealed = `e2e1-${"0123456789abcdef".repeat(2)}`;
    await call("POST", "/spaces", LUNA, { id: sealed, name: "sealed", hostRelay: "wss://relay.example.com" });
    await db.insert(spaceMembers).values({ spaceId: sealed, pubkey: ZARA.pubkey });
    const channel = async (type: string) =>
      (await call("POST", `/spaces/${sealed}/channels`, LUNA, { type, label: type })).json().data.id as string;
    const muted = (body: object) => mod("POST", "mutes", LUNA, { pubkey: ZARA.pubkey, durationSeconds: 600, ...body }, sealed);

    const refused = await muted({ channelId: await channel("chat") });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("CHANNEL_SEALED");
    expect((await muted({ channelId: await channel("voice") })).statusCode).toBe(200);
    expect((await muted({})).statusCode).toBe(200);
  });

  it("gives a voice token that can listen and not speak", async () => {
    const token = () => call("POST", "/voice/token", ZARA, { spaceId: SPACE, channelId: voiceId, supportsE2EE: true });
    expect((await token()).statusCode).toBe(200);
    await mute(DECKARD, { channelId: voiceId });
    expect((await token()).statusCode).toBe(200);
    const [before, after] = lk.generateToken.mock.calls.map((c) => c[3] as { canPublish: boolean; canPublishData: boolean });
    expect(before).toMatchObject({ canPublish: true, canPublishData: true });
    // Data is how "listen together" reaches a room: invites, what plays, reactions.
    expect(after).toMatchObject({ canPublish: false, canPublishData: false, canSubscribe: true, canPublishSources: [] });
  });

  it("ends on its own", async () => {
    await mute(DECKARD);
    await db.update(timedMutes).set({ expiresAt: now() - 1 });
    expect((await permissionService.check(SPACE, ZARA.pubkey, "SEND_MESSAGES")).allowed).toBe(true);
    expect((await standing(ZARA)).mutes).toEqual([]);
  });

  it("can't last longer than a year", async () => {
    expect((await mute(LUNA, { durationSeconds: 366 * DAY })).statusCode).toBe(400);
  });
});

describe("someone in a voice room, with every device they are there with", () => {
  const phone = `${ZARA.pubkey}:phone`;
  const desktop = `${ZARA.pubkey}:desktop`;
  beforeEach(() => {
    lk.listRooms.mockResolvedValue([{ name: `${SPACE}:${voiceId}` }, { name: "dm:abc" }, { name: `${OTHER}:zzz` }]);
    lk.listParticipants.mockResolvedValue([phone, MARCUS.pubkey, desktop].map((identity) => ({ identity })));
  });

  it("is taken out by a ban and by a kick, of this space's rooms only", async () => {
    await ban(DECKARD);
    await voiceModeration.settled();
    expect(lk.removeParticipant.mock.calls).toEqual([[`${SPACE}:${voiceId}`, phone], [`${SPACE}:${voiceId}`, desktop]]);
    lk.removeParticipant.mockClear();
    await mod("POST", `kick/${MARCUS.pubkey}`, DECKARD);
    await voiceModeration.settled();
    expect(lk.removeParticipant.mock.calls).toEqual([[`${SPACE}:${voiceId}`, MARCUS.pubkey]]);
  });

  it("is silenced by a mute and given back their voice by an unmute", async () => {
    const allowed = () => lk.setPermission.mock.calls.map(([room, who, grants]) => [room, who, (grants as { canPublish: boolean }).canPublish]);
    const { id } = (await mute(DECKARD)).json().data;
    await voiceModeration.settled();
    expect(allowed()).toEqual([[`${SPACE}:${voiceId}`, phone, false], [`${SPACE}:${voiceId}`, desktop, false]]);
    expect(lk.setPermission.mock.calls[0]![2]).toMatchObject({ canSubscribe: true, canPublishData: false });
    lk.setPermission.mockClear();
    await mod("DELETE", `mutes/${id}`, DECKARD);
    await voiceModeration.settled();
    expect(allowed()).toEqual([[`${SPACE}:${voiceId}`, phone, true], [`${SPACE}:${voiceId}`, desktop, true]]);
  });

  it("one device that has just left, or that LiveKit fails on, doesn't keep the other in", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    lk.removeParticipant.mockRejectedValueOnce(Object.assign(new Error("participant does not exist"), { code: "not_found", status: 404 }));
    await ban(DECKARD);
    await voiceModeration.settled();
    expect(lk.removeParticipant.mock.calls.map(([, who]) => who)).toEqual([phone, desktop]);
    expect(warn).not.toHaveBeenCalled();

    lk.setPermission.mockRejectedValueOnce(new Error("deadline exceeded"));
    lk.listParticipants.mockResolvedValue([`${MARCUS.pubkey}:phone`, `${MARCUS.pubkey}:web`].map((identity) => ({ identity })));
    await mute(DECKARD, {}, MARCUS);
    await voiceModeration.settled();
    expect(lk.setPermission.mock.calls.map(([, who]) => who)).toEqual([`${MARCUS.pubkey}:phone`, `${MARCUS.pubkey}:web`]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("a ban still stands when LiveKit is down", async () => {
    lk.listRooms.mockRejectedValue(new Error("connect ECONNREFUSED"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await ban(DECKARD)).statusCode).toBe(200);
    await voiceModeration.settled();
    expect(await isMember(ZARA)).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("your own standing", () => {
  it("never says who did it or why, and an unknown space answers like any other", async () => {
    await ban(DECKARD, { reason: "private note" });
    const res = await mod("GET", "me", ZARA);
    expect(res.body).not.toContain("private note");
    expect(res.body).not.toContain(DECKARD.pubkey);
    const out = { member: false, ban: null, mutes: [], reports: { review: false, open: 0 } };
    expect(await standing(JAYDEE)).toEqual(out);
    expect((await mod("GET", "me", JAYDEE, undefined, "no-such-space")).json().data).toEqual(out);
    expect((await server.inject({ method: "GET", url: `/spaces/${SPACE}/moderation/me` })).statusCode).toBe(401);
  });
});

describe("the log", () => {
  it("records role changes with what they gave and took", async () => {
    const created = (await call("POST", `/spaces/${SPACE}/roles`, LUNA, { name: "Helper", permissions: ["MUTE_MEMBERS"] })).json().data;
    await call("PATCH", `/spaces/${SPACE}/roles/${created.id}`, LUNA, { name: "Helpers", permissions: ["PIN_MESSAGES"] });
    // A colour alone changes nobody's power.
    await call("PATCH", `/spaces/${SPACE}/roles/${created.id}`, LUNA, { color: "#ffffff" });
    await call("POST", `/spaces/${SPACE}/members/${MARCUS.pubkey}/roles`, LUNA, { roleId: created.id });
    await call("POST", `/spaces/${SPACE}/members/${MARCUS.pubkey}/roles`, LUNA, { roleId: created.id });
    await call("DELETE", `/spaces/${SPACE}/members/${MARCUS.pubkey}/roles/${created.id}`, LUNA);
    await call("DELETE", `/spaces/${SPACE}/roles/${created.id}`, LUNA);
    const rows = (await log("?action=role_create,role_update,role_assign,role_remove,role_delete")).data as Array<{
      action: string;
      targetPubkey: string | null;
      details: string;
    }>;
    expect(rows.map((r) => r.action)).toEqual(["role_delete", "role_remove", "role_assign", "role_update", "role_create"]);
    expect(JSON.parse(rows[3].details)).toEqual({
      roleId: created.id,
      role: "Helpers",
      previousName: "Helper",
      granted: ["PIN_MESSAGES"],
      revoked: ["MUTE_MEMBERS"],
    });
    expect(rows[2].targetPubkey).toBe(MARCUS.pubkey);
  });

  it("pages without gaps or repeats, filters, and refuses an unknown filter", async () => {
    for (let i = 0; i < 5; i++) {
      await db.insert(moderationAuditLog).values({
        id: `row-${i}`,
        spaceId: SPACE,
        actorPubkey: i % 2 ? LUNA.pubkey : DECKARD.pubkey,
        action: i % 2 ? "kick" : "ban",
        targetPubkey: ZARA.pubkey,
        createdAt: new Date(1_700_000_000_000),
      });
    }
    const seen: string[] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const page = await log(`?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.data.map((r: { id: string }) => r.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(["row-4", "row-3", "row-2", "row-1", "row-0"]);
    expect((await log(`?actor=${LUNA.pubkey}`)).data.map((r: { id: string }) => r.id)).toEqual(["row-3", "row-1"]);
    expect((await log(`?action=ban&target=${ZARA.pubkey}`)).data).toHaveLength(3);
    expect((await log(`?target=${MARCUS.pubkey}`)).data).toEqual([]);
    expect((await mod("GET", "audit-log?action=ban,explode", LUNA)).statusCode).toBe(400);
  });

  it("is for moderators, and an entry of another space is no cursor", async () => {
    await ban(DECKARD);
    const { data } = await log();
    expect((await mod("GET", "audit-log", DECKARD)).statusCode).toBe(200);
    expect((await mod("GET", "audit-log", MARCUS)).statusCode).toBe(403);
    const elsewhere = await mod("GET", `audit-log?cursor=${data[0].id}`, LUNA, undefined, OTHER);
    expect(elsewhere.json()).toEqual({ data: [], nextCursor: null });
  });
});

describe("a role made just now", () => {
  const positions = async () =>
    (await roleService.listRoles(SPACE)).map((r) => [r.name, r.position] as const);

  it("outranks ordinary members at once, and not the roles above it", async () => {
    const role = (await call("POST", `/spaces/${SPACE}/roles`, LUNA, { name: "New mod", permissions: ["BAN_MEMBERS", "MUTE_MEMBERS", "MANAGE_MEMBERS", "MANAGE_ROLES"] })).json().data;
    await call("POST", `/spaces/${SPACE}/members/${SAGE.pubkey}/roles`, LUNA, { roleId: role.id });
    expect((await mute(SAGE)).statusCode).toBe(200);
    expect((await mod("POST", `kick/${MARCUS.pubkey}`, SAGE)).statusCode).toBe(200);
    expect((await ban(SAGE)).statusCode).toBe(200);
    expect((await ban(SAGE, {}, DECKARD)).statusCode).toBe(403);
    // Nor may its holders rewrite it: it is their own rank.
    expect((await call("PATCH", `/spaces/${SPACE}/roles/${role.id}`, SAGE, { name: "Boss" })).statusCode).toBe(403);
  });

  it("lands under every other role and above the default one, which stays last", async () => {
    expect(await positions()).toEqual([["Admin", 0], ["Mod", 1], ["Member", 2]]);
    const [a, b] = await Promise.all(["A", "B"].map((name) => roleService.createRole(SPACE, { name, permissions: [] })));
    expect((await positions()).map(([, p]) => p)).toEqual([0, 1, 2, 3, 4]);
    expect((await positions())[4][0]).toBe("Member");

    // A list that forgets some and puts the default one first.
    const all = await roleService.listRoles(SPACE);
    const id = (name: string) => all.find((r) => r.name === name)!.id;
    await roleService.reorderRoles(SPACE, [id("Member"), id("Admin"), b.id]);
    const after = await positions();
    expect(after.map(([n]) => n).slice(0, 2)).toEqual(["Admin", "B"]);
    expect(after.map(([n]) => n).slice(2, 4).sort()).toEqual(["A", "Mod"]);
    expect(after[4]).toEqual(["Member", 4]);
    expect(a.name).toBe("A");
  });
});

describe("a role someone lost", () => {
  const rolesOf = async (who: Who) => (await roleService.getMemberRoles(SPACE, who.pubkey)).map((r) => r.name);
  const invite = async (who: Who, roleId: string) =>
    (await call("POST", "/invites", who, { spaceId: SPACE, autoAssignRole: roleId })).json().data.code as string;
  const redeem = (who: Who, code: string) => call("POST", `/invites/${code}/redeem`, who);
  let helper = "";
  beforeEach(async () => {
    helper = (await roleService.createRole(SPACE, { name: "Helper", permissions: ["MANAGE_MESSAGES"] })).id;
  });

  it("doesn't come back through an invite they made while they had it", async () => {
    const code = await invite(DECKARD, helper);
    expect((await redeem(JAYDEE, code)).statusCode).toBe(200);
    expect(await rolesOf(JAYDEE)).toEqual(["Helper"]);

    await mod("POST", `kick/${DECKARD.pubkey}`, LUNA);
    expect((await redeem(DECKARD, code)).statusCode).toBe(200);
    expect(await rolesOf(DECKARD)).toEqual(["Member"]);
  });

  it("isn't handed to a friend by someone who is muted or was demoted", async () => {
    const code = await invite(DECKARD, helper);
    await mute(LUNA, {}, DECKARD);
    await redeem(JAYDEE, code);
    expect(await rolesOf(JAYDEE)).toEqual(["Member"]);

    await mod("POST", `kick/${JAYDEE.pubkey}`, LUNA);
    await db.delete(timedMutes);
    await call("DELETE", `/spaces/${SPACE}/members/${DECKARD.pubkey}/roles/${modRole}`, LUNA);
    await redeem(JAYDEE, code);
    expect(await rolesOf(JAYDEE)).toEqual(["Member"]);
  });

  it("still comes with an invite of someone who may give it", async () => {
    const code = await invite(LUNA, helper);
    await redeem(JAYDEE, code);
    expect(await rolesOf(JAYDEE)).toEqual(["Helper"]);
  });

  it("can't be left waiting for someone who is out", async () => {
    const give = (who: Who) => call("POST", `/spaces/${SPACE}/members/${who.pubkey}/roles`, LUNA, { roleId: helper });
    await mod("POST", `kick/${ZARA.pubkey}`, DECKARD);
    await ban(DECKARD, {}, MARCUS);
    for (const who of [ZARA, MARCUS, JAYDEE]) {
      const res = await give(who);
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("NOT_A_MEMBER");
      expect(await rolesOf(who)).toEqual([]);
    }
    expect(await entries("role_assign")).toEqual([]);
    expect((await give(SAGE)).statusCode).toBe(200);
    expect(await rolesOf(SAGE)).toContain("Helper");
  });
});

describe("a ban and a kick at the same moment", () => {
  it("both go through", async () => {
    for (let round = 0; round < 15; round++) {
      await db.delete(bans);
      await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: ZARA.pubkey }).onConflictDoNothing();
      await roleService.assignRole(SPACE, ZARA.pubkey, modRole);
      const answers = await Promise.all([ban(LUNA), mod("POST", `kick/${ZARA.pubkey}`, LUNA), ban(LUNA, { reason: "again" })]);
      expect(answers.map((r) => r.statusCode)).toEqual([200, 200, 200]);
      expect(await isMember(ZARA)).toBe(false);
    }
  });
});

/** The two ways a moderator puts ZARA out. */
const PUT_OUT = [
  ["a kick", () => mod("POST", `kick/${ZARA.pubkey}`, LUNA)],
  ["a ban", () => ban(LUNA)],
] as const;

describe("a role given at the moment someone is put out", () => {
  const rolesOf = async (who: Who) => (await roleService.getMemberRoles(SPACE, who.pubkey)).map((r) => r.name);
  let helper = "";
  let question = "";
  let answer = "";
  beforeEach(async () => {
    helper = (await roleService.createRole(SPACE, { name: "Helper", permissions: ["MANAGE_MESSAGES"] })).id;
    const made = async (path: string, payload: object) =>
      (await call("POST", `/spaces/${SPACE}/onboarding/${path}`, LUNA, payload)).json().data.id as string;
    question = await made("questions", { title: "Will you help?" });
    answer = await made(`questions/${question}/answers`, { label: "Yes" });
    const mapped = await call("PUT", `/spaces/${SPACE}/onboarding/answers/${answer}/mappings`, LUNA, { mappings: [{ roleId: helper }] });
    expect(mapped.statusCode).toBe(200);
  });

  const GIVEN = [
    ["by a moderator", () => call("POST", `/spaces/${SPACE}/members/${ZARA.pubkey}/roles`, LUNA, { roleId: helper }), 404],
    [
      "for an answer of their own",
      () => call("POST", `/spaces/${SPACE}/onboarding/submit`, ZARA, { answers: [{ questionId: question, answerIds: [answer] }] }),
      403,
    ],
  ] as const;

  describe.each(GIVEN)("%s", (_how, give, refusal) => {
    describe.each(PUT_OUT)("and %s", (_way, putOut) => {
      it("goes with them when the role had its turn first", async () => {
        // ZARA was found in the space, and the role waits to be written.
        const role = await hold(sql`SELECT 1 FROM app.space_roles WHERE id = ${helper} FOR UPDATE`);
        const giving = give();
        await waiting();
        const removing = putOut();
        await Promise.race([removing, waiting(2)]);
        await role.letGo();

        expect((await giving).statusCode).toBe(200);
        expect((await removing).statusCode).toBe(200);
        expect(await isMember(ZARA)).toBe(false);
        expect(await rolesOf(ZARA)).toEqual([]);
      });

      it("is refused when they were put out first", async () => {
        // They are out, and the log's entry about it is still to be written.
        const log = await hold(sql`LOCK TABLE app.moderation_audit_log IN SHARE MODE`);
        const removing = putOut();
        await waiting();
        const giving = give();
        await Promise.race([giving, waiting(2)]);
        await log.letGo();

        expect((await removing).statusCode).toBe(200);
        expect((await giving).statusCode).toBe(refusal);
        expect(await rolesOf(ZARA)).toEqual([]);
        expect(await entries("role_assign")).toEqual([]);
      });
    });
  });

  it("is on record with the role, by whoever gave it", async () => {
    const res = await call("POST", `/spaces/${SPACE}/members/${ZARA.pubkey}/roles`, LUNA, { roleId: helper });
    expect(res.statusCode).toBe(200);
    expect(await rolesOf(ZARA)).toContain("Helper");
    expect(await entries("role_assign")).toEqual([
      { actor: LUNA.pubkey, target: ZARA.pubkey, details: { roleId: helper, role: "Helper" } },
    ]);
    // A second time it is theirs already: nothing to give, nothing to record.
    await call("POST", `/spaces/${SPACE}/members/${ZARA.pubkey}/roles`, LUNA, { roleId: helper });
    expect(await entries("role_assign")).toHaveLength(1);
  });
});

describe.each(PUT_OUT)("%s at the moment they leave by themselves", (_way, putOut) => {
  it("doesn't leave the two waiting for each other", async () => {
    // Leaving holds the space's row and waits to take their roles away.
    const roles = await hold(sql`LOCK TABLE app.member_roles IN SHARE MODE`);
    const leaving = call("DELETE", `/spaces/${SPACE}/members/me`, ZARA);
    await waiting();
    const removing = putOut();
    await waiting(2);
    await roles.letGo();

    expect([(await leaving).statusCode, (await removing).statusCode]).toEqual([200, 200]);
    expect(await isMember(ZARA)).toBe(false);
    expect(await db.select().from(memberRoles).where(and(eq(memberRoles.spaceId, SPACE), eq(memberRoles.pubkey, ZARA.pubkey)))).toEqual([]);
  });
});

describe("what someone above you decided", () => {
  const lift = (who: Who, target: Who = ZARA) => mod("DELETE", `bans/${target.pubkey}`, who);
  const refused = async (res: Awaited<ReturnType<typeof ban>>, what: string) => {
    expect([res.statusCode, res.json().code], what).toEqual([403, "DECIDED_ABOVE"]);
    expect(res.json().error, what).toMatch(/above you/);
  };
  let boss = "";
  beforeEach(async () => {
    boss = (await roleService.listRoles(SPACE)).find((r) => r.isAdmin)!.id;
    await roleService.assignRole(SPACE, SAGE.pubkey, boss);
    await roleService.assignRole(SPACE, MARCUS.pubkey, modRole);
  });

  it("a ban by the creator or an admin is neither lifted nor cut short by a moderator", async () => {
    for (const above of [LUNA, SAGE]) {
      expect((await ban(above, { reason: "for good" })).statusCode).toBe(200);
      await refused(await lift(DECKARD), "lift");
      await refused(await ban(DECKARD, { durationSeconds: 1 }), "cut short");
      await refused(await ban(DECKARD, { reason: "mine now" }), "take over");
      const [row] = (await mod("GET", "bans", LUNA)).json().data;
      expect(row).toMatchObject({ bannedBy: above.pubkey, reason: "for good", expiresAt: null });
      expect((await call("POST", `/spaces/${SPACE}/members/me`, ZARA, {})).json().code).toBe("BANNED");
      // The creator can undo anyone's.
      expect((await lift(LUNA)).statusCode).toBe(200);
    }
    // A refusal is no action, so the log knows nothing of them.
    expect((await entries("ban")).map((e) => e.actor)).toEqual([SAGE.pubkey, LUNA.pubkey]);
    expect((await entries("unban")).map((e) => e.actor)).toEqual([LUNA.pubkey, LUNA.pubkey]);

    // An admin is above a moderator, not above the creator.
    await ban(LUNA);
    await refused(await lift(SAGE), "an admin, the creator's");
    await refused(await ban(SAGE, { durationSeconds: 1 }), "an admin, over the creator's");
  });

  it("their own, an equal's and a lower one's are theirs to change", async () => {
    await ban(DECKARD);
    expect((await ban(DECKARD, { durationSeconds: DAY })).statusCode).toBe(200);
    expect((await ban(MARCUS, { durationSeconds: 2 * DAY })).statusCode).toBe(200);
    expect((await lift(DECKARD)).statusCode).toBe(200);
    await ban(DECKARD);
    expect((await lift(SAGE)).statusCode).toBe(200);
  });

  it("holds only while they are above: not after they left or lost the role", async () => {
    await ban(SAGE);
    await refused(await lift(DECKARD), "while an admin");
    await db.delete(memberRoles).where(and(eq(memberRoles.pubkey, SAGE.pubkey), eq(memberRoles.roleId, boss)));
    expect((await lift(DECKARD)).statusCode).toBe(200);
  });

  it("a ban that is over holds nobody back", async () => {
    await ban(LUNA, { durationSeconds: DAY });
    await db.update(bans).set({ expiresAt: now() - 1 }).where(eq(bans.pubkey, ZARA.pubkey));
    expect((await ban(DECKARD, { durationSeconds: DAY })).statusCode).toBe(200);
    expect((await mod("GET", "bans", LUNA)).json().data[0].bannedBy).toBe(DECKARD.pubkey);
  });

  it("the same for a mute, where it was given", async () => {
    const { id } = (await mute(LUNA, { durationSeconds: DAY })).json().data;
    await refused(await mod("DELETE", `mutes/${id}`, DECKARD), "lift");
    await refused(await mute(DECKARD, { durationSeconds: 1 }), "cut short");
    // One in a channel is another place, and theirs to give and to lift.
    const own = await mute(DECKARD, { channelId });
    expect(own.statusCode).toBe(200);
    expect((await mod("DELETE", `mutes/${own.json().data.id}`, MARCUS)).statusCode).toBe(200);
    expect((await standing(ZARA)).mutes).toEqual([{ channelId: null, expiresAt: expect.any(Number) }]);

    await db.update(timedMutes).set({ expiresAt: now() - 1 }).where(eq(timedMutes.id, id));
    expect((await mute(DECKARD, { durationSeconds: 60 })).statusCode).toBe(200);
  });

  describe("at the moment it is decided", () => {
    /** `undo` is asked for just before the creator's decision `above` and gets its turn after it. */
    const lateFor = async (target: Who, above: SQL, undo: () => ReturnType<typeof ban>) => {
      const turn = await hold((tx) => takeTurn(tx, SPACE, target.pubkey), above);
      const undoing = undo();
      await Promise.race([undoing, waiting()]);
      await turn.letGo();
      return undoing;
    };
    const banned = (who: Who) =>
      sql`INSERT INTO app.bans (id, space_id, pubkey, banned_by) VALUES ('above', ${SPACE}, ${who.pubkey}, ${LUNA.pubkey})`;
    const muted = (who: Who) =>
      sql`INSERT INTO app.timed_mutes (id, space_id, pubkey, muted_by, expires_at) VALUES ('above', ${SPACE}, ${who.pubkey}, ${LUNA.pubkey}, ${now() + DAY})`;

    it.each([
      ["lifts", () => lift(DECKARD)],
      ["cuts short", () => ban(DECKARD, { durationSeconds: 1 })],
    ])("a moderator who %s a ban at that moment is refused", async (_, undo) => {
      await refused(await lateFor(ZARA, banned(ZARA), undo), "undone");
      expect((await mod("GET", "bans", LUNA)).json().data).toMatchObject([{ id: "above", bannedBy: LUNA.pubkey, expiresAt: null }]);
    });

    it("a moderator doesn't slip out of their own ban either", async () => {
      await refused(await lateFor(DECKARD, banned(DECKARD), () => lift(DECKARD, DECKARD)), "undone");
      expect((await standing(DECKARD)).ban).toEqual({ expiresAt: null });
    });

    it("nor cuts a mute short", async () => {
      await refused(await lateFor(ZARA, muted(ZARA), () => mute(DECKARD, { durationSeconds: 1 })), "cut short");
      expect((await mod("GET", "mutes", LUNA)).json().data).toMatchObject([{ id: "above", mutedBy: LUNA.pubkey }]);
    });
  });

  it("someone they muted can still be banned: that is a decision of its own", async () => {
    await mute(LUNA, { durationSeconds: DAY });
    expect((await ban(DECKARD)).statusCode).toBe(200);
    expect((await lift(DECKARD)).statusCode).toBe(200);
    expect((await standing(ZARA)).mutes).toHaveLength(1);
  });
});

describe("rank", () => {
  it("nobody moderates the creator, an equal, or themselves", async () => {
    await roleService.assignRole(SPACE, MARCUS.pubkey, modRole);
    for (const target of [LUNA, MARCUS, DECKARD]) {
      expect((await ban(DECKARD, {}, target)).statusCode).toBe(403);
      expect((await mute(DECKARD, {}, target)).statusCode).toBe(403);
      expect((await mod("POST", `kick/${target.pubkey}`, DECKARD)).statusCode).toBe(403);
    }
    expect((await db.select().from(memberRoles).where(eq(memberRoles.roleId, modRole)))).toHaveLength(2);
    expect(await db.select().from(moderationAuditLog)).toEqual([]);
  });
});
