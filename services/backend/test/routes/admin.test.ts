/**
 * Admin review of reports (ADMIN_PUBKEYS, NIP-98) — the contract soot's
 * in-app inbox is built against:
 *   GET  /admin/reports?status=&cursor=   → { reports, nextCursor }
 *   GET  /admin/reports/:id               → { report, target: { event?, profile?, priorReports }, reporter? }
 *   POST /admin/reports/:id/resolve       → { report }  (resolution echoes the action)
 * plus the actions' effects (tombstone + delete, deleteMusic, suspension,
 * API hiding), sibling closing, the audit trail, and both reversals; and the
 * three lists of what is in force and what was done:
 *   GET  /admin/suspensions?mode=         → { suspensions, nextCursor }
 *   GET  /admin/removals                  → { removals, nextCursor }
 *   GET  /admin/audit-log?action=&target=&actor= → { entries, nextCursor }
 *
 * Harness TRUNCATEs app.* between tests; relay.* rows are cleaned here.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, type Mock } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, DECKARD, SAGE } from "../helpers/testUsers.js";
import {
  deleteRelayEventsByPubkey,
  insertMusicEvent,
  insertRelayEvent,
  resetRelayModeration,
} from "../helpers/relayEvents.js";
import { db } from "../../src/db/connection.js";
import { reports } from "../../src/db/schema/reports.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { nip05Identities } from "../../src/db/schema/nip05.js";
import { pushDevices } from "../../src/db/schema/notifications.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { moderationAuditLog } from "../../src/db/schema/moderation.js";
import { config } from "../../src/config.js";
import { getMeilisearchClient } from "../../src/lib/meilisearch.js";
import { reportService } from "../../src/services/reportService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { suspendPubkey } from "../../src/services/platformModeration.js";
import type { ReportInput } from "../../src/lib/reports/reportInput.js";

let server: FastifyInstance;
const mutable = config as unknown as { adminPubkeys: string[]; relayUrl: string };
const saved = { admins: [...config.adminPubkeys], relayUrl: config.relayUrl };

beforeAll(async () => {
  server = await buildTestServer();
});
/** A file-unique reporter (relay.events is shared across test files). */
const REPORTER = "c0".repeat(32);
afterAll(async () => {
  await deleteRelayEventsByPubkey([MARCUS.pubkey, SAGE.pubkey, REPORTER]);
  await resetRelayModeration();
  await closeTestServer();
});
beforeEach(async () => {
  mutable.adminPubkeys = [DECKARD.pubkey];
  // restoreEvent re-publishes to the relay; point it at nothing in tests.
  mutable.relayUrl = "ws://127.0.0.1:9";
  await resetRelayModeration();
  await deleteRelayEventsByPubkey([MARCUS.pubkey, SAGE.pubkey, REPORTER]);
  suspensionService.invalidate();
});
afterEach(() => {
  mutable.adminPubkeys = saved.admins;
  mutable.relayUrl = saved.relayUrl;
  vi.restoreAllMocks();
});

const asAdmin = { "x-auth-pubkey": DECKARD.pubkey };

function note(content: string, secretKey: Uint8Array = MARCUS.secretKey, createdAt = Math.floor(Date.now() / 1000)) {
  return finalizeEvent({ kind: 1, created_at: createdAt, tags: [], content }, secretKey);
}

function input(over: Partial<ReportInput>): ReportInput {
  return {
    source: "nostr",
    reporterPubkey: LUNA.pubkey,
    reporterIpHash: null,
    targetType: "event",
    targetEventId: null,
    targetCoordinate: null,
    targetPubkey: MARCUS.pubkey,
    targetKind: 1,
    targetContext: null,
    category: "spam",
    note: null,
    reportEventId: null,
    ...over,
  };
}

async function file(over: Partial<ReportInput>) {
  const { report, notified } = await reportService.file(input(over));
  await notified;
  return report;
}

function resolve(id: string, action: string, note?: string) {
  return server.inject({
    method: "POST",
    url: `/admin/reports/${id}/resolve`,
    headers: asAdmin,
    payload: note ? { action, note } : { action },
  });
}

async function relayRow(id: string) {
  return ((await db.execute(sql`SELECT id FROM relay.events WHERE id = ${id}`)) as unknown as unknown[])[0];
}

describe("admin guard", () => {
  it("401 anonymous, 403 for a non-admin, 200 for an ADMIN_PUBKEYS account", async () => {
    expect((await server.inject({ method: "GET", url: "/admin/reports" })).statusCode).toBe(401);
    const notAdmin = await server.inject({ method: "GET", url: "/admin/reports", headers: { "x-auth-pubkey": LUNA.pubkey } });
    expect(notAdmin.statusCode).toBe(403);
    expect(notAdmin.json().code).toBe("FORBIDDEN");
    expect((await server.inject({ method: "GET", url: "/admin/reports", headers: asAdmin })).statusCode).toBe(200);
  });
});

describe("GET /admin/reports", () => {
  it("lists newest first per status, keyset-paginated", async () => {
    const ids: string[] = [];
    for (const reporter of [LUNA.pubkey, SAGE.pubkey, DECKARD.pubkey]) {
      ids.push((await file({ reporterPubkey: reporter, targetType: "user", targetKind: null })).id);
    }
    const page1 = await server.inject({ method: "GET", url: "/admin/reports?status=open&limit=2", headers: asAdmin });
    expect(page1.statusCode).toBe(200);
    const body1 = page1.json().data;
    expect(body1.reports.map((r: { id: string }) => r.id)).toEqual([ids[2], ids[1]]);
    expect(typeof body1.nextCursor).toBe("string");

    const page2 = await server.inject({
      method: "GET",
      url: `/admin/reports?status=open&limit=2&cursor=${body1.nextCursor}`,
      headers: asAdmin,
    });
    const body2 = page2.json().data;
    expect(body2.reports.map((r: { id: string }) => r.id)).toEqual([ids[0]]);
    expect(body2.nextCursor).toBeNull();

    const actioned = await server.inject({ method: "GET", url: "/admin/reports?status=actioned", headers: asAdmin });
    expect(actioned.json().data.reports).toEqual([]);
    expect((await server.inject({ method: "GET", url: "/admin/reports?status=nope", headers: asAdmin })).statusCode).toBe(400);
    expect((await server.inject({ method: "GET", url: "/admin/reports?cursor=%25%25", headers: asAdmin })).statusCode).toBe(400);
  });

  it("lists every report about one account, its posts included, and nobody else's", async () => {
    const account = await file({ reporterPubkey: LUNA.pubkey, targetType: "user", targetKind: null });
    const post = await file({ reporterPubkey: SAGE.pubkey, targetEventId: "ab".repeat(32) });
    await file({ reporterPubkey: LUNA.pubkey, targetType: "user", targetKind: null, targetPubkey: SAGE.pubkey });
    const list = async (query: string) =>
      (await server.inject({ method: "GET", url: `/admin/reports?${query}`, headers: asAdmin })).json().data;

    const all = await list(`status=open&target=${MARCUS.pubkey}`);
    expect(all.reports.map((r: { id: string }) => r.id)).toEqual([post.id, account.id]);
    // It pages like the queue does, and keeps to the status asked for.
    const first = await list(`status=open&target=${MARCUS.pubkey}&limit=1`);
    const second = await list(`status=open&target=${MARCUS.pubkey}&limit=1&cursor=${first.nextCursor}`);
    expect(second.reports.map((r: { id: string }) => r.id)).toEqual([account.id]);
    expect(second.nextCursor).toBeNull();
    await resolve(post.id, "dismiss");
    expect((await list(`status=open&target=${MARCUS.pubkey}`)).reports).toHaveLength(1);
    expect((await list(`status=dismissed&target=${MARCUS.pubkey}`)).reports).toHaveLength(1);

    expect((await server.inject({ method: "GET", url: "/admin/reports?target=marcus", headers: asAdmin })).statusCode).toBe(400);
  });

  it("serialises the contract shape: optional fields omitted, never null", async () => {
    await file({ targetType: "user", targetKind: null, note: null });
    const [r] = (await server.inject({ method: "GET", url: "/admin/reports", headers: asAdmin })).json().data.reports;
    expect(Object.values(r)).not.toContain(null);
    expect(r).not.toHaveProperty("note");
    expect(r).not.toHaveProperty("resolution");
    expect(r).toMatchObject({ source: "nostr", targetType: "user", category: "spam", status: "open" });
    expect(Date.parse(r.createdAt)).not.toBeNaN();
  });
});

