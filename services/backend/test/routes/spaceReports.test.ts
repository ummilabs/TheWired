/**
 * What a space's moderators hear of the reports about it (docs/MODERATION.md
 * § Reports in a space): where a report lands, who gets to see it and how
 * much of it, what settling closes, the log it leaves and the push.
 *
 * LUNA created the space, DECKARD is a moderator, MARCUS and SAGE are members
 * who report, ZARA is the one they report, JAYDEE is outside.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";

vi.mock("../../src/services/livekitService.js", () => ({
  livekitService: {
    listRooms: vi.fn(async () => []),
    listParticipants: vi.fn(async () => []),
    removeParticipant: vi.fn(async () => ({})),
    setPermission: vi.fn(async () => ({})),
    createRoom: vi.fn(async () => ({})),
    generateToken: vi.fn(async () => "mock.jwt"),
    getClientUrl: () => "wss://livekit.test",
  },
}));

import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import { finalizeEvent, getPublicKey } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { deleteRelayEventsByPubkey, insertRelayEvent, resetRelayModeration } from "../helpers/relayEvents.js";
import { LUNA, MARCUS, SAGE, ZARA, DECKARD, JAYDEE, type TestUser } from "../helpers/testUsers.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { notificationQueue, pushDevices } from "../../src/db/schema/notifications.js";
import { channelOverrides } from "../../src/db/schema/permissions.js";
import { reports, spaceReports } from "../../src/db/schema/reports.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { parseReportEvent } from "../../src/lib/reports/reportInput.js";
import { reportService } from "../../src/services/reportService.js";
import { roleService } from "../../src/services/roleService.js";
import { flushSpaceSignal, resetSpaceSignalForTests, setSpaceSignalPublisherForTests, type SpaceSignalEvent } from "../../src/services/spaceSignalService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { processEvent } from "../../src/workers/ingestHandlers.js";

const SPACE = "space-reports";
const OTHER = "space-reports-other";
const FOUR = ["BAN_MEMBERS", "MUTE_MEMBERS", "MANAGE_MEMBERS", "MANAGE_MESSAGES"];
const DAY = 86_400;
const own = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };

type Who = { pubkey: string };
let server: FastifyInstance;
let basement = "";
let backroom = "";
let lounge = "";
let modRole = "";
let everyone = "";
let seq = 0;

const mutable = config as unknown as { adminPubkeys: string[]; reportsMaxOpenPerReporter: number; ingestSecretKey: string };
const saved = { ...mutable, adminPubkeys: [...config.adminPubkeys] };
const nudges: SpaceSignalEvent[] = [];
let restorePublisher: () => void;

const now = () => Math.floor(Date.now() / 1000);
const hex = (text: string) => createHash("sha256").update(`space-reports:${text}`).digest("hex");
/** Someone new, with a key of their own. */
function person(name: string): TestUser {
  const secretKey = Uint8Array.from(Buffer.from(hex(`person:${name}`), "hex"));
  return { name, secretKey, pubkey: getPublicKey(secretKey) };
}
const EXTRA = Array.from({ length: 26 }, (_, i) => person(`extra-${i}`));

const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, who: Who | null, payload?: object) =>
  server.inject({ method, url, headers: who ? { "x-auth-pubkey": who.pubkey } : {}, ...(payload ? { payload } : {}) });
const mod = (method: "GET" | "POST" | "DELETE", path: string, who: Who | null, payload?: object, space = SPACE) =>
  call(method, `/spaces/${space}/moderation/${path}`, who, payload);

interface Item {
  id: string; key: string; targetType: string; targetEventId?: string; targetPubkey?: string; channelId?: string; targetKind?: number;
  reasons: Array<{ category: string; count: number }>; reporters: number; firstAt: string; lastAt: string; gone: boolean; member: boolean;
}
async function list(who: Who, space = SPACE, query = ""): Promise<Item[]> {
  const res = await mod("GET", `reports${query}`, who, undefined, space);
  expect(res.statusCode).toBe(200);
  return res.json().data;
}
/** Whom the open reports `who` sees are about, or which posts. */
const sees = async (who: Who, space = SPACE) => (await list(who, space)).map((r) => r.targetEventId ?? r.targetPubkey ?? r.key);
const settle = (who: Who, id: string, outcome: string, space = SPACE) =>
  mod("POST", `reports/${id}/settle`, who, { outcome }, space);
const settled = async (who: Who = LUNA) =>
  ((await mod("GET", "audit-log?action=report_settle", who)).json().data as Array<{ actorPubkey: string; targetPubkey: string | null; details: string }>).map(
    (e) => ({ actor: e.actorPubkey, target: e.targetPubkey, ...JSON.parse(e.details) }),
  );
/** What the log says was settled. The rank kept with each entry has tests of its own ("the log"). */
const log = async (who: Who = LUNA) => (await settled(who)).map(({ targetRank: _kept, ...entry }) => entry);
const copies = (space = SPACE) => db.select().from(spaceReports).where(eq(spaceReports.spaceId, space)).orderBy(asc(spaceReports.createdAt));
const pushes = async () =>
  (await db.select().from(notificationQueue).where(eq(notificationQueue.type, "space_report")).orderBy(asc(notificationQueue.createdAt))).map((q) => ({
    ...q, data: JSON.parse(q.data ?? "null"),
  }));
const told = async () => (await pushes()).map((q) => q.pubkey).sort();
const pks = (...who: Who[]) => who.map((w) => w.pubkey).sort();

/** A post the relay holds. */
async function posted(author: TestUser, over: { spaces?: string[]; channel?: string; kind?: number; d?: string; at?: number } = {}) {
  const ev = finalizeEvent(
    {
      kind: over.kind ?? 9, created_at: over.at ?? now() - 1000 + seq, content: `words ${seq++}`,
      tags: [
        ...(over.spaces ?? [SPACE]).map((s) => ["h", s]),
        ...(over.channel ? [["channel", over.channel]] : []),
        ...(over.d ? [["d", over.d]] : []),
      ],
    },
    author.secretKey,
  );
  await insertRelayEvent(ev);
  return ev;
}
type Target =
  | { event: string; by?: Who; kind?: number; coordinate?: string; space?: string }
  | { user: Who; space?: string }
  | { room?: string; space?: string; user?: Who }
  | { wrap: string; user: Who };

/** The kind 1984 a member signs. */
function reportEvent(who: TestUser, target: Target, category = "spam", note = "") {
  const type = "event" in target ? "event" : "wrap" in target ? "dm" : "room" in target ? "voice" : "user";
  const tags: string[][] = [["L", "app.soot.report"], ["l", category, "app.soot.report"], ["L", "app.soot.report.target"], ["l", type, "app.soot.report.target"]];
  if ("event" in target) {
    tags.push(["e", target.event, "spam"], ["k", String(target.kind ?? 9)]);
    if (target.by) tags.push(["p", target.by.pubkey, "spam"]);
    if (target.coordinate) tags.push(["a", target.coordinate, "spam"]);
  } else if (target.user) tags.push(["p", target.user.pubkey, "spam"]);
  if ("room" in target && target.room) tags.push(["room", target.room]);
  if ("wrap" in target) tags.push(["wrap", target.wrap]);
  else if (target.space) tags.push(["space", target.space]);
  return finalizeEvent({ kind: 1984, created_at: now() - 500 + seq++, content: note, tags }, who.secretKey);
}
/** File it as the relay's reports are filed, and wait for the pushes. */
async function file(ev: ReturnType<typeof reportEvent>) {
  const filed = await reportService.file(parseReportEvent(ev)!);
  await filed.notified;
  return filed;
}
const report = (who: TestUser, target: Target, category?: string, note?: string) => file(reportEvent(who, target, category, note));