describe("GET /admin/reports/:id", () => {
  it("returns the reported event, the profile and the prior report count", async () => {
    const ev = note("buy my coin");
    await insertRelayEvent(ev);
    await db.insert(cachedProfiles).values({ pubkey: MARCUS.pubkey, name: "marcus", fetchedAt: Date.now() });
    await file({ reporterPubkey: SAGE.pubkey, targetType: "user", targetKind: null });
    const r = await file({ targetEventId: ev.id });

    const res = await server.inject({ method: "GET", url: `/admin/reports/${r.id}`, headers: asAdmin });
    expect(res.statusCode).toBe(200);
    const { report, target } = res.json().data;
    expect(report.id).toBe(r.id);
    expect(target.event).toMatchObject({ id: ev.id, content: "buy my coin", pubkey: MARCUS.pubkey });
    expect(target.profile).toEqual({ pubkey: MARCUS.pubkey, name: "marcus" });
    expect(target.priorReports).toBe(1);
    expect(target.distinctReporters).toBe(1);
    expect(target.suspended).toBe(false);

    expect((await server.inject({ method: "GET", url: "/admin/reports/missing", headers: asAdmin })).statusCode).toBe(404);
    expect((await server.inject({ method: "GET", url: "/admin/reports/bad%20id", headers: asAdmin })).statusCode).toBe(400);
  });

  it("says where the reported post is, and what this server holds on its author", async () => {
    const at = Math.floor(Date.UTC(2025, 4, 6) / 1000);
    const [here, removed, deleted] = ["here", "removed", "deleted"].map((c, i) => note(c, MARCUS.secretKey, at + i));
    for (const ev of [here, removed, deleted]) await insertRelayEvent(ev);
    const target = async (over: Partial<ReportInput>, reporter = SAGE.pubkey) => {
      const r = await file({ reporterPubkey: reporter, ...over });
      const res = await server.inject({ method: "GET", url: `/admin/reports/${r.id}`, headers: asAdmin });
      return res.json().data.target;
    };
    const account = { appUser: false, firstSeenAt: new Date(at * 1000).toISOString(), spacesJoined: 0 };

    const first = await target({ targetEventId: here.id });
    expect(first).toMatchObject({ presence: "here", event: { content: "here" }, account: { ...account, postsHere: 3 } });
    expect(first).not.toHaveProperty("removed");

    // Its author, or a moderator of its space, deleted it.
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${deleted.id}`);
    await db.execute(sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${deleted.id}, ${MARCUS.pubkey}, ${MARCUS.pubkey})`);
    const gone = await target({ targetEventId: deleted.id });
    expect(gone).toMatchObject({ presence: "deleted", account: { ...account, postsHere: 2 } });
    expect(gone).not.toHaveProperty("event");
    await db.execute(sql`DELETE FROM relay.deleted_events WHERE event_id = ${deleted.id}`);

    // Someone else asking to delete an id says nothing about a post we never had.
    const never = "e".repeat(64);
    await db.execute(sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${never}, ${DECKARD.pubkey}, ${DECKARD.pubkey})`);
    expect(await target({ targetEventId: never })).toMatchObject({ presence: "absent" });
    expect(await target({ targetEventId: never, targetPubkey: null })).toMatchObject({ presence: "absent" });
    await db.execute(sql`DELETE FROM relay.deleted_events WHERE event_id = ${never}`);

    // We took it down: the kept copy is shown.
    const r = await file({ reporterPubkey: LUNA.pubkey, targetEventId: removed.id });
    await resolve(r.id, "remove_event");
    expect(await target({ targetEventId: removed.id })).toMatchObject({ presence: "removed", removed: true, event: { content: "removed" } });

    // Reported on another relay: it never reached this one.
    const absent = await target({ targetEventId: "e7".repeat(32) });
    expect(absent.presence).toBe("absent");
    expect(absent).not.toHaveProperty("event");

    // Nothing to place: no post is named, or it is a message.
    for (const over of [{ targetType: "user" as const, targetKind: null }, { targetType: "dm" as const, targetEventId: "a1".repeat(32), targetKind: 1059 }]) {
      expect(await target(over), over.targetType).not.toHaveProperty("presence");
    }
  });

  it("never serves a DM target's event (the server cannot and must not open it)", async () => {
    const wrapId = "a1".repeat(32);
    const r = await file({ targetType: "dm", targetEventId: wrapId, targetKind: 1059 });
    const { target } = (await server.inject({ method: "GET", url: `/admin/reports/${r.id}`, headers: asAdmin })).json().data;
    expect(target.event).toBeUndefined();
  });
});

describe("where a report happened", () => {
  const SPACE = "report-place";
  beforeEach(async () => {
    await db.insert(spaces).values({
      id: SPACE,
      hostRelay: "wss://relay.test",
      name: "Night Bus",
      picture: "https://media.test/bus.png",
      creatorPubkey: MARCUS.pubkey,
      createdAt: 1,
    });
    await db.insert(spaceMembers).values([MARCUS, SAGE].map((p) => ({ spaceId: SPACE, pubkey: p.pubkey })));
    await db.insert(spaceChannels).values({ id: "late", spaceId: SPACE, type: "voice", label: "#late", position: 0 });
  });
  const row = { id: SPACE, name: "Night Bus", picture: "https://media.test/bus.png" };
  const place = { ...row, creatorPubkey: MARCUS.pubkey, members: 2 };
  const voice = { targetType: "voice" as const, targetKind: null };

  async function read(over: Partial<ReportInput>) {
    const r = await file(over);
    const detail = (await server.inject({ method: "GET", url: `/admin/reports/${r.id}`, headers: asAdmin })).json().data;
    const list = (await server.inject({ method: "GET", url: "/admin/reports", headers: asAdmin })).json().data.reports;
    return { detail, listed: list.find((x: { id: string }) => x.id === r.id) };
  }

  it("a reported space comes with its name, and is about whoever runs it, not whoever the reporter named", async () => {
    for (const targetPubkey of [null, SAGE.pubkey]) {
      const reporterPubkey = targetPubkey ? LUNA.pubkey : SAGE.pubkey;
      const { detail, listed } = await read({ ...voice, reporterPubkey, targetPubkey, targetContext: { spaceId: SPACE } });
      expect(listed).toMatchObject({ targetPubkey: MARCUS.pubkey, space: row });
      expect(detail.report).toMatchObject({ targetPubkey: MARCUS.pubkey, space: row });
      expect(detail.target.space).toEqual(place);
    }
  });

  it("a voice room comes with its own name too, and stays about the person reported", async () => {
    for (const [i, roomId] of ["late", `${SPACE}:late`].entries()) {
      const { detail } = await read({ ...voice, targetPubkey: [SAGE, LUNA][i].pubkey, reporterPubkey: DECKARD.pubkey, targetContext: { spaceId: SPACE, roomId } });
      expect(detail.report.targetPubkey).toBe([SAGE, LUNA][i].pubkey);
      expect(detail.target.space).toEqual({ ...place, room: "#late" });
    }
    // A room this space doesn't have is not given a name.
    const { detail } = await read({ ...voice, targetPubkey: MARCUS.pubkey, targetContext: { spaceId: SPACE, roomId: "unknown" } });
    expect(detail.target.space).toEqual(place);
  });

  it("a message says which space it was sent in; a post sent nowhere says nothing", async () => {
    const at = Math.floor(Date.now() / 1000);
    const sent = finalizeEvent({ kind: 9, created_at: at, tags: [["h", SPACE], ["channel", "general"]], content: "go home" }, MARCUS.secretKey);
    const loose = note("nowhere");
    for (const ev of [sent, loose]) await insertRelayEvent(ev);
    expect((await read({ targetEventId: sent.id, targetKind: 9 })).detail.target.space).toEqual(place);
    const { detail, listed } = await read({ targetEventId: loose.id });
    expect(detail.target).not.toHaveProperty("space");
    expect(listed).not.toHaveProperty("space");
  });

  it("a space this server doesn't hold keeps its id and the account the reporter named", async () => {
    const { detail, listed } = await read({ ...voice, targetPubkey: SAGE.pubkey, targetContext: { spaceId: "elsewhere" } });
    expect(listed).toMatchObject({ targetPubkey: SAGE.pubkey, targetContext: { spaceId: "elsewhere" } });
    expect(listed).not.toHaveProperty("space");
    expect(detail.target).not.toHaveProperty("space");
  });
});

describe("GET /admin/reports/:id — reporter", () => {
  async function detailOf(id: string) {
    const res = await server.inject({ method: "GET", url: `/admin/reports/${id}`, headers: asAdmin });
    expect(res.statusCode).toBe(200);
    return res.json().data as { reporter?: Record<string, unknown> };
  }
  let seq = 0;
  const targetId = () => `ad${(seq++).toString(16).padStart(4, "0")}`.padEnd(64, "0");
  function relayRow(pubkey: string, kind: number, createdAt: number, tags: string[][] = []) {
    return { id: targetId(), pubkey, kind, tags, content: "", created_at: createdAt, sig: "0".repeat(128) };
  }

  it("is omitted for a guest report", async () => {
    const r = await file({ source: "http", reporterPubkey: null, reporterIpHash: "guest-hash", targetType: "user", targetKind: null });
    const { reporter } = await detailOf(r.id);
    expect(reporter).toBeUndefined();
  });

  it("describes an account that has nothing here but the report itself", async () => {
    const r = await file({ reporterPubkey: REPORTER, targetType: "user", targetKind: null });
    const { reporter } = await detailOf(r.id);
    expect(reporter).toEqual({
      pubkey: REPORTER,
      appUser: false,
      firstSeenAt: r.createdAt.toISOString(),
      spacesJoined: 0,
      contentEventsHere: 0,
      reportsFiled: 1,
      reportsFiledLast24h: 1,
      reportsDismissedAsForeign: 0,
      reportsActioned: 0,
    });
    // Nothing in the block is ever null except firstSeenAt.
    expect(Object.entries(reporter!).filter(([k, v]) => v === null && k !== "firstSeenAt")).toEqual([]);
  });

  it("counts every signal: spaces, content, reports by status and recency, with firstSeenAt from the earliest source", async () => {
    const now = Math.floor(Date.now() / 1000);
    // The relay has the earliest trace: a note from 2024, long before any app row.
    const earliest = Math.floor(Date.UTC(2024, 0, 15, 12, 0, 0) / 1000);
    await insertRelayEvent(relayRow(REPORTER, 1, earliest));
    await insertRelayEvent(relayRow(REPORTER, 9, now - 60, [["h", "ad-space-1"]]));
    // Nothing a person can look at: a reaction, a profile, a wrap, a report.
    await insertRelayEvent(relayRow(REPORTER, 7, now - 60, [["e", targetId()]]));
    await insertRelayEvent(relayRow(REPORTER, 0, now - 55));
    await insertRelayEvent(relayRow(REPORTER, 1059, now - 50, [["p", MARCUS.pubkey]]));
    await insertRelayEvent(relayRow(REPORTER, 1984, now - 40, [["p", MARCUS.pubkey, "spam"]]));

    await db.insert(spaces).values([
      { id: "ad-space-1", hostRelay: "wss://relay.thewired.app", name: "one", createdAt: Date.now() },
      { id: "ad-space-2", hostRelay: "wss://relay.thewired.app", name: "two", createdAt: Date.now() },
    ]);
    await db.insert(spaceMembers).values([
      { spaceId: "ad-space-1", pubkey: REPORTER, joinedAt: new Date("2025-06-01T00:00:00Z") },
      { spaceId: "ad-space-2", pubkey: REPORTER },
      { spaceId: "ad-space-1", pubkey: SAGE.pubkey },
    ]);

    // Reports by the reporter: the viewed one (open), one open from 3 days
    // ago, one actioned, one dismissed as foreign, one dismissed by a person.
    const viewed = await file({ reporterPubkey: REPORTER, targetEventId: targetId() });
    const [old] = await db
      .insert(reports)
      .values({ id: "ad-old", source: "nostr", reporterPubkey: REPORTER, targetType: "event", targetEventId: targetId(),
        targetPubkey: MARCUS.pubkey, category: "spam", reportEventId: targetId(),
        createdAt: new Date(Date.now() - 3 * 86_400_000) })
      .returning();
    expect(old.status).toBe("open");
    await db.insert(reports).values([
      { id: "ad-actioned", source: "nostr", reporterPubkey: REPORTER, targetType: "event", targetEventId: targetId(),
        targetPubkey: MARCUS.pubkey, category: "spam", reportEventId: targetId(), status: "actioned", resolution: "remove_event" },
      { id: "ad-foreign", source: "nostr", reporterPubkey: REPORTER, targetType: "event", targetEventId: targetId(),
        targetPubkey: SAGE.pubkey, category: "spam", reportEventId: targetId(), status: "dismissed", resolution: "foreign", resolvedBy: "system" },
      { id: "ad-dismissed", source: "nostr", reporterPubkey: REPORTER, targetType: "user",
        targetPubkey: SAGE.pubkey, category: "other", reportEventId: targetId(), status: "dismissed", resolution: "dismiss", resolvedBy: DECKARD.pubkey },
      // Someone else's reports never count.
      { id: "ad-other", source: "nostr", reporterPubkey: SAGE.pubkey, targetType: "user",
        targetPubkey: MARCUS.pubkey, category: "spam", reportEventId: targetId() },
    ]);

    const { reporter } = await detailOf(viewed.id);
    expect(reporter).toEqual({
      pubkey: REPORTER,
      appUser: true,
      firstSeenAt: new Date(earliest * 1000).toISOString(),
      spacesJoined: 2,
      contentEventsHere: 2,
      reportsFiled: 5,
      reportsFiledLast24h: 4,
      reportsDismissedAsForeign: 1,
      reportsActioned: 1,
    });
  });

  it("takes firstSeenAt from whichever app table is earliest when the relay has nothing", async () => {
    await db.insert(nip05Identities).values({ username: "ad-reporter", pubkey: REPORTER, createdAt: new Date("2025-03-03T03:03:03.000Z") });
    await db.insert(pushDevices).values({ id: "ad-dev", pubkey: REPORTER, provider: "expo", token: "ad-token", platform: "ios",
      createdAt: new Date("2025-02-02T02:02:02.000Z") });
    const r = await file({ reporterPubkey: REPORTER, targetType: "user", targetKind: null });
    const { reporter } = await detailOf(r.id);
    expect(reporter).toMatchObject({ appUser: true, firstSeenAt: "2025-02-02T02:02:02.000Z", spacesJoined: 0, contentEventsHere: 0 });
  });

  it("an account whose only footprint is a relay event is not an app user, but is seen from that event", async () => {
    const when = Math.floor(Date.UTC(2025, 7, 8, 9, 10, 11) / 1000);
    await insertRelayEvent(relayRow(REPORTER, 1, when));
    const r = await file({ reporterPubkey: REPORTER, targetType: "user", targetKind: null });
    const { reporter } = await detailOf(r.id);
    expect(reporter).toMatchObject({
      appUser: false,
      firstSeenAt: new Date(when * 1000).toISOString(),
      contentEventsHere: 1,
      reportsFiled: 1,
    });
  });

  it("an HTTP report makes its reporter an app user", async () => {
    const r = await file({ source: "http", reporterPubkey: REPORTER, targetType: "user", targetKind: null });
    const { reporter } = await detailOf(r.id);
    expect(reporter).toMatchObject({ appUser: true, reportsFiled: 1 });
  });

  it("copes with a malformed reporter pubkey in a stored row", async () => {
    const [row] = await db
      .insert(reports)
      .values({ id: "ad-malformed", source: "nostr", reporterPubkey: "not a pubkey'; --", targetType: "user",
        targetPubkey: MARCUS.pubkey, category: "spam", reportEventId: targetId() })
      .returning();
    const { reporter } = await detailOf(row.id);
    expect(reporter).toMatchObject({ pubkey: "not a pubkey'; --", appUser: false, firstSeenAt: null, reportsFiled: 0, contentEventsHere: 0 });
  });
});

describe("POST /admin/reports/:id/resolve", () => {
  it("dismiss closes the report; a dismissed report takes no further action", async () => {
    const r = await file({ targetType: "user", targetKind: null });
    const res = await resolve(r.id, "dismiss", "not spam");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.report).toMatchObject({
      status: "dismissed",
      resolution: "dismiss",
      resolutionNote: "not spam",
      resolvedBy: DECKARD.pubkey,
    });
    const again = await resolve(r.id, "suspend_pubkey");
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("REPORT_DISMISSED");
  });

  it("remove_event tombstones + deletes the event, closes sibling reports, audits — then suspend_pubkey still works", async () => {
    const ev = note("abuse");
    await insertRelayEvent(ev);
    const r = await file({ targetEventId: ev.id });
    const sibling = await file({ reporterPubkey: SAGE.pubkey, targetEventId: ev.id, category: "harassment" });
    const unrelated = await file({ reporterPubkey: SAGE.pubkey, targetType: "user", targetKind: null });
    const deleteDocument = getMeilisearchClient().index("events").deleteDocument as Mock;
    deleteDocument.mockClear();

    const res = await resolve(r.id, "remove_event");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.report).toMatchObject({ status: "actioned", resolution: "remove_event" });
    expect(res.json().data.closedSiblings).toBe(1);

    expect(await relayRow(ev.id)).toBeUndefined();
    const [tomb] = (await db.execute(
      sql`SELECT event, removed_by, report_id, restored_at FROM relay.tombstones WHERE event_id = ${ev.id}`,
    )) as unknown as Array<{ event: { content: string }; removed_by: string; report_id: string; restored_at: Date | null }>;
    expect(tomb).toMatchObject({ removed_by: DECKARD.pubkey, report_id: r.id, restored_at: null });
    expect(tomb.event.content).toBe("abuse");
    expect(deleteDocument).toHaveBeenCalledWith(ev.id);

    const [sib] = await db.select().from(reports).where(eq(reports.id, sibling.id));
    expect(sib).toMatchObject({ status: "actioned", resolution: "remove_event" });
    const [other] = await db.select().from(reports).where(eq(reports.id, unrelated.id));
    expect(other.status).toBe("open");

    // Remove, then suspend: allowed on an actioned report.
    const suspend = await resolve(r.id, "suspend_pubkey");
    expect(suspend.statusCode).toBe(200);
    expect(suspend.json().data.report.resolution).toBe("suspend_pubkey");
    const [susp] = (await db.execute(
      sql`SELECT suspended_by, lifted_at FROM relay.suspended_pubkeys WHERE pubkey = ${MARCUS.pubkey}`,
    )) as unknown as Array<{ suspended_by: string; lifted_at: Date | null }>;
    expect(susp).toEqual({ suspended_by: DECKARD.pubkey, lifted_at: null });
    // The unrelated user report against the same account closes with it.
    const [otherAfter] = await db.select().from(reports).where(eq(reports.id, unrelated.id));
    expect(otherAfter).toMatchObject({ status: "actioned", resolution: "suspend_pubkey" });

    // An actioned report cannot be dismissed.
    expect((await resolve(r.id, "dismiss")).json().code).toBe("REPORT_ACTIONED");

    const audit = await db.select().from(moderationAuditLog);
    expect(audit.map((a) => a.action).sort()).toEqual(["report_remove_event", "report_suspend_pubkey"]);
    expect(audit.every((a) => a.spaceId === null && a.actorPubkey === DECKARD.pubkey)).toBe(true);
    expect(JSON.parse(audit[0].details!)).toHaveProperty("reportId", r.id);
  });

  it("remove_music goes through deleteMusic and tombstones every stored version", async () => {
    const slug = "admin-test-song";
    const id = await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug });
    const coordinate = `31683:${MARCUS.pubkey}:${slug}`;
    const r = await file({ targetType: "track", targetEventId: id, targetCoordinate: coordinate, targetKind: 31683, category: "copyright" });

    const res = await resolve(r.id, "remove_music");
    expect(res.statusCode).toBe(200);
    expect(await relayRow(id)).toBeUndefined();
    const tombs = (await db.execute(sql`SELECT kind FROM relay.tombstones WHERE event_id = ${id}`)) as unknown as unknown[];
    expect(tombs).toHaveLength(1);
  });

  it("remove_event on a track is routed to the music path", async () => {
    const slug = "admin-test-routed";
    const id = await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug });
    const r = await file({ targetType: "track", targetEventId: id, targetKind: 31683 });
    const res = await resolve(r.id, "remove_event");
    expect(res.statusCode).toBe(200);
    const [audit] = await db.select().from(moderationAuditLog);
    expect(audit.action).toBe("report_remove_music");
  });

  it("refuses actions the target cannot take", async () => {
    const user = await file({ targetType: "user", targetKind: null });
    expect((await resolve(user.id, "remove_event")).json().code).toBe("TARGET_NOT_REMOVABLE");
    const gone = await file({ targetEventId: "b2".repeat(32), reporterPubkey: SAGE.pubkey });
    expect((await resolve(gone.id, "remove_event")).statusCode).toBe(404);
    const ev = note("not music");
    await insertRelayEvent(ev);
    const notMusic = await file({ targetEventId: ev.id, reporterPubkey: DECKARD.pubkey });
    expect((await resolve(notMusic.id, "remove_music")).json().code).toBe("NOT_MUSIC");
    expect((await resolve(notMusic.id, "ban_forever")).statusCode).toBe(400);
    expect((await resolve("nope", "dismiss")).statusCode).toBe(404);
  });

  it("dismiss with `all` clears every open report about the account; without it, only the one", async () => {
    const reported = async (reporter: string, over: Partial<ReportInput> = {}) =>
      (await file({ reporterPubkey: reporter, targetType: "user", targetKind: null, ...over })).id;
    const [one, two] = [await reported(LUNA.pubkey), await reported(SAGE.pubkey)];
    const post = await reported(SAGE.pubkey, { targetType: "event", targetEventId: "c3".repeat(32), targetKind: 1 });
    const someoneElse = await reported(SAGE.pubkey, { targetPubkey: LUNA.pubkey });
    const statusOf = async (id: string) => (await db.select().from(reports).where(eq(reports.id, id)))[0].status;

    const single = await resolve(one, "dismiss");
    expect(single.json().data.closedSiblings).toBe(0);
    expect(await statusOf(two)).toBe("open");

    const all = await server.inject({ method: "POST", url: `/admin/reports/${two}/resolve`, headers: asAdmin, payload: { action: "dismiss", all: true } });
    expect(all.json().data).toMatchObject({ report: { status: "dismissed" }, closedSiblings: 1 });
    expect(await statusOf(post)).toBe("dismissed");
    expect(await statusOf(someoneElse)).toBe("open");

    // On record as one decision each, with how many reports it answered.
    const log = await server.inject({ method: "GET", url: `/admin/audit-log?action=report_dismiss&target=${MARCUS.pubkey}`, headers: asAdmin });
    const entries = log.json().data.entries as Array<{ details: Record<string, unknown> }>;
    expect(entries.map((e) => [e.details.reportId, e.details.closedReports])).toEqual([
      [two, 1],
      [one, undefined],
    ]);
  });

  it("a suspension answers every other open report about the account or its posts, and no other", async () => {
    const ev = note("theirs");
    await insertRelayEvent(ev);
    const user = await file({ targetType: "user", targetKind: null });
    // A report can name a post without its author.
    const byEvent = await file({ reporterPubkey: SAGE.pubkey, targetEventId: ev.id, targetPubkey: null });
    const byCoordinate = await file({ reporterPubkey: SAGE.pubkey, targetType: "track", targetCoordinate: `31683:${MARCUS.pubkey}:x`, targetPubkey: null, targetKind: 31683 });
    const other = await file({ reporterPubkey: SAGE.pubkey, targetType: "user", targetPubkey: LUNA.pubkey, targetKind: null });

    const res = await resolve(user.id, "suspend_pubkey", "bot");
    expect(res.json().data.closedSiblings).toBe(2);
    const byId = new Map((await db.select().from(reports)).map((r) => [r.id, r]));
    for (const r of [byEvent, byCoordinate]) {
      expect(byId.get(r.id)).toMatchObject({
        status: "actioned", resolution: "suspend_pubkey", resolvedBy: DECKARD.pubkey, resolutionNote: `via report ${user.id}`,
      });
    }
    expect(byId.get(user.id)).toMatchObject({ resolutionNote: "bot" });
    expect(byId.get(other.id)!.status).toBe("open");
    const [audit] = await db.select().from(moderationAuditLog);
    expect(JSON.parse(audit.details!)).toEqual({ reportId: user.id, note: "bot", closedReports: 2 });
  });

  it("an admin account can't be suspended or shadowed; the report stays open", async () => {
    const r = await file({ targetType: "user", targetPubkey: DECKARD.pubkey, targetKind: null });
    for (const action of ["suspend_pubkey", "shadow_pubkey"]) {
      const res = await resolve(r.id, action);
      expect([res.statusCode, res.json().code], action).toEqual([409, "TARGET_IS_ADMIN"]);
    }
    expect((await db.select().from(reports).where(eq(reports.id, r.id)))[0].status).toBe("open");
    expect((await db.execute(sql`SELECT 1 FROM relay.suspended_pubkeys`)) as unknown as unknown[]).toHaveLength(0);
    expect(await db.select().from(moderationAuditLog)).toHaveLength(0);
  });

  it("escalate records the report as actioned and audits it, removing nothing", async () => {
    const ev = note("illegal");
    await insertRelayEvent(ev);
    const r = await file({ targetEventId: ev.id, category: "illegal" });
    const res = await resolve(r.id, "escalate", "sent to NCMEC");
    expect(res.json().data.report).toMatchObject({ status: "actioned", resolution: "escalate" });
    expect(await relayRow(ev.id)).toBeDefined();
    const [audit] = await db.select().from(moderationAuditLog);
    expect(audit.action).toBe("report_escalate");
  });
});

describe("a report that names somebody else as the author", () => {
  // MARCUS posted it. LUNA reports it and says it was SAGE's.
  const TRACK = "misnamed-track";
  const address = `31683:${MARCUS.pubkey}:${TRACK}`;
  const misnamed = (over: Partial<ReportInput>) => file({ targetPubkey: SAGE.pubkey, ...over });
  const shown = async (id: string) =>
    (await server.inject({ method: "GET", url: `/admin/reports/${id}`, headers: asAdmin })).json().data;
  const suspended = async () =>
    ((await db.execute(sql`SELECT pubkey, mode FROM relay.suspended_pubkeys WHERE lifted_at IS NULL`)) as unknown as Array<{
      pubkey: string;
      mode: string;
    }>).map((r) => [r.pubkey, r.mode]);
  /** Its author deletes a post, as the relay records it. */
  async function authorDeletes(ev: { id: string; pubkey: string }) {
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${ev.id}`);
    await db.execute(
      sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${ev.id}, ${ev.pubkey}, ${ev.pubkey})
          ON CONFLICT DO NOTHING`,
    );
  }
  /** A release of LUNA's, the rival in these: gone again after the test. */
  const RIVAL = "misnamed-rival-track";
  const rivalAddress = `31683:${LUNA.pubkey}:${RIVAL}`;
  const rivalRelease = () => insertMusicEvent({ kind: 31683, pubkey: LUNA.pubkey, slug: RIVAL });
  afterEach(async () => {
    await deleteRelayEventsByPubkey([LUNA.pubkey]);
    await db.execute(sql`DELETE FROM relay.deleted_events WHERE pubkey = ${MARCUS.pubkey}`);
  });
  /** A post of MARCUS's that an admin took down: only the kept copy is left. */
  async function takenDown() {
    const ev = note("spam, removed");
    await insertRelayEvent(ev);
    const first = await file({ reporterPubkey: REPORTER, targetEventId: ev.id });
    expect((await resolve(first.id, "remove_event")).statusCode).toBe(200);
    expect(await relayRow(ev.id)).toBeUndefined();
    return ev;
  }

  beforeEach(async () => {
    await db.insert(cachedProfiles).values([
      { pubkey: MARCUS.pubkey, name: "marcus", fetchedAt: Date.now() },
      { pubkey: SAGE.pubkey, name: "sage", fetchedAt: Date.now() },
    ]);
  });

  it("shows the post beside its author's profile, and says whom the reporter named", async () => {
    const ev = note("buy my coin");
    await insertRelayEvent(ev);
    await suspendPubkey(SAGE.pubkey, { actor: "cli:test" });
    const r = await misnamed({ targetEventId: ev.id });

    const { report, target } = await shown(r.id);
    expect(target.event).toMatchObject({ id: ev.id, pubkey: MARCUS.pubkey });
    expect(target.profile).toEqual({ pubkey: MARCUS.pubkey, name: "marcus" });
    expect(target.account).toMatchObject({ postsHere: 1 });
    // SAGE's suspension says nothing about the account this is about.
    expect(target.suspended).toBe(false);
    expect(report).toMatchObject({ targetPubkey: MARCUS.pubkey, namedPubkey: SAGE.pubkey });

    // The queue says the same, and a report that names the author has nothing to add.
    const honest = await file({ reporterPubkey: REPORTER, targetEventId: ev.id });
    const queue = (await server.inject({ method: "GET", url: "/admin/reports", headers: asAdmin })).json().data.reports;
    expect(queue.map((q: { id: string; targetPubkey: string; namedPubkey?: string }) => [q.id, q.targetPubkey, q.namedPubkey])).toEqual([
      [honest.id, MARCUS.pubkey, undefined],
      [r.id, MARCUS.pubkey, SAGE.pubkey],
    ]);
  });

  it("counts earlier reports about the author, not about the account that was named", async () => {
    const ev = note("buy my coin");
    await insertRelayEvent(ev);
    await file({ reporterPubkey: REPORTER, targetType: "user", targetKind: null });
    for (const reporter of [REPORTER, DECKARD.pubkey]) {
      await file({ reporterPubkey: reporter, targetType: "user", targetKind: null, targetPubkey: SAGE.pubkey });
    }
    // Another post of the author's, reported under SAGE's name as well.
    const other = note("buy my other coin");
    await insertRelayEvent(other);
    await misnamed({ reporterPubkey: DECKARD.pubkey, targetEventId: other.id });
    const r = await misnamed({ targetEventId: ev.id });
    expect((await shown(r.id)).target).toMatchObject({ priorReports: 2, distinctReporters: 2 });
  });

  it("is filed under the author: in that account's queue, and answered when that account is suspended", async () => {
    const [one, two] = [note("coin one"), note("coin two")];
    for (const ev of [one, two]) await insertRelayEvent(ev);
    const first = await misnamed({ targetEventId: one.id });
    const second = await misnamed({ reporterPubkey: REPORTER, targetEventId: two.id });
    const aboutNamed = await file({ reporterPubkey: REPORTER, targetType: "user", targetKind: null, targetPubkey: SAGE.pubkey });
    const queue = async (target: string) =>
      ((await server.inject({ method: "GET", url: `/admin/reports?target=${target}`, headers: asAdmin })).json().data.reports as Array<{ id: string }>)
        .map((q) => q.id)
        .sort();
    expect(await queue(MARCUS.pubkey)).toEqual([first.id, second.id].sort());
    expect(await queue(SAGE.pubkey)).toEqual([aboutNamed.id]);

    expect((await resolve(first.id, "suspend_pubkey")).json().data.closedSiblings).toBe(1);
    const status = new Map((await db.select().from(reports)).map((row) => [row.id, row.status]));
    expect([status.get(second.id), status.get(aboutNamed.id)]).toEqual(["actioned", "open"]);
  });

  it.each(["suspend_pubkey", "shadow_pubkey"])("%s lands on the author", async (action) => {
    const ev = note("buy my coin");
    await insertRelayEvent(ev);
    const r = await misnamed({ targetEventId: ev.id });

    const res = await resolve(r.id, action);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.report).toMatchObject({ status: "actioned", targetPubkey: MARCUS.pubkey });
    expect(await suspended()).toEqual([[MARCUS.pubkey, action === "shadow_pubkey" ? "shadowed" : "suspended"]]);
    const [audit] = await db.select().from(moderationAuditLog);
    expect(audit).toMatchObject({ action: `report_${action}`, targetPubkey: MARCUS.pubkey });
  });

  it("goes by the author of a release that is found by its address", async () => {
    await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug: TRACK });
    const r = await misnamed({ targetType: "track", targetCoordinate: address, targetKind: 31683 });

    const { report, target } = await shown(r.id);
    expect(target.event).toMatchObject({ pubkey: MARCUS.pubkey });
    expect(target.profile).toMatchObject({ pubkey: MARCUS.pubkey });
    expect(report).toMatchObject({ targetPubkey: MARCUS.pubkey, namedPubkey: SAGE.pubkey });
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[MARCUS.pubkey, "suspended"]]);
  });

  it("goes by the author of a post that was taken down, from the copy that was kept", async () => {
    const ev = await takenDown();
    const r = await misnamed({ targetEventId: ev.id });

    const { report, target } = await shown(r.id);
    expect(target).toMatchObject({ presence: "removed", event: { pubkey: MARCUS.pubkey }, profile: { pubkey: MARCUS.pubkey } });
    expect(report).toMatchObject({ targetPubkey: MARCUS.pubkey, namedPubkey: SAGE.pubkey });
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[MARCUS.pubkey, "suspended"]]);
  });

  it("is about the post it names by id, when its address is somebody else's", async () => {
    // By id a post of MARCUS's that was taken down, by address a release of LUNA's that is here.
    const gone = await takenDown();
    const theirs = await rivalRelease();
    const r = await file({
      reporterPubkey: REPORTER,
      targetType: "track",
      targetEventId: gone.id,
      targetCoordinate: rivalAddress,
      targetKind: 31683,
      targetPubkey: LUNA.pubkey,
    });

    const { report, target } = await shown(r.id);
    expect(target).toMatchObject({ presence: "removed", event: { id: gone.id, pubkey: MARCUS.pubkey } });
    expect(report).toMatchObject({ targetPubkey: MARCUS.pubkey, namedPubkey: LUNA.pubkey });
    // What it removes was removed before, and the suspension is MARCUS's.
    expect((await resolve(r.id, "remove_music")).json().data.report).toMatchObject({ status: "actioned" });
    expect(await relayRow(theirs)).toBeDefined();
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[MARCUS.pubkey, "suspended"]]);
  });

  it("removes the release it showed, not the one at the address beside it", async () => {
    const own = await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug: TRACK });
    const theirs = await rivalRelease();
    const aboutTheirs = await file({ reporterPubkey: SAGE.pubkey, targetType: "track", targetCoordinate: rivalAddress, targetKind: 31683, targetPubkey: LUNA.pubkey });
    const r = await file({
      reporterPubkey: REPORTER,
      targetType: "track",
      targetEventId: own,
      targetCoordinate: rivalAddress,
      targetKind: 31683,
      targetPubkey: LUNA.pubkey,
    });
    expect((await shown(r.id)).target.event).toMatchObject({ id: own, pubkey: MARCUS.pubkey });

    const res = await resolve(r.id, "remove_music");
    expect(res.statusCode).toBe(200);
    expect(await relayRow(own)).toBeUndefined();
    expect(await relayRow(theirs)).toBeDefined();
    // The report about LUNA's release is not answered by this.
    expect(res.json().data.closedSiblings).toBe(0);
    expect((await db.select().from(reports).where(eq(reports.id, aboutTheirs.id)))[0].status).toBe("open");
    const [audit] = await db.select().from(moderationAuditLog);
    expect(audit).toMatchObject({ action: "report_remove_music", targetPubkey: MARCUS.pubkey });
  });

  it("stays about the author when the author deletes the post before anyone acts", async () => {
    const ev = note("buy my coin, quick");
    await insertRelayEvent(ev);
    const r = await misnamed({ targetEventId: ev.id });
    await authorDeletes(ev);

    const { report, target } = await shown(r.id);
    expect(target).toMatchObject({ presence: "deleted", profile: { pubkey: MARCUS.pubkey } });
    expect(report).toMatchObject({ targetPubkey: MARCUS.pubkey, namedPubkey: SAGE.pubkey });
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[MARCUS.pubkey, "suspended"]]);
  });

  // A report from before this was kept is asked the first time it is shown.
  it.each([
    ["opened", async (id: string) => (await shown(id)).report],
    [
      "listed",
      async (id: string) =>
        ((await server.inject({ method: "GET", url: "/admin/reports", headers: asAdmin })).json().data.reports as Array<{ id: string }>).find(
          (q) => q.id === id,
        ),
    ],
  ])("keeps the author a reviewer was shown when it was %s, for a report from before authors were kept", async (_how, look) => {
    const ev = note("buy my coin, quicker");
    await insertRelayEvent(ev);
    const r = await misnamed({ targetEventId: ev.id });
    await db.update(reports).set({ authorPubkey: null, postCoordinate: null, postCheckedAt: null }).where(eq(reports.id, r.id));

    // The reviewer looks, the author deletes, the reviewer acts.
    expect(await look(r.id)).toMatchObject({ targetPubkey: MARCUS.pubkey });
    await authorDeletes(ev);
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[MARCUS.pubkey, "suspended"]]);
  });

  // Anyone can bring somebody's signed event to the relay, at any moment.
  it("is not moved to somebody else by an event with its id that is published later", async () => {
    // By address a release of MARCUS's that is here. By id a post of LUNA's that is not, yet.
    await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug: TRACK });
    const late = note("nothing wrong with this", LUNA.secretKey);
    const r = await misnamed({ reporterPubkey: REPORTER, targetType: "track", targetEventId: late.id, targetCoordinate: address, targetKind: 31683 });
    expect((await shown(r.id)).target.event).toMatchObject({ pubkey: MARCUS.pubkey });

    await insertRelayEvent(late);
    const { report, target } = await shown(r.id);
    expect(target.event).toMatchObject({ pubkey: MARCUS.pubkey });
    expect(report.targetPubkey).toBe(MARCUS.pubkey);
    expect((await resolve(r.id, "remove_event")).statusCode).toBe(200);
    expect(await relayRow(late.id)).toBeDefined();
    expect(await relayRow(target.event.id)).toBeUndefined();
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[MARCUS.pubkey, "suspended"]]);
  });

  it("stays about nothing that is here when its post only arrives later", async () => {
    const late = note("published after the report", LUNA.secretKey);
    const r = await misnamed({ targetEventId: late.id });
    expect((await shown(r.id)).target).toMatchObject({ presence: "absent", profile: { pubkey: SAGE.pubkey } });

    await insertRelayEvent(late);
    const { report, target } = await shown(r.id);
    expect(target).not.toHaveProperty("event");
    expect(target).toMatchObject({ presence: "absent", profile: { pubkey: SAGE.pubkey } });
    expect(report.targetPubkey).toBe(SAGE.pubkey);
    const res = await resolve(r.id, "remove_event");
    expect([res.statusCode, res.json().code]).toEqual([404, "EVENT_NOT_FOUND"]);
    expect(await relayRow(late.id)).toBeDefined();
    // The account that was shown, and LUNA is nowhere in it.
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[SAGE.pubkey, "suspended"]]);
  });

  it("removes nothing else of the author's once the post it named is gone", async () => {
    // By id a note of MARCUS's, by address a release of his that has nothing to do with it.
    const ev = note("the post that was reported");
    await insertRelayEvent(ev);
    const release = await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug: TRACK });
    const r = await file({ reporterPubkey: REPORTER, targetType: "track", targetEventId: ev.id, targetCoordinate: address, targetKind: 31683 });
    expect((await shown(r.id)).target.event).toMatchObject({ id: ev.id });

    await authorDeletes(ev);
    expect((await shown(r.id)).target).not.toHaveProperty("event");
    for (const action of ["remove_music", "remove_event"]) {
      const res = await resolve(r.id, action);
      expect([res.statusCode, res.json().code], action).toEqual([404, "EVENT_NOT_FOUND"]);
    }
    expect(await relayRow(release)).toBeDefined();
  });

  it("answers the other reports of the release it removed, not one that only carries its address", async () => {
    const release = await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug: TRACK });
    const lunas = note("a post of LUNA's", LUNA.secretKey);
    await insertRelayEvent(lunas);
    const track = { targetType: "track", targetCoordinate: address, targetKind: 31683 } as const;
    const aboutLunas = await file({ ...track, reporterPubkey: SAGE.pubkey, targetEventId: lunas.id, targetPubkey: LUNA.pubkey });
    const sameRelease = await file({ ...track, reporterPubkey: DECKARD.pubkey });
    const r = await file({ ...track, reporterPubkey: REPORTER, targetEventId: release });

    expect((await resolve(r.id, "remove_music")).json().data.closedSiblings).toBe(1);
    const status = new Map((await db.select().from(reports)).map((row) => [row.id, row.status]));
    expect([status.get(sameRelease.id), status.get(aboutLunas.id)]).toEqual(["actioned", "open"]);
    expect(await relayRow(lunas.id)).toBeDefined();
  });

  // Which other reports an action answers. Closing one unread is how a report gets lost.
  it("does not answer the reports of a post it only named beside the release it removed", async () => {
    // LUNA's release is here. The post of MARCUS's that the report names by id is not, yet.
    const release = await rivalRelease();
    const spam = note("the post people will report");
    const r = await file({ reporterPubkey: REPORTER, targetType: "track", targetEventId: spam.id, targetCoordinate: rivalAddress, targetKind: 31683, targetPubkey: LUNA.pubkey });
    await insertRelayEvent(spam);
    const honest = await file({ reporterPubkey: SAGE.pubkey, targetEventId: spam.id });

    const res = await resolve(r.id, "remove_music");
    expect(res.statusCode).toBe(200);
    expect(await relayRow(release)).toBeUndefined();
    expect(res.json().data.closedSiblings).toBe(0);
    expect((await db.select().from(reports).where(eq(reports.id, honest.id)))[0].status).toBe("open");
    expect(await relayRow(spam.id)).toBeDefined();
  });

  it("dismissing all of a report about nobody leaves the reports about somebody's post", async () => {
    const late = note("reported before it was here");
    const aboutNobody = await file({ reporterPubkey: REPORTER, targetEventId: late.id, targetPubkey: null });
    const alsoNobody = await file({ reporterPubkey: DECKARD.pubkey, targetEventId: late.id, targetPubkey: null });
    await insertRelayEvent(late);
    const honest = await file({ reporterPubkey: SAGE.pubkey, targetEventId: late.id });

    const res = await server.inject({ method: "POST", url: `/admin/reports/${aboutNobody.id}/resolve`, headers: asAdmin, payload: { action: "dismiss", all: true } });
    expect(res.json().data.closedSiblings).toBe(1);
    const status = new Map((await db.select().from(reports)).map((row) => [row.id, row.status]));
    expect([status.get(alsoNobody.id), status.get(honest.id)]).toEqual(["dismissed", "open"]);
  });

  it("does not take another post of the author's that was taken down for the release it is about", async () => {
    // Found by its address. The id beside it is another post of MARCUS's, which arrives and is taken down.
    const release = await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug: TRACK });
    const other = note("another post of his");
    const r = await file({ reporterPubkey: REPORTER, targetType: "track", targetEventId: other.id, targetCoordinate: address, targetKind: 31683 });
    await insertRelayEvent(other);
    const aboutOther = await file({ reporterPubkey: SAGE.pubkey, targetEventId: other.id });
    expect((await resolve(aboutOther.id, "remove_event")).statusCode).toBe(200);
    // And the release is gone by its author's own hand.
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${release}`);

    const { target } = await shown(r.id);
    expect(target).not.toHaveProperty("event");
    expect(target.presence).toBe("absent");
    const res = await resolve(r.id, "remove_music");
    expect([res.statusCode, res.json().code]).toEqual([404, "EVENT_NOT_FOUND"]);
  });

  it("takes down the one release, also when its name is a single letter that every release carries", async () => {
    // Each release has a tag ["d", <name>], and this one is named "d".
    const named = await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug: "d" });
    const other = await insertMusicEvent({ kind: 31683, pubkey: MARCUS.pubkey, slug: TRACK });
    const r = await file({ reporterPubkey: REPORTER, targetType: "track", targetCoordinate: `31683:${MARCUS.pubkey}:d`, targetKind: 31683 });

    expect((await resolve(r.id, "remove_music")).statusCode).toBe(200);
    expect(await relayRow(named)).toBeUndefined();
    expect(await relayRow(other)).toBeDefined();
    const down = (await db.execute(sql`SELECT event_id FROM relay.tombstones`)) as unknown as Array<{ event_id: string }>;
    expect(down.map((t) => t.event_id)).toEqual([named]);
  });

  it("asks for every open report from before, ahead of what is matched across them", async () => {
    // Two posts of MARCUS's, both reported under SAGE's name before authors were kept.
    const [one, two] = [note("coin one, long ago"), note("coin two, long ago")];
    for (const ev of [one, two]) await insertRelayEvent(ev);
    const first = await misnamed({ targetEventId: one.id });
    const second = await misnamed({ reporterPubkey: REPORTER, targetEventId: two.id });
    await db.update(reports).set({ authorPubkey: null, postCoordinate: null, postCheckedAt: null });

    // Nobody opened the second one. The suspension answers it all the same.
    expect((await resolve(first.id, "suspend_pubkey")).json().data.closedSiblings).toBe(1);
    expect(await suspended()).toEqual([[MARCUS.pubkey, "suspended"]]);
    expect((await db.select().from(reports).where(eq(reports.id, second.id)))[0]).toMatchObject({ status: "actioned", authorPubkey: MARCUS.pubkey });
  });

  it("is not answered in advance by the suspension of the account it only names", async () => {
    const gone = await takenDown();
    await suspendPubkey(SAGE.pubkey, { actor: "cli:test" });
    const r = await misnamed({ targetEventId: gone.id });
    expect(r).toMatchObject({ status: "open", authorPubkey: MARCUS.pubkey });
  });

  it("does not follow its address to somebody else's release once the post it named is gone", async () => {
    const ev = note("spam, with a rival's address beside it");
    await insertRelayEvent(ev);
    const theirs = await rivalRelease();
    const r = await file({
      reporterPubkey: REPORTER,
      targetType: "track",
      targetEventId: ev.id,
      targetCoordinate: rivalAddress,
      targetKind: 31683,
      targetPubkey: LUNA.pubkey,
    });
    await authorDeletes(ev);

    const { report, target } = await shown(r.id);
    expect(target).not.toHaveProperty("event");
    expect(target).toMatchObject({ presence: "deleted", profile: { pubkey: MARCUS.pubkey } });
    expect(report).toMatchObject({ targetPubkey: MARCUS.pubkey, namedPubkey: LUNA.pubkey });
    for (const action of ["remove_music", "remove_event"]) {
      const res = await resolve(r.id, action);
      expect([res.statusCode, res.json().code], action).toEqual([404, "EVENT_NOT_FOUND"]);
    }
    expect(await relayRow(theirs)).toBeDefined();
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[MARCUS.pubkey, "suspended"]]);
  });

  it("dismissing them all closes what is about the author", async () => {
    const ev = note("fine, really");
    await insertRelayEvent(ev);
    const aboutAuthor = await file({ reporterPubkey: REPORTER, targetType: "user", targetKind: null });
    const aboutNamed = await file({ reporterPubkey: REPORTER, targetType: "user", targetKind: null, targetPubkey: SAGE.pubkey });
    const r = await misnamed({ targetEventId: ev.id });

    const res = await server.inject({ method: "POST", url: `/admin/reports/${r.id}/resolve`, headers: asAdmin, payload: { action: "dismiss", all: true } });
    expect(res.json().data.closedSiblings).toBe(1);
    const status = new Map((await db.select().from(reports)).map((row) => [row.id, row.status]));
    expect([status.get(aboutAuthor.id), status.get(aboutNamed.id)]).toEqual(["dismissed", "open"]);
    const [audit] = await db.select().from(moderationAuditLog);
    expect(audit).toMatchObject({ action: "report_dismiss", targetPubkey: MARCUS.pubkey });
  });

  it("goes by the reporter's word for a post that was never here", async () => {
    const r = await misnamed({ targetEventId: "d4".repeat(32) });

    const { report, target } = await shown(r.id);
    expect(target).toMatchObject({ presence: "absent", profile: { pubkey: SAGE.pubkey } });
    expect(target).not.toHaveProperty("event");
    expect(report.targetPubkey).toBe(SAGE.pubkey);
    expect(report).not.toHaveProperty("namedPubkey");
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[SAGE.pubkey, "suspended"]]);
  });

  // Whatever the report calls it: a wrap is stored like any event.
  it.each(["dm", "event"] as const)("never takes a message's sender from the key that signed its wrap (reported as %s)", async (targetType) => {
    // Signed by a key made for this one message.
    const wrap = finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [["p", LUNA.pubkey]], content: "" }, MARCUS.secretKey);
    await insertRelayEvent(wrap);
    const r = await misnamed({ targetType, targetEventId: wrap.id, targetKind: 1059 });

    const { report, target } = await shown(r.id);
    expect(target.profile).toMatchObject({ pubkey: SAGE.pubkey });
    expect(report.targetPubkey).toBe(SAGE.pubkey);
    expect(report).not.toHaveProperty("namedPubkey");
    await resolve(r.id, "suspend_pubkey");
    expect(await suspended()).toEqual([[SAGE.pubkey, "suspended"]]);
  });
});

describe("what is in force and what was done", () => {
  const get = async (url: string, headers: Record<string, string> = asAdmin) => server.inject({ method: "GET", url, headers });
  const data = async (url: string) => {
    const res = await get(url);
    expect(res.statusCode, url).toBe(200);
    return res.json().data;
  };

  it("is for admins only", async () => {
    for (const url of ["/admin/suspensions", "/admin/removals", "/admin/audit-log"]) {
      expect((await get(url, {})).statusCode, url).toBe(401);
      expect((await get(url, { "x-auth-pubkey": LUNA.pubkey })).statusCode, url).toBe(403);
      expect((await get(url)).statusCode, url).toBe(200);
    }
  });

  it("lists who is suspended or shadowed now, by whom and why; a lifted one leaves the list", async () => {
    await db.insert(cachedProfiles).values({ pubkey: MARCUS.pubkey, name: "marcus", displayName: "Marcus W", fetchedAt: Date.now() });
    const r = await file({ targetType: "user", targetKind: null });
    await resolve(r.id, "suspend_pubkey", "scam links");
    await suspendPubkey(SAGE.pubkey, { actor: "cli:ops" }, "shadowed");

    const { suspensions, nextCursor } = await data("/admin/suspensions");
    expect(nextCursor).toBeNull();
    expect(suspensions).toEqual([
      { pubkey: SAGE.pubkey, mode: "shadowed", by: "cli:ops", at: expect.any(String) },
      { pubkey: MARCUS.pubkey, mode: "suspended", reason: "scam links", reportId: r.id, by: DECKARD.pubkey, at: expect.any(String), name: "Marcus W" },
    ]);
    expect((await data("/admin/suspensions?mode=shadowed")).suspensions.map((s: { pubkey: string }) => s.pubkey)).toEqual([SAGE.pubkey]);

    const page1 = await data("/admin/suspensions?limit=1");
    expect(page1.suspensions).toHaveLength(1);
    const page2 = await data(`/admin/suspensions?limit=1&cursor=${page1.nextCursor}`);
    expect(page2.suspensions.map((s: { pubkey: string }) => s.pubkey)).toEqual([MARCUS.pubkey]);
    expect(page2.nextCursor).toBeNull();

    await server.inject({ method: "POST", url: `/admin/suspensions/${MARCUS.pubkey}/lift`, headers: asAdmin });
    expect((await data("/admin/suspensions")).suspensions).toHaveLength(1);
    expect((await get("/admin/suspensions?mode=nope")).statusCode).toBe(400);
  });

  it("lists posts taken down now, with enough of each to recognise it", async () => {
    const long = note("x".repeat(400));
    await insertRelayEvent(long);
    const r = await file({ targetEventId: long.id });
    await resolve(r.id, "remove_event", "gore");
    const { removals } = await data("/admin/removals");
    expect(removals).toEqual([
      {
        eventId: long.id, pubkey: MARCUS.pubkey, kind: 1, excerpt: "x".repeat(280), reason: "gore", reportId: r.id,
        by: DECKARD.pubkey, at: expect.any(String), restorable: true,
      },
    ]);
    await db.execute(sql`UPDATE relay.tombstones SET event = NULL WHERE event_id = ${long.id}`);
    expect((await data("/admin/removals")).removals[0]).toMatchObject({ restorable: false });
    await db.execute(sql`UPDATE relay.tombstones SET restored_at = NOW() WHERE event_id = ${long.id}`);
    expect((await data("/admin/removals")).removals).toEqual([]);
  });

  it("keeps every platform action, filterable and paged, and nothing from a space's own log", async () => {
    const r = await file({ targetType: "user", targetKind: null });
    await resolve(r.id, "suspend_pubkey", "bot");
    await server.inject({ method: "POST", url: `/admin/suspensions/${MARCUS.pubkey}/lift`, headers: asAdmin, payload: { note: "appeal" } });
    const other = await file({ reporterPubkey: LUNA.pubkey, targetType: "user", targetPubkey: SAGE.pubkey, targetKind: null });
    await resolve(other.id, "dismiss");
    await db.insert(spaces).values({ id: "ad-space-log", hostRelay: "wss://relay.thewired.app", name: "s", createdAt: Date.now() });
    await db.insert(moderationAuditLog).values({ id: "in-a-space", spaceId: "ad-space-log", actorPubkey: DECKARD.pubkey, action: "ban", targetPubkey: MARCUS.pubkey });

    const { entries } = await data("/admin/audit-log");
    expect(entries.map((e: { action: string }) => e.action)).toEqual(["report_dismiss", "suspension_lift", "report_suspend_pubkey"]);
    expect(entries[2]).toMatchObject({ actorPubkey: DECKARD.pubkey, targetPubkey: MARCUS.pubkey, details: { reportId: r.id, note: "bot" } });
    expect(Date.parse(entries[0].createdAt)).not.toBeNaN();

    const actions = async (q: string) => (await data(`/admin/audit-log?${q}`)).entries.map((e: { action: string }) => e.action);
    expect(await actions(`target=${SAGE.pubkey}`)).toEqual(["report_dismiss"]);
    expect(await actions("action=report_suspend_pubkey,report_dismiss")).toEqual(["report_dismiss", "report_suspend_pubkey"]);
    expect(await actions(`actor=${LUNA.pubkey}`)).toEqual([]);
    const page1 = await data("/admin/audit-log?limit=2");
    expect(page1.entries).toHaveLength(2);
    const page2 = await data(`/admin/audit-log?limit=2&cursor=${page1.nextCursor}`);
    expect(page2.entries.map((e: { action: string }) => e.action)).toEqual(["report_suspend_pubkey"]);
    expect(page2.nextCursor).toBeNull();
    for (const bad of ["action=DROP%20TABLE", "target=nope", "limit=0"]) {
      expect((await get(`/admin/audit-log?${bad}`)).statusCode, bad).toBe(400);
    }
  });
});