async function join(space: string, ...who: Who[]) {
  for (const u of who) await db.insert(spaceMembers).values({ spaceId: space, pubkey: u.pubkey }).onConflictDoNothing();
}
async function moderator(who: Who, permissions: string[], over: { isAdmin?: boolean } = {}) {
  const role = await roleService.createRole(SPACE, { name: `r${seq++}`, permissions, ...over });
  await join(SPACE, who);
  await roleService.assignRole(SPACE, who.pubkey, role.id);
  return role.id;
}
const override = (roleId: string, channelId: string, permission: string, effect: "allow" | "deny") =>
  db.insert(channelOverrides).values({ roleId, channelId, permission, effect });
async function suspend(who: Who, mode: "suspended" | "shadowed") {
  await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by, mode) VALUES (${who.pubkey}, 'admin', ${mode})`);
  suspensionService.invalidate();
}
/** The relay takes a post away, as it does for a kind 5 or 9005. */
async function removed(id: string, author: Who, by: Who) {
  await db.execute(sql`DELETE FROM relay.events WHERE id = ${id}`);
  await db.execute(sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${id}, ${author.pubkey}, ${by.pubkey})`);
}
async function moderatorDeletes(who: TestUser, author: Who, ...ids: string[]) {
  for (const id of ids) await removed(id, author, who);
  const ev = finalizeEvent({ kind: 9005, created_at: now(), content: "", tags: [["h", SPACE], ...ids.map((id) => ["e", id])] }, who.secretKey);
  await processEvent(ev, own);
  return ev;
}

const cast = [LUNA, MARCUS, SAGE, ZARA, DECKARD, JAYDEE, ...EXTRA];
async function clean() {
  await deleteRelayEventsByPubkey(cast.map((u) => u.pubkey));
  await db.execute(sql`DELETE FROM relay.deleted_events`);
  await db.execute(sql`DELETE FROM relay.groups WHERE group_id IN (${SPACE}, ${OTHER})`);
  await resetRelayModeration();
  suspensionService.invalidate();
}

beforeAll(async () => {
  server = await buildTestServer();
  mutable.ingestSecretKey ||= "1".repeat(64);
  restorePublisher = setSpaceSignalPublisherForTests(async (e) => void nudges.push(e));
});
afterAll(async () => {
  await clean();
  restorePublisher();
  mutable.ingestSecretKey = saved.ingestSecretKey;
  await closeTestServer();
});
beforeEach(async () => {
  await clean();
  for (const id of [SPACE, OTHER]) {
    const res = await call("POST", "/spaces", LUNA, { id, name: id === SPACE ? "cellar tapes" : "the annex", hostRelay: "wss://relay.example.com" });
    expect(res.statusCode).toBe(200);
  }
  await join(SPACE, MARCUS, SAGE, ZARA, DECKARD);
  modRole = (await roleService.createRole(SPACE, { name: "Mod", permissions: FOUR })).id;
  await roleService.assignRole(SPACE, DECKARD.pubkey, modRole);
  everyone = (await roleService.listRoles(SPACE)).find((r) => r.isDefault)!.id;
  for (const u of [MARCUS, SAGE, ZARA, DECKARD]) await roleService.assignRole(SPACE, u.pubkey, everyone);
  const channel = async (type: string, label: string) =>
    (await call("POST", `/spaces/${SPACE}/channels`, LUNA, { type, label })).json().data.id as string;
  basement = await channel("chat", "Basement");
  backroom = await channel("chat", "Backroom");
  lounge = await channel("voice", "Lounge");
  // Everyone has a phone: who is told is a matter of the rules alone.
  await db.insert(pushDevices).values(
    [LUNA, MARCUS, SAGE, ZARA, DECKARD, JAYDEE, ...EXTRA].map(({ pubkey }) => ({
      id: `phone-${pubkey}`, pubkey, provider: "expo" as const, token: `ExponentPushToken[${pubkey.slice(0, 22)}]`, platform: "ios" as const,
    })),
  );
  await flushSpaceSignal(SPACE);
  nudges.length = 0;
});
afterEach(() => {
  resetSpaceSignalForTests();
  mutable.adminPubkeys = [...saved.adminPubkeys];
  mutable.reportsMaxOpenPerReporter = saved.reportsMaxOpenPerReporter;
});