describe("suspension hides the account from API responses, reversibly", () => {
  it("profiles and people search drop a suspended account; lifting restores them", async () => {
    await db.insert(cachedProfiles).values([
      { pubkey: MARCUS.pubkey, name: "marcus", fetchedAt: Date.now() },
      { pubkey: SAGE.pubkey, name: "sage", fetchedAt: Date.now() },
    ]);
    const r = await file({ targetType: "user", targetKind: null });
    expect((await resolve(r.id, "suspend_pubkey")).statusCode).toBe(200);

    expect((await server.inject({ method: "GET", url: `/profiles/${MARCUS.pubkey}` })).statusCode).toBe(404);
    const batch = await server.inject({
      method: "POST",
      url: "/profiles/batch",
      payload: { pubkeys: [MARCUS.pubkey, SAGE.pubkey] },
    });
    expect(batch.json().data.map((p: { pubkey: string }) => p.pubkey)).toEqual([SAGE.pubkey]);

    const search = getMeilisearchClient().index("profiles").search as Mock;
    search.mockResolvedValueOnce({ hits: [{ pubkey: MARCUS.pubkey }, { pubkey: SAGE.pubkey }], estimatedTotalHits: 2 });
    const people = await server.inject({ method: "GET", url: "/search/people?q=a" });
    expect(people.json().data.people.map((p: { pubkey: string }) => p.pubkey)).toEqual([SAGE.pubkey]);
    expect(people.json().data.total).toBe(1);

    // Lift (reversal) — visible again, and the row stays as the record.
    const lift = await server.inject({ method: "POST", url: `/admin/suspensions/${MARCUS.pubkey}/lift`, headers: asAdmin });
    expect(lift.statusCode).toBe(200);
    expect((await server.inject({ method: "GET", url: `/profiles/${MARCUS.pubkey}` })).statusCode).toBe(200);
    const [row] = (await db.execute(
      sql`SELECT lifted_by FROM relay.suspended_pubkeys WHERE pubkey = ${MARCUS.pubkey}`,
    )) as unknown as Array<{ lifted_by: string }>;
    expect(row.lifted_by).toBe(DECKARD.pubkey);
    const again = await server.inject({ method: "POST", url: `/admin/suspensions/${MARCUS.pubkey}/lift`, headers: asAdmin });
    expect(again.statusCode).toBe(404);
  });

  it("lifting holds when the search engine does not take the account back", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await insertRelayEvent(note("here again"));
    await suspendPubkey(MARCUS.pubkey, { actor: DECKARD.pubkey });
    (getMeilisearchClient().index("events").addDocuments as Mock).mockRejectedValueOnce(new Error("away"));
    const lift = await server.inject({ method: "POST", url: `/admin/suspensions/${MARCUS.pubkey}/lift`, headers: asAdmin });
    expect(lift.statusCode).toBe(200);
    expect(await suspensionService.isSuspended(MARCUS.pubkey)).toBe(false);
    expect(error.mock.calls).toEqual([["[suspensions] reindex failed:", "away"]]);
    expect((await db.select().from(moderationAuditLog)).map((a) => a.action)).toContain("suspension_lift");
  });
});