describe("what reaches a space", () => {
  it("is a message a member reports there: whose it is and where come from the message, not from the report", async () => {
    const msg = await posted(ZARA, { channel: basement });
    // The report blames someone else and names another space.
    await report(MARCUS, { event: msg.id, by: SAGE, space: OTHER }, "harassment", "look at this");
    expect(await list(DECKARD)).toEqual([
      {
        id: expect.any(String), key: `post:${msg.id}`, targetType: "event", targetEventId: msg.id, targetKind: 9, targetPubkey: ZARA.pubkey,
        channelId: basement, reasons: [{ category: "harassment", count: 1 }], reporters: 1,
        firstAt: expect.any(String), lastAt: expect.any(String), gone: false, member: true,
      },
    ]);
    expect(await copies(OTHER)).toEqual([]);
  });

  it("never says who reported it, nor what they wrote", async () => {
    const msg = await posted(ZARA, { channel: basement });
    const ev = reportEvent(MARCUS, { event: msg.id, by: ZARA }, "spam", "a private note");
    await file(ev);
    const answer = (await mod("GET", "reports", DECKARD)).body;
    const row = JSON.stringify(await copies());
    const queued = JSON.stringify(await pushes());
    for (const secret of [MARCUS.pubkey, "a private note", ev.id]) {
      for (const text of [answer, row, queued]) expect(text).not.toContain(secret);
    }
  });

  it("files a chat message without a channel under the default one, and a sealed one under none", async () => {
    const [first] = await db.select().from(spaceChannels).where(and(eq(spaceChannels.spaceId, SPACE), eq(spaceChannels.isDefault, true), eq(spaceChannels.type, "chat")));
    const plain = await posted(ZARA);
    const sealed = await posted(ZARA, { kind: 4290 });
    await report(MARCUS, { event: plain.id, by: ZARA });
    await report(MARCUS, { event: sealed.id, by: ZARA, kind: 4290 });
    const items = await list(DECKARD);
    expect(items.find((r) => r.targetEventId === plain.id)?.channelId).toBe(first.id);
    expect(items.find((r) => r.targetEventId === sealed.id)).not.toHaveProperty("channelId");

    // A space whose home channel isn't a chat channel: clients show it in the first chat channel.
    await db.update(spaceChannels).set({ isDefault: false }).where(eq(spaceChannels.id, first.id));
    const later = await posted(ZARA);
    await report(MARCUS, { event: later.id, by: ZARA });
    expect((await list(DECKARD)).find((r) => r.targetEventId === later.id)?.channelId).toBe(first.id);
  });

  it("is a person or a voice room reported from there, by the reporter's word", async () => {
    await report(MARCUS, { user: ZARA, space: SPACE }, "impersonation");
    await report(MARCUS, { room: `${SPACE}:${lounge}`, space: SPACE, user: ZARA }, "harassment");
    await report(SAGE, { room: lounge, space: SPACE });
    const items = await list(DECKARD);
    expect(items.map((r) => [r.targetType, r.targetPubkey ?? null, r.channelId ?? null])).toEqual([
      ["voice", null, lounge], ["voice", ZARA.pubkey, lounge], ["user", ZARA.pubkey, null],
    ]);
    // The admins' copy doesn't take over the space a person was reported from.
    const [person] = await db.select().from(reports).where(eq(reports.targetType, "user"));
    expect(person.targetContext).toBeNull();
  });

  it("is a post in every space it was sent to, for whoever reports it from inside", async () => {
    await join(OTHER, MARCUS);
    const both = await posted(ZARA, { spaces: [SPACE, OTHER], channel: basement });
    await report(SAGE, { event: both.id, by: ZARA });
    expect([await sees(LUNA), await sees(LUNA, OTHER)]).toEqual([[both.id], []]);
    await report(MARCUS, { event: both.id, by: ZARA });
    expect((await list(LUNA))[0].reporters).toBe(2);
    // The channel is one of the first space's; the other shows none.
    const [there] = await list(LUNA, OTHER);
    expect([there.targetEventId, there.reporters, there.channelId]).toEqual([both.id, 1, undefined]);
  });

  it("is nothing from outside: a stranger, a guest, someone banned, an account the platform hides", async () => {
    const msg = await posted(ZARA, { channel: basement });
    await db.update(spaces).set({ listed: true }).where(eq(spaces.id, SPACE));
    await report(JAYDEE, { event: msg.id, by: ZARA });
    expect((await call("POST", "/reports", null, { target: "event", category: "spam", eventId: msg.id, eventKind: 9, pubkey: ZARA.pubkey })).statusCode).toBe(201);
    expect((await mod("POST", "bans", LUNA, { pubkey: SAGE.pubkey })).statusCode).toBe(200);
    await report(SAGE, { event: msg.id, by: ZARA });
    await suspend(MARCUS, "shadowed");
    await report(MARCUS, { event: msg.id, by: ZARA });
    expect(await copies()).toEqual([]);
    expect(await pushes()).toEqual([]);
    expect(await db.select().from(reports)).toHaveLength(4);
  });

  it("is nothing about whoever runs it, the space itself, a private message, or a post that isn't in it", async () => {
    const byCreator = await posted(LUNA, { channel: basement });
    const elsewhere = await posted(ZARA, { spaces: [], kind: 1 });
    await report(MARCUS, { event: byCreator.id, by: ZARA });
    await report(MARCUS, { user: LUNA, space: SPACE });
    await report(MARCUS, { room: undefined, space: SPACE });
    await report(MARCUS, { wrap: hex("wrap"), user: ZARA });
    await report(MARCUS, { event: elsewhere.id, by: ZARA, kind: 1, space: SPACE });
    await report(MARCUS, { user: ZARA });
    await report(MARCUS, { user: ZARA, space: "no-such-space" });
    expect(await copies()).toEqual([]);
    expect(await pushes()).toEqual([]);
    expect(await db.select().from(reports)).toHaveLength(6);
  });

  it("goes by the reporter's word when this relay never had the message", async () => {
    await report(MARCUS, { event: hex("far away"), by: ZARA, space: SPACE });
    expect(await list(DECKARD)).toMatchObject([{ targetEventId: hex("far away"), targetPubkey: ZARA.pubkey, gone: false }]);
    // Without a name on it nobody could tell whether it is about the reader.
    await report(MARCUS, { event: hex("nobody's"), space: SPACE });
    expect(await copies()).toHaveLength(1);
  });

  it("still hears of a message its author took back, not of one a moderator or an admin removed", async () => {
    const back = await posted(ZARA, { channel: basement });
    await removed(back.id, ZARA, ZARA);
    await report(MARCUS, { event: back.id, by: ZARA, space: SPACE });
    expect(await list(DECKARD)).toMatchObject([{ targetEventId: back.id, gone: true }]);

    const handled = await posted(ZARA, { channel: basement });
    await removed(handled.id, ZARA, DECKARD);
    const byAdmin = await posted(ZARA, { channel: basement });
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${byAdmin.id}`);
    await db.execute(sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, removed_by) VALUES (${byAdmin.id}, ${ZARA.pubkey}, 9, 'admin')`);
    for (const id of [handled.id, byAdmin.id]) await report(MARCUS, { event: id, by: ZARA, space: SPACE });
    expect(await sees(LUNA)).toEqual([back.id]);
  });

  it("arrives through the relay's ingest and through POST /reports alike, once", async () => {
    const msg = await posted(ZARA, { channel: basement });
    await processEvent(reportEvent(MARCUS, { event: msg.id, by: ZARA }), own);
    const again = await call("POST", "/reports", MARCUS, { target: "event", category: "spam", eventId: msg.id, eventKind: 9, pubkey: ZARA.pubkey });
    expect(again.statusCode).toBe(200);
    const about = await call("POST", "/reports", SAGE, { target: "user", category: "spam", pubkey: ZARA.pubkey, spaceId: SPACE });
    expect(about.statusCode).toBe(201);
    expect((await list(DECKARD)).map((r) => [r.targetType, r.reporters])).toEqual([["user", 1], ["event", 1]]);
    // Either way the moderators hear of it, after the reporter had an answer.
    await vi.waitFor(async () => expect(await told()).toEqual(pks(LUNA, DECKARD, LUNA, DECKARD)), { timeout: 5000 });
  });

  it("is only reports by our own people: one judged foreign stays closed", async () => {
    const msg = await posted(ZARA, { channel: basement });
    const input = parseReportEvent(reportEvent(MARCUS, { event: msg.id, by: ZARA }))!;
    const filed = await reportService.file(input, { origin: { origin: "foreign", signals: {} } as never });
    await filed.notified;
    expect(await copies()).toEqual([]);
  });
});

describe("who sees a report", () => {
  it("is anyone who moderates and outranks the person, never the person themself", async () => {
    const admin = EXTRA[0];
    await moderator(admin, [], { isAdmin: true });
    await db.execute(sql`UPDATE app.space_roles SET position = position - 100 WHERE is_admin`);
    const second = EXTRA[1];
    await join(SPACE, second);
    await roleService.assignRole(SPACE, second.pubkey, modRole);
    for (const who of [ZARA, DECKARD, admin]) await report(MARCUS, { user: who, space: SPACE });

    const about = async (who: Who) => (await sees(who)).sort();
    expect(await about(LUNA)).toEqual(pks(ZARA, DECKARD, admin));
    expect(await about(admin)).toEqual(pks(ZARA, DECKARD));
    expect(await about(DECKARD)).toEqual(pks(ZARA));
    // The same role: nobody there hears about the other.
    expect(await about(second)).toEqual(pks(ZARA));
    expect((await mod("GET", "reports", DECKARD)).json().open).toBe(1);
  });

  it("takes any one of the four permissions, and none of the others", async () => {
    await report(MARCUS, { user: ZARA, space: SPACE });
    for (const [i, permission] of FOUR.entries()) {
      await moderator(EXTRA[i], [permission]);
      expect(await sees(EXTRA[i]), permission).toEqual([ZARA.pubkey]);
    }
    await moderator(EXTRA[9], ["MANAGE_CHANNELS", "MANAGE_ROLES", "MANAGE_SPACE", "VIEW_CHANNEL", "SEND_MESSAGES"]);
    for (const who of [EXTRA[9], MARCUS, JAYDEE]) {
      const res = await mod("GET", "reports", who);
      expect([res.statusCode, res.json().code]).toEqual([403, "FORBIDDEN"]);
    }
    expect((await mod("GET", "reports", null)).statusCode).toBe(401);
    expect((await mod("GET", "reports", LUNA, undefined, "no-such-space")).statusCode).toBe(403);
  });

  it("doesn't show a moderator what happened in a channel they can't see", async () => {
    await override(everyone, backroom, "VIEW_CHANNEL", "deny");
    const hidden = await posted(ZARA, { channel: backroom });
    const open = await posted(ZARA, { channel: basement });
    await report(MARCUS, { event: hidden.id, by: ZARA });
    await report(MARCUS, { event: open.id, by: ZARA });
    expect(await sees(DECKARD)).toEqual([open.id]);
    expect((await sees(LUNA)).sort()).toEqual([hidden.id, open.id].sort());
    expect((await mod("GET", "reports", DECKARD)).json().open).toBe(1);

    // Let in, they see it; once the channel is gone, only admins do.
    await override(modRole, backroom, "VIEW_CHANNEL", "allow");
    expect(await sees(DECKARD)).toHaveLength(2);
    await db.delete(spaceChannels).where(eq(spaceChannels.id, backroom));
    expect(await sees(DECKARD)).toEqual([open.id]);
    expect(await sees(LUNA)).toHaveLength(2);
  });

  it("shows a moderator of one channel that channel alone", async () => {
    const helper = EXTRA[2];
    const role = await moderator(helper, ["VIEW_CHANNEL"]);
    const there = await posted(ZARA, { channel: basement });
    const elsewhere = await posted(ZARA, { channel: backroom });
    for (const m of [there, elsewhere]) await report(MARCUS, { event: m.id, by: ZARA });
    await report(MARCUS, { user: ZARA, space: SPACE });
    expect((await mod("GET", "reports", helper)).statusCode).toBe(403);
    await override(role, basement, "MANAGE_MESSAGES", "allow");
    expect(await sees(helper)).toEqual([there.id]);
    expect(await sees(DECKARD)).toHaveLength(3);
    // Muted in that channel, they moderate nothing there.
    expect((await mod("POST", "mutes", LUNA, { pubkey: helper.pubkey, durationSeconds: 600, channelId: basement })).statusCode).toBe(200);
    expect((await mod("GET", "reports", helper)).statusCode).toBe(403);
  });

  it("isn't a moderator who is muted or banned here", async () => {
    await report(MARCUS, { user: ZARA, space: SPACE });
    expect((await mod("POST", "mutes", LUNA, { pubkey: DECKARD.pubkey, durationSeconds: 600 })).statusCode).toBe(200);
    expect((await mod("GET", "reports", DECKARD)).statusCode).toBe(403);
    expect((await mod("DELETE", `mutes/all?pubkey=${DECKARD.pubkey}`, LUNA)).statusCode).toBeLessThan(500);
    await db.execute(sql`DELETE FROM app.timed_mutes`);
    expect(await sees(DECKARD)).toEqual([ZARA.pubkey]);
    expect((await mod("POST", "bans", LUNA, { pubkey: DECKARD.pubkey })).statusCode).toBe(200);
    expect((await mod("GET", "reports", DECKARD)).statusCode).toBe(403);
  });

  it("is what GET /moderation/me says, with how much is open for them", async () => {
    const mine = async (who: Who, space = SPACE) => (await mod("GET", "me", who, undefined, space)).json().data.reports;
    await join(SPACE, EXTRA[0]);
    const msg = await posted(ZARA, { channel: basement });
    await report(MARCUS, { event: msg.id, by: ZARA });
    await report(EXTRA[0], { event: msg.id, by: ZARA });
    await report(MARCUS, { user: DECKARD, space: SPACE });
    // One thing counts once, and one about yourself not at all.
    expect(await mine(LUNA)).toEqual({ review: true, open: 2 });
    expect(await mine(DECKARD)).toEqual({ review: true, open: 1 });
    expect(await mine(ZARA)).toEqual({ review: false, open: 0 });
    expect(await mine(JAYDEE)).toEqual({ review: false, open: 0 });
    expect(await mine(LUNA, "no-such-space")).toEqual({ review: false, open: 0 });
  });

  it("is what GET /spaces/my-spaces says of each of one's spaces, a mute aside", async () => {
    const helper = EXTRA[2];
    const role = await moderator(helper, ["VIEW_CHANNEL"]);
    const reviews = async (who: Who) =>
      Object.fromEntries(
        ((await call("GET", "/spaces/my-spaces", who)).json().data as Array<{ space: { id: string }; reviewsReports: boolean }>).map((row) => [
          row.space.id,
          row.reviewsReports,
        ]),
      )[SPACE];
    expect(await Promise.all([LUNA, DECKARD, ZARA, helper].map(reviews))).toEqual([true, true, false, false]);
    await override(role, basement, "MANAGE_MESSAGES", "allow");
    expect(await reviews(helper)).toBe(true);
    expect((await mod("POST", "mutes", LUNA, { pubkey: DECKARD.pubkey, durationSeconds: 600 })).statusCode).toBe(200);
    expect(await reviews(DECKARD)).toBe(true);
  });
});