describe("restoring a removed event", () => {
  async function restoredBy(id: string) {
    const [tomb] = (await db.execute(
      sql`SELECT restored_by FROM relay.tombstones WHERE event_id = ${id}`,
    )) as unknown as Array<{ restored_by: string | null }>;
    return tomb.restored_by;
  }

  it("keeps the removal in force when the relay does not take the event", async () => {
    const ev = note("relay is down");
    await insertRelayEvent(ev);
    const r = await file({ targetEventId: ev.id });
    await resolve(r.id, "remove_event");
    // config.relayUrl points at a closed port in this file.
    const res = await server.inject({ method: "POST", url: `/admin/tombstones/${ev.id}/restore`, headers: asAdmin });
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("RELAY_REFUSED");
    expect(await restoredBy(ev.id)).toBeNull();
  });

  it("clears the tombstone once the relay accepts the kept copy", async () => {
    const ev = note("wrongly removed");
    await insertRelayEvent(ev);
    const r = await file({ targetEventId: ev.id });
    await resolve(r.id, "remove_event");

    // A stub relay that accepts whatever it is sent.
    const { WebSocketServer } = await import("ws");
    const relay = new WebSocketServer({ port: 0 });
    const received: unknown[] = [];
    relay.on("connection", (socket) =>
      socket.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        received.push(msg[1]);
        socket.send(JSON.stringify(["OK", msg[1].id, true, ""]));
      }),
    );
    await new Promise((r) => relay.once("listening", r));
    mutable.relayUrl = `ws://127.0.0.1:${(relay.address() as { port: number }).port}`;
    try {
      const res = await server.inject({ method: "POST", url: `/admin/tombstones/${ev.id}/restore`, headers: asAdmin });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toEqual({ restored: true });
      expect(received).toEqual([expect.objectContaining({ id: ev.id, content: "wrongly removed" })]);
      expect(await restoredBy(ev.id)).toBe(DECKARD.pubkey);
      const [entry] = (await db.execute(
        sql`SELECT target_pubkey, details::jsonb AS details FROM app.moderation_audit_log WHERE action = 'event_restore'`,
      )) as unknown as Array<{ target_pubkey: string; details: Record<string, unknown> }>;
      expect(entry).toMatchObject({ target_pubkey: ev.pubkey, details: { eventId: ev.id, kind: ev.kind } });
      const twice = await server.inject({ method: "POST", url: `/admin/tombstones/${ev.id}/restore`, headers: asAdmin });
      expect(twice.statusCode).toBe(404);
    } finally {
      await new Promise((r) => relay.close(r));
    }
  });
});