describe("the list", () => {
  it("is one entry per thing, with every reason and how many people gave it", async () => {
    const msg = await posted(ZARA, { channel: basement });
    await join(SPACE, EXTRA[0], EXTRA[1]);
    await report(MARCUS, { event: msg.id, by: ZARA }, "spam");
    await report(SAGE, { user: ZARA, space: SPACE }, "impersonation");
    await report(EXTRA[0], { event: msg.id, by: ZARA }, "harassment");
    await report(EXTRA[1], { event: msg.id, by: ZARA }, "harassment");
    const res = (await mod("GET", "reports", DECKARD)).json();
    expect(res.open).toBe(2);
    expect(res.nextCursor).toBeNull();
    const [first, second] = res.data as Item[];
    // The latest reported comes first.
    expect([first.key, second.key]).toEqual([`post:${msg.id}`, `user:${ZARA.pubkey}`]);
    expect(first.reasons).toEqual([{ category: "harassment", count: 2 }, { category: "spam", count: 1 }]);
    expect(first.reporters).toBe(3);
    expect(Date.parse(first.firstAt)).toBeLessThan(Date.parse(first.lastAt));
    // A reporter who deletes their account still counts as one.
    await db.update(reports).set({ reporterPubkey: null }).where(eq(reports.targetEventId, msg.id));
    expect((await list(DECKARD))[0].reporters).toBe(3);
  });

  it("comes in pages that miss and repeat nothing", async () => {
    mutable.reportsMaxOpenPerReporter = 0;
    const posts: string[] = [];
    for (let i = 0; i < 7; i++) {
      const msg = await posted(ZARA, { channel: basement });
      posts.unshift(msg.id);
      await report(MARCUS, { event: msg.id, by: ZARA });
    }
    // All at the same instant: the order still holds.
    await db.update(spaceReports).set({ createdAt: new Date() });
    const all = await sees(DECKARD);
    expect([...all].sort()).toEqual([...posts].sort());
    const paged: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const res = (await mod("GET", `reports?limit=3${cursor ? `&cursor=${cursor}` : ""}`, DECKARD)).json();
      expect(res.open).toBe(7);
      paged.push(...(res.data as Item[]).map((r) => r.targetEventId!));
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    expect(paged).toEqual(all);
    for (const bad of ["limit=0", "limit=101", "cursor=%00", "cursor=" + "x".repeat(200)]) {
      expect((await mod("GET", `reports?${bad}`, DECKARD)).statusCode, bad).toBe(400);
    }
  });

  it("says when a post is gone, also for an account the platform hides", async () => {
    const [kept, taken] = [await posted(ZARA, { channel: basement }), await posted(ZARA, { channel: basement })];
    for (const m of [kept, taken]) await report(MARCUS, { event: m.id, by: ZARA });
    await report(MARCUS, { user: ZARA, space: SPACE });
    await removed(taken.id, ZARA, ZARA);
    const gone = async () => Object.fromEntries((await list(DECKARD)).map((r) => [r.targetEventId ?? "person", r.gone]));
    expect(await gone()).toEqual({ [kept.id]: false, [taken.id]: true, person: false });
    // Purged without a trace (an expired post, a deleted account).
    await db.execute(sql`DELETE FROM relay.deleted_events`);
    expect(await gone()).toEqual({ [kept.id]: false, [taken.id]: true, person: false });
    await suspend(ZARA, "shadowed");
    expect(await gone()).toEqual({ [kept.id]: true, [taken.id]: true, person: false });
  });

  it("never says a post the relay didn't have is gone, hidden account or not", async () => {
    await report(MARCUS, { event: hex("far away"), by: ZARA, space: SPACE });
    expect((await list(DECKARD)).map((r) => r.gone)).toEqual([false]);
    // Saying it for a hidden account alone would tell who is hidden.
    await suspend(ZARA, "shadowed");
    expect((await list(DECKARD)).map((r) => r.gone)).toEqual([false]);
  });

  it("takes every version of a track as the same one", async () => {
    const v1 = await posted(ZARA, { kind: 31683, d: "tape", at: now() - 5000 });
    await report(MARCUS, { event: v1.id, by: ZARA, kind: 31683, coordinate: `31683:${ZARA.pubkey}:tape` }, "copyright");
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${v1.id}`);
    const v2 = await posted(ZARA, { kind: 31683, d: "tape" });
    await report(SAGE, { event: v2.id, by: ZARA, kind: 31683, coordinate: `31683:${ZARA.pubkey}:tape` }, "copyright");
    const items = await list(DECKARD);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reporters: 2, gone: false, targetType: "track" });
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${v2.id}`);
    expect((await list(DECKARD))[0].gone).toBe(true);
  });

  it("says whether the person is still in the space, by either membership", async () => {
    await report(MARCUS, { user: ZARA, space: SPACE });
    expect((await list(DECKARD))[0].member).toBe(true);
    await db.delete(spaceMembers).where(and(eq(spaceMembers.spaceId, SPACE), eq(spaceMembers.pubkey, ZARA.pubkey)));
    expect((await list(DECKARD))[0].member).toBe(false);
    await db.execute(sql`INSERT INTO relay.groups (group_id) VALUES (${SPACE})`);
    await db.execute(sql`INSERT INTO relay.group_members (group_id, pubkey) VALUES (${SPACE}, ${ZARA.pubkey})`);
    expect((await list(DECKARD))[0].member).toBe(true);
  });
});

describe("settling", () => {
  it("closes it for the space alone and says so in the log", async () => {
    const msg = await posted(ZARA, { channel: basement });
    await report(MARCUS, { event: msg.id, by: ZARA });
    await report(SAGE, { event: msg.id, by: ZARA });
    const [item] = await list(DECKARD);
    const res = await settle(DECKARD, item.id, "dismissed");
    expect([res.statusCode, res.json()]).toEqual([200, { data: { settled: 2 } }]);
    expect(await sees(DECKARD)).toEqual([]);
    expect(await sees(LUNA)).toEqual([]);
    // The admins' two stay open.
    expect((await db.select().from(reports).where(eq(reports.status, "open")))).toHaveLength(2);
    expect(await log()).toEqual([{ actor: DECKARD.pubkey, target: ZARA.pubkey, outcome: "dismissed", count: 2, about: "event", eventIds: [msg.id] }]);
    await flushSpaceSignal(SPACE);
    expect(nudges).toHaveLength(1);

    const again = await settle(LUNA, item.id, "dismissed");
    expect([again.statusCode, again.json().code]).toEqual([409, "ALREADY_SETTLED"]);
    expect(await log()).toHaveLength(1);
  });

  it("is the space's own decision: what the admins decide leaves it open", async () => {
    const msg = await posted(ZARA, { channel: basement });
    const filed = await report(MARCUS, { event: msg.id, by: ZARA });
    await db.update(reports).set({ status: "dismissed", resolution: "dismiss" }).where(eq(reports.id, filed.report!.id));
    expect(await sees(DECKARD)).toEqual([msg.id]);
    // Reported again it is a new report for the admins, the same one here.
    await report(MARCUS, { event: msg.id, by: ZARA });
    expect(await db.select().from(reports)).toHaveLength(2);
    expect((await list(DECKARD)).map((r) => r.reporters)).toEqual([1]);
  });

  it("leaves what came in since the moderator looked", async () => {
    await report(MARCUS, { user: ZARA, space: SPACE }, "spam");
    const [seen] = await list(DECKARD);
    await report(SAGE, { user: ZARA, space: SPACE }, "harassment");
    expect((await settle(DECKARD, seen.id, "dismissed")).json()).toEqual({ data: { settled: 1 } });
    expect(await list(DECKARD)).toMatchObject([{ reporters: 1, reasons: [{ category: "harassment", count: 1 }] }]);
  });

  it("takes 'deleted' and 'muted' only when it is so", async () => {
    const msg = await posted(ZARA, { channel: basement });
    await report(MARCUS, { event: msg.id, by: ZARA });
    await report(MARCUS, { user: ZARA, space: SPACE });
    const [person, message] = await list(DECKARD);
    const refused = async (id: string, outcome: string) => {
      const res = await settle(DECKARD, id, outcome);
      return [res.statusCode, res.json().code];
    };
    expect(await refused(message.id, "deleted")).toEqual([409, "STILL_THERE"]);
    expect(await refused(person.id, "deleted")).toEqual([400, "NOT_A_POST"]);
    expect(await refused(message.id, "muted")).toEqual([409, "NOT_MUTED"]);
    // Muted in another channel answers a report about the person, not one about this channel.
    expect((await mod("POST", "mutes", DECKARD, { pubkey: ZARA.pubkey, durationSeconds: 600, channelId: backroom })).statusCode).toBe(200);
    expect(await refused(message.id, "muted")).toEqual([409, "NOT_MUTED"]);
    expect((await settle(DECKARD, person.id, "muted")).statusCode).toBe(200);
    expect((await mod("POST", "mutes", DECKARD, { pubkey: ZARA.pubkey, durationSeconds: 600 })).statusCode).toBe(200);
    // A mute closes nothing by itself: it may be about one of several things.
    expect(await sees(DECKARD)).toEqual([msg.id]);
    expect((await settle(DECKARD, message.id, "muted")).statusCode).toBe(200);
    expect((await log()).map((e) => e.outcome)).toEqual(["muted", "muted"]);
    for (const bad of ["banned", "kicked", "deleted "]) expect((await settle(DECKARD, message.id, bad)).statusCode).toBe(400);
  });

  it("takes 'deleted' for a message on a space's own relay at the moderator's word", async () => {
    await report(MARCUS, { event: hex("far"), by: ZARA, space: SPACE });
    const [item] = await list(DECKARD);
    expect((await settle(DECKARD, item.id, "deleted")).statusCode).toBe(200);
  });

  it("is only for someone who sees the report", async () => {
    await report(MARCUS, { user: DECKARD, space: SPACE });
    const [item] = await list(LUNA);
    expect((await settle(DECKARD, item.id, "dismissed")).statusCode).toBe(404);
    expect((await settle(MARCUS, item.id, "dismissed")).statusCode).toBe(403);
    expect((await mod("POST", `reports/${item.id}/settle`, null, { outcome: "dismissed" })).statusCode).toBe(401);
    expect((await settle(LUNA, item.id, "dismissed", OTHER)).statusCode).toBe(404);
    expect((await settle(LUNA, "no-such-report", "dismissed")).statusCode).toBe(404);
    expect((await settle(LUNA, "%00", "dismissed")).statusCode).toBe(400);
    expect(await sees(LUNA)).toEqual([DECKARD.pubkey]);
  });

  it("closes nothing the one settling can't see: the same message filed under someone else stays open", async () => {
    // A message this relay never had, by two people's word: a moderator's, then a member's.
    await report(SAGE, { event: hex("far"), by: DECKARD, space: SPACE });
    await report(MARCUS, { event: hex("far"), by: ZARA, space: SPACE });
    const [item] = await list(DECKARD);
    expect(item).toMatchObject({ targetPubkey: ZARA.pubkey, reporters: 1 });
    expect((await settle(DECKARD, item.id, "dismissed")).json()).toEqual({ data: { settled: 1 } });
    expect(await list(LUNA)).toMatchObject([{ targetEventId: hex("far"), targetPubkey: DECKARD.pubkey, reporters: 1 }]);
    expect(await log()).toEqual([{ actor: DECKARD.pubkey, target: ZARA.pubkey, outcome: "dismissed", count: 1, about: "event", eventIds: [hex("far")] }]);
  });

  it("happens by itself with a kick or a ban, for everything about that person in this space", async () => {
    await join(OTHER, MARCUS, ZARA);
    const msg = await posted(ZARA, { channel: basement });
    const file = async () => {
      await report(MARCUS, { event: msg.id, by: ZARA });
      await report(MARCUS, { user: ZARA, space: SPACE });
      await report(MARCUS, { user: ZARA, space: OTHER });
      await report(MARCUS, { user: SAGE, space: SPACE });
    };
    await file();
    expect((await mod("POST", "kick/" + ZARA.pubkey, DECKARD)).statusCode).toBe(200);
    expect(await sees(LUNA)).toEqual([SAGE.pubkey]);
    expect(await sees(LUNA, OTHER)).toEqual([ZARA.pubkey]);
    expect(await log()).toEqual([{ actor: DECKARD.pubkey, target: ZARA.pubkey, outcome: "kicked", count: 2 }]);

    // Back in the space and reported again: a ban answers it as well.
    await join(SPACE, ZARA);
    await report(SAGE, { user: ZARA, space: SPACE });
    expect((await mod("POST", "bans", DECKARD, { pubkey: ZARA.pubkey })).statusCode).toBe(200);
    expect((await log())[0]).toEqual({ actor: DECKARD.pubkey, target: ZARA.pubkey, outcome: "banned", count: 1 });
    expect((await copies()).filter((c) => c.targetPubkey === ZARA.pubkey).map((c) => c.outcome)).toEqual(["kicked", "kicked", "banned"]);
    // Nobody reported: the ban says all there is to say.
    expect((await mod("POST", "bans", LUNA, { pubkey: DECKARD.pubkey })).statusCode).toBe(200);
    expect(await log()).toHaveLength(2);
  });

  it("happens by itself when a moderator deletes the message, once", async () => {
    const [a, b, other] = [await posted(ZARA, { channel: basement }), await posted(SAGE, { channel: basement }), await posted(ZARA, { channel: basement })];
    for (const m of [a, b, other]) await report(MARCUS, { event: m.id, by: ZARA });
    const ev = await moderatorDeletes(DECKARD, ZARA, a.id);
    await processEvent(ev, own); // replayed on reconnect
    expect((await sees(LUNA)).sort()).toEqual([b.id, other.id].sort());
    expect(await log()).toEqual([{ actor: DECKARD.pubkey, target: ZARA.pubkey, outcome: "deleted", count: 1 }]);
    // By hand it is settled already, which is what a client that asks right after is told.
    expect((await copies()).filter((c) => c.outcome).map((c) => c.settledBy)).toEqual([DECKARD.pubkey]);
    await flushSpaceSignal(SPACE);
    expect(nudges).toHaveLength(1);
    // The author taking theirs back settles nothing: the moderators still hear of it.
    await removed(b.id, SAGE, SAGE);
    expect((await list(LUNA)).find((r) => r.targetEventId === b.id)?.gone).toBe(true);
  });

  it("goes to one of two moderators who decide at the same moment", async () => {
    const msg = await posted(ZARA, { channel: basement });
    for (const who of [MARCUS, SAGE]) await report(who, { event: msg.id, by: ZARA });
    const [item] = await list(DECKARD);
    const both = await Promise.all([settle(DECKARD, item.id, "dismissed"), settle(LUNA, item.id, "dismissed")]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await log()).toHaveLength(1);
  });

  it("holds: the same post by the same person stays closed, someone else opens it again", async () => {
    const msg = await posted(ZARA, { channel: basement });
    await report(MARCUS, { event: msg.id, by: ZARA });
    await settle(DECKARD, (await list(DECKARD))[0].id, "dismissed");
    await db.update(spaceReports).set({ settledAt: new Date(Date.now() - 30 * DAY * 1000) });
    await report(MARCUS, { event: msg.id, by: ZARA });
    // Even as a new report, once the admins closed the first.
    await db.update(reports).set({ status: "dismissed" });
    await report(MARCUS, { event: msg.id, by: ZARA });
    expect(await sees(DECKARD)).toEqual([]);
    await report(SAGE, { event: msg.id, by: ZARA });
    expect(await list(DECKARD)).toMatchObject([{ targetEventId: msg.id, reporters: 1 }]);
  });

  it("holds for a day about a person nothing was wrong with, and ends when they are reported anew after a mute", async () => {
    await report(MARCUS, { user: ZARA, space: SPACE }, "spam");
    await settle(DECKARD, (await list(DECKARD))[0].id, "dismissed");
    await report(MARCUS, { user: ZARA, space: SPACE }, "harassment");
    expect(await sees(DECKARD)).toEqual([]);
    await db.update(spaceReports).set({ settledAt: new Date(Date.now() - 25 * 3600 * 1000) });
    await report(MARCUS, { user: ZARA, space: SPACE }, "harassment");
    // The reason is the new one, although the admins' copy keeps the first.
    expect(await list(DECKARD)).toMatchObject([{ reasons: [{ category: "harassment", count: 1 }], reporters: 1 }]);

    expect((await mod("POST", "mutes", DECKARD, { pubkey: ZARA.pubkey, durationSeconds: 600 })).statusCode).toBe(200);
    await settle(DECKARD, (await list(DECKARD))[0].id, "muted");
    expect(await sees(DECKARD)).toEqual([]);
    await report(MARCUS, { user: ZARA, space: SPACE }, "nudity");
    expect(await list(DECKARD)).toMatchObject([{ reasons: [{ category: "nudity", count: 1 }] }]);
    expect(await db.select().from(reports)).toHaveLength(1);
  });

  it("isn't undone by the relay sending the same report again, which only fills a gap", async () => {
    const msg = await posted(ZARA, { channel: basement });
    const [post, about] = [reportEvent(MARCUS, { event: msg.id, by: ZARA }), reportEvent(MARCUS, { user: ZARA, space: SPACE })];
    for (const ev of [post, about]) await file(ev);
    expect((await mod("POST", "mutes", DECKARD, { pubkey: ZARA.pubkey, durationSeconds: 600 })).statusCode).toBe(200);
    for (const item of await list(DECKARD)) expect((await settle(DECKARD, item.id, "muted")).statusCode).toBe(200);
    for (const ev of [post, about]) await file(ev);
    expect(await sees(LUNA)).toEqual([]);
    await db.delete(spaceReports);
    for (const ev of [post, about]) await file(ev);
    expect(await sees(LUNA)).toHaveLength(2);
  });
});