describe("shadow_pubkey (relay migration 008)", () => {
  it("writes mode = shadowed, hides the account like a suspension, reports the tier, and lift reverses it", async () => {
    const r = await file({ targetType: "user", targetKind: null });
    const res = await resolve(r.id, "shadow_pubkey", "hourly bot");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.report).toMatchObject({ status: "actioned", resolution: "shadow_pubkey" });

    const [row] = (await db.execute(
      sql`SELECT mode, lifted_at FROM relay.suspended_pubkeys WHERE pubkey = ${MARCUS.pubkey}`,
    )) as unknown as Array<{ mode: string; lifted_at: Date | null }>;
    expect(row).toEqual({ mode: "shadowed", lifted_at: null });

    suspensionService.invalidate();
    expect(await suspensionService.isSuspended(MARCUS.pubkey)).toBe(true);
    expect(await suspensionService.modeOf(MARCUS.pubkey)).toBe("shadowed");

    const detail = await server.inject({ method: "GET", url: `/admin/reports/${r.id}`, headers: asAdmin });
    expect(detail.json().data.target).toMatchObject({ suspended: true, suspensionMode: "shadowed" });

    const [audit] = await db.select().from(moderationAuditLog);
    expect(audit.action).toBe("report_shadow_pubkey");

    // Shadowed, not suspended: a plain suspend upgrades the row in place.
    await suspendPubkey(MARCUS.pubkey, { actor: DECKARD.pubkey });
    suspensionService.invalidate();
    expect(await suspensionService.modeOf(MARCUS.pubkey)).toBe("suspended");

    const lift = await server.inject({ method: "POST", url: `/admin/suspensions/${MARCUS.pubkey}/lift`, headers: asAdmin });
    expect(lift.statusCode).toBe(200);
    suspensionService.invalidate();
    expect(await suspensionService.modeOf(MARCUS.pubkey)).toBeNull();
    expect(await suspensionService.isSuspended(MARCUS.pubkey)).toBe(false);
  });
});