describe("the log", () => {
  it("shows a settled report to those who could have seen it open, and to nobody it is about", async () => {
    const second = EXTRA[0];
    await join(SPACE, second);
    await roleService.assignRole(SPACE, second.pubkey, modRole);
    await report(MARCUS, { user: DECKARD, space: SPACE });
    await report(MARCUS, { user: ZARA, space: SPACE });
    await report(MARCUS, { room: lounge, space: SPACE });
    for (const item of await list(LUNA)) expect((await settle(LUNA, item.id, "dismissed")).statusCode).toBe(200);
    expect((await log(LUNA)).map((e) => e.target)).toEqual(expect.arrayContaining([DECKARD.pubkey, ZARA.pubkey, null]));
    expect(await log(LUNA)).toHaveLength(3);
    for (const who of [DECKARD, second]) {
      expect((await log(who)).map((e) => e.target).sort(), who.name).toEqual([ZARA.pubkey, null].sort());
    }
    // Everything else in the log stays as it was.
    expect((await mod("POST", "mutes", LUNA, { pubkey: DECKARD.pubkey, durationSeconds: 60, channelId: basement })).statusCode).toBe(200);
    const all = (await mod("GET", "audit-log", DECKARD)).json().data as Array<{ action: string; targetPubkey: string }>;
    expect(all.filter((e) => e.targetPubkey === DECKARD.pubkey).map((e) => e.action)).toEqual(["mute"]);
  });

  /** A second moderator, DECKARD's equal, and a third to be put out. */
  async function equals() {
    const [second, third] = [EXTRA[0], EXTRA[1]];
    for (const who of [second, third]) {
      await join(SPACE, who);
      for (const role of [modRole, everyone]) await roleService.assignRole(SPACE, who.pubkey, role);
    }
    return { second, third };
  }
  const about = async (reader: Who) => (await log(reader)).map((e) => e.target).sort();

  it("keeps a settled report about a moderator from their equals after the moderator is out", async () => {
    const { second, third } = await equals();
    // One that was looked at and dismissed, and one the removal itself settles.
    for (const who of [DECKARD, third, ZARA]) await report(MARCUS, { user: who, space: SPACE });
    for (const item of await list(LUNA)) expect((await settle(LUNA, item.id, "dismissed")).statusCode).toBe(200);
    for (const who of [DECKARD, third, ZARA]) await report(SAGE, { user: who, space: SPACE });
    expect(await about(second)).toEqual([ZARA.pubkey]);

    // A ban, a kick and a ban of a member: each takes every role the person held.
    expect((await mod("POST", "bans", LUNA, { pubkey: DECKARD.pubkey })).statusCode).toBe(200);
    expect((await mod("POST", `kick/${third.pubkey}`, LUNA, {})).statusCode).toBe(200);
    expect((await mod("POST", "bans", LUNA, { pubkey: ZARA.pubkey })).statusCode).toBe(200);

    const all = await log(LUNA);
    expect(all.map((e) => [e.target, e.outcome]).sort()).toEqual(
      [
        [DECKARD.pubkey, "dismissed"], [DECKARD.pubkey, "banned"],
        [third.pubkey, "dismissed"], [third.pubkey, "kicked"],
        [ZARA.pubkey, "dismissed"], [ZARA.pubkey, "banned"],
      ].sort(),
    );
    // Their equal still reads only of the member they both ranked above.
    expect(await about(second)).toEqual([ZARA.pubkey, ZARA.pubkey]);
    // Back in as a plain member, the one who was kicked doesn't read of it either.
    await join(SPACE, third);
    await roleService.assignRole(SPACE, third.pubkey, modRole);
    expect(await about(third)).toEqual([ZARA.pubkey, ZARA.pubkey]);
  });

  it("keeps it from them when the moderator left by themself, or lost the role", async () => {
    const { second, third } = await equals();
    for (const who of [DECKARD, third]) await report(MARCUS, { user: who, space: SPACE });
    for (const item of await list(LUNA)) await settle(LUNA, item.id, "dismissed");

    expect((await call("DELETE", `/spaces/${SPACE}/members/me`, DECKARD)).statusCode).toBe(200);
    expect((await call("DELETE", `/spaces/${SPACE}/members/${third.pubkey}/roles/${modRole}`, LUNA)).statusCode).toBe(200);
    expect(await about(second)).toEqual([]);
    expect(await about(LUNA)).toEqual(pks(DECKARD, third));
  });

  it("goes on hiding a report about a member from those the member has risen to", async () => {
    const { second } = await equals();
    await report(MARCUS, { user: ZARA, space: SPACE });
    for (const item of await list(LUNA)) await settle(LUNA, item.id, "dismissed");
    expect(await about(second)).toEqual([ZARA.pubkey]);

    await roleService.assignRole(SPACE, ZARA.pubkey, modRole);
    expect(await about(second)).toEqual([]);
    expect(await about(ZARA)).toEqual([]);
  });

  it("keeps the rank with the entry as ids, and shows an entry without one to the creator alone", async () => {
    await report(MARCUS, { user: DECKARD, space: SPACE });
    const msg = await posted(ZARA, { channel: basement });
    await report(MARCUS, { event: msg.id, by: ZARA });
    for (const item of await list(LUNA)) await settle(LUNA, item.id, "dismissed");
    const ranks = new Map((await settled(LUNA)).map((e) => [e.target, e.targetRank]));
    expect(ranks.get(DECKARD.pubkey)).toEqual({ role: modRole, admin: false });
    expect(ranks.get(ZARA.pubkey)).toEqual({ role: everyone, admin: false });
    // Ids and counts: nothing a message said.
    const [stored] = await db.execute(sql`SELECT string_agg(details, ' ') AS all FROM app.moderation_audit_log WHERE space_id = ${SPACE}`) as unknown as Array<{ all: string }>;
    expect(stored.all).not.toContain(msg.content);

    // Written before the rank was kept, or about a rank that is gone since.
    await db.execute(
      sql`INSERT INTO app.moderation_audit_log (id, space_id, actor_pubkey, action, target_pubkey, details)
          VALUES ('no-rank', ${SPACE}, ${LUNA.pubkey}, 'report_settle', ${MARCUS.pubkey}, '{"outcome":"dismissed","count":1}'),
                 ('gone-rank', ${SPACE}, ${LUNA.pubkey}, 'report_settle', ${SAGE.pubkey},
                  '{"outcome":"dismissed","count":1,"targetRank":{"role":"deleted-since","admin":false}}')`,
    );
    expect(await about(DECKARD)).toEqual([ZARA.pubkey]);
    expect(await about(LUNA)).toEqual(pks(DECKARD, ZARA, MARCUS, SAGE));
  });
});

describe("the push", () => {
  it("tells everyone who would find it in their list, with what and why, and nobody else", async () => {
    const admin = EXTRA[0];
    const helper = EXTRA[1];
    await moderator(admin, [], { isAdmin: true });
    await override(await moderator(helper, ["VIEW_CHANNEL"]), backroom, "MANAGE_MESSAGES", "allow");
    const msg = await posted(ZARA, { channel: basement });
    await report(MARCUS, { event: msg.id, by: ZARA }, "harassment", "a private note");
    expect(await told()).toEqual(pks(LUNA, DECKARD, admin));
    for (const push of await pushes()) {
      expect(push).toMatchObject({
        title: "cellar tapes", body: "a message was reported for harassment or hate",
        url: `soot://space/${SPACE}`, collapseKey: `space-reports:${SPACE}`, data: { spaceId: SPACE, recipient: push.pubkey },
      });
      expect(JSON.stringify(push)).not.toContain(ZARA.pubkey);
      expect(JSON.stringify(push)).not.toContain(msg.id);
    }
    // In the channel they do look after.
    const there = await posted(ZARA, { channel: backroom });
    await report(MARCUS, { event: there.id, by: ZARA });
    expect(await told()).toEqual(pks(LUNA, DECKARD, admin, LUNA, DECKARD, admin, helper));
  });

  it("isn't for the one who reports, nor the one it is about, nor anyone below them", async () => {
    await report(DECKARD, { user: ZARA, space: SPACE });
    expect(await told()).toEqual(pks(LUNA));
    await db.delete(notificationQueue);
    await report(MARCUS, { user: DECKARD, space: SPACE });
    expect(await told()).toEqual(pks(LUNA));
    await db.delete(notificationQueue);
    await report(MARCUS, { user: LUNA, space: SPACE });
    expect(await told()).toEqual([]);
  });

  it("comes once per thing, until it was settled and someone reports it anew", async () => {
    const msg = await posted(ZARA, { channel: basement });
    for (const who of [MARCUS, MARCUS, SAGE]) await report(who, { event: msg.id, by: ZARA });
    expect(await told()).toEqual(pks(LUNA, DECKARD));
    await settle(DECKARD, (await list(DECKARD))[0].id, "dismissed");
    await join(SPACE, EXTRA[0]);
    await report(EXTRA[0], { event: msg.id, by: ZARA });
    expect(await told()).toEqual(pks(LUNA, DECKARD, LUNA, DECKARD));
  });

  it("isn't kept back by an open report that files the same message under someone else", async () => {
    await report(SAGE, { event: hex("far"), by: DECKARD, space: SPACE });
    expect(await told()).toEqual(pks(LUNA));
    await db.delete(notificationQueue);
    await report(MARCUS, { event: hex("far"), by: ZARA, space: SPACE });
    expect(await told()).toEqual(pks(LUNA, DECKARD));
  });

  it("names each kind of thing, and leaves the reason out when it is 'something else'", async () => {
    const bodies: string[] = [];
    const one = async (target: Target, category = "other") => {
      await db.delete(notificationQueue);
      await report(MARCUS, target, category);
      bodies.push((await pushes())[0].body);
    };
    const event = async (over: Parameters<typeof posted>[1], category?: string) => {
      const ev = await posted(ZARA, { channel: basement, ...over });
      await one({ event: ev.id, by: ZARA, kind: ev.kind }, category);
    };
    await event({}, "malware");
    await event({ kind: 4290, channel: undefined }, "illegal");
    await event({ kind: 1068 }, "nudity");
    await event({ kind: 1 }, "impersonation");
    await event({ kind: 31683, d: "a-track" }, "copyright");
    await event({ kind: 33123, d: "an-album" });
    await one({ user: ZARA, space: SPACE }, "spam");
    await one({ room: lounge, space: SPACE, user: ZARA }, "harassment");
    await one({ room: lounge, space: SPACE });
    expect(bodies).toEqual([
      "a message was reported for malware or scam",
      "a message was reported for violence or illegal content",
      "a poll was reported for nudity or sexual content",
      "a post was reported for impersonation",
      "a track was reported for copyright",
      "an album was reported",
      "a member was reported for spam",
      "someone in a voice room was reported for harassment or hate",
      "a voice room was reported",
    ]);
  });

  it("follows the switch, on until it is turned off, and a muted space", async () => {
    expect((await call("GET", "/notifications/preferences", DECKARD)).json().data.spaceReports).toBe(true);
    expect((await call("PUT", "/notifications/preferences", DECKARD, { spaceReports: false })).statusCode).toBe(200);
    expect((await call("PUT", "/notifications/preferences", LUNA, { spaceModes: { [SPACE]: "mentions" } })).statusCode).toBe(200);
    await report(MARCUS, { user: ZARA, space: SPACE });
    expect(await told()).toEqual(pks(LUNA));
    expect((await call("PUT", "/notifications/preferences", LUNA, { spaceModes: { [SPACE]: "nothing" } })).statusCode).toBe(200);
    await report(MARCUS, { user: SAGE, space: SPACE });
    expect(await told()).toEqual(pks(LUNA));
  });

  it("stops at twenty people, the highest rank first", async () => {
    const helpers = EXTRA.slice(0, 25);
    for (const who of helpers) {
      await join(SPACE, who);
      await roleService.assignRole(SPACE, who.pubkey, modRole);
    }
    const admin = EXTRA[25];
    await moderator(admin, [], { isAdmin: true });
    await db.execute(sql`UPDATE app.space_roles SET position = position - 100 WHERE is_admin`);
    await report(MARCUS, { user: ZARA, space: SPACE });
    const got = await told();
    expect(got).toHaveLength(20);
    expect(got).toEqual(expect.arrayContaining([LUNA.pubkey, admin.pubkey]));
  });

  it("leaves the app's admins their own", async () => {
    mutable.adminPubkeys = [JAYDEE.pubkey];
    const msg = await posted(ZARA, { channel: basement });
    await report(MARCUS, { event: msg.id, by: ZARA });
    const queued = await db.select().from(notificationQueue);
    expect(queued.filter((q) => q.type === "report").map((q) => q.pubkey)).toEqual([JAYDEE.pubkey]);
    expect(await told()).toEqual(pks(LUNA, DECKARD));
  });
});

describe("the cap on open reports", () => {
  it("counts per space: moderators who keep up keep hearing, however far behind the admins are", async () => {
    mutable.reportsMaxOpenPerReporter = 2;
    const say = async (over: { spaces?: string[] } = {}) => {
      const msg = await posted(ZARA, { ...over, channel: over.spaces ? undefined : basement });
      const filed = await report(MARCUS, { event: msg.id, by: ZARA });
      return { id: msg.id, limited: filed.limited };
    };
    const [one, two, three] = [await say(), await say(), await say()];
    expect([one.limited, two.limited, three.limited]).toEqual([false, false, true]);
    expect((await sees(DECKARD)).sort()).toEqual([one.id, two.id].sort());
    for (const item of await list(DECKARD)) await settle(DECKARD, item.id, "dismissed");
    const four = await say();
    expect([four.limited, await sees(DECKARD)]).toEqual([true, [four.id]]);
    await join(OTHER, MARCUS);
    const five = await say({ spaces: [OTHER] });
    expect(await sees(LUNA, OTHER)).toEqual([five.id]);
  });
});
