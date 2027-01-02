/**
 * Reports about a child (category child_safety): first in the queue, a push and
 * a webhook of their own, never held back by the reporter's other reports, and
 * the files of what is taken down are kept as evidence. And taking down a
 * reported post that only another relay has.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, DECKARD, SAGE } from "../helpers/testUsers.js";
import { png, sha256Hex, upload } from "../helpers/media.js";
import { deleteRelayEventsByPubkey, insertRelayEvent, resetRelayModeration } from "../helpers/relayEvents.js";
import { db } from "../../src/db/connection.js";
import { config } from "../../src/config.js";
import { getRedis } from "../../src/lib/redis.js";
import { reports, type ReportCategory } from "../../src/db/schema/reports.js";
import { notificationQueue, pushDevices } from "../../src/db/schema/notifications.js";
import { reportService } from "../../src/services/reportService.js";
import { webhookMessage } from "../../src/services/reportNotifier.js";
import { dropHeld, listHeld } from "../../src/services/heldFiles.js";
import { removeUnclaimed } from "../../src/services/blobStore.js";
import type { ReportInput } from "../../src/lib/reports/reportInput.js";

let server: FastifyInstance;
const BLOB_DIR = resolve(process.cwd(), config.blobDir);
const mutable = config as unknown as { adminPubkeys: string[]; reportsMaxOpenPerReporter: number };
const saved = { admins: [...config.adminPubkeys], cap: config.reportsMaxOpenPerReporter };
const written = new Set<string>();

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await deleteRelayEventsByPubkey([MARCUS.pubkey, SAGE.pubkey]);
  await resetRelayModeration();
  for (const sha of written) {
    await rm(join(BLOB_DIR, sha), { force: true });
    await rm(join(BLOB_DIR, "held", sha), { force: true });
  }
  await closeTestServer();
});
beforeEach(async () => {
  mutable.adminPubkeys = [DECKARD.pubkey];
  await getRedis().flushall();
  await resetRelayModeration();
  await deleteRelayEventsByPubkey([MARCUS.pubkey, SAGE.pubkey]);
});
afterEach(() => {
  mutable.adminPubkeys = saved.admins;
  mutable.reportsMaxOpenPerReporter = saved.cap;
  vi.restoreAllMocks();
});

const asAdmin = { "x-auth-pubkey": DECKARD.pubkey };
const exists = (path: string) => stat(path).then(() => true, () => false);

async function file(over: Partial<ReportInput> & { category: ReportCategory }) {
  const result = await reportService.file({
    source: "nostr",
    reporterPubkey: LUNA.pubkey,
    reporterIpHash: null,
    targetType: "user",
    targetEventId: null,
    targetCoordinate: null,
    targetPubkey: MARCUS.pubkey,
    targetKind: null,
    targetContext: null,
    note: null,
    reportEventId: null,
    ...over,
  });
  await result.notified;
  return result;
}
const list = async (query: string) =>
  (await server.inject({ method: "GET", url: `/admin/reports?${query}`, headers: asAdmin })).json().data as {
    reports: Array<{ id: string; category: string }>;
    nextCursor: string | null;
  };
const resolveReport = (id: string, payload: Record<string, unknown>) =>
  server.inject({ method: "POST", url: `/admin/reports/${id}/resolve`, headers: asAdmin, payload });

describe("the queue", () => {
  it("has what is about a child first, across pages, and the newest first within each", async () => {
    const who = (i: number) => String(i).repeat(64);
    const ids: string[] = [];
    for (const [i, category] of (["child_safety", "spam", "child_safety", "spam", "other"] as const).entries()) {
      ids.push((await file({ category, targetPubkey: who(i + 1) })).report!.id);
    }
    const order = [ids[2], ids[0], ids[4], ids[3], ids[1]];
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof list>> = await list(`limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.reports.map((r) => r.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(order);

    // What is closed is a record, by date alone.
    for (const id of ids) await resolveReport(id, { action: "dismiss" });
    const closed = await list("status=dismissed");
    expect(closed.reports.map((r) => r.id)).toEqual([...ids].reverse());
  });

  it("a second report of the same thing that says it is about a child raises the first", async () => {
    const first = await file({ category: "spam", note: "ads" });
    await file({ category: "spam", targetPubkey: SAGE.pubkey });
    const again = await file({ category: "child_safety", note: "look at the pictures" });
    expect(again.created).toBe(false);
    expect(again.report).toMatchObject({ id: first.report!.id, category: "child_safety", note: "look at the pictures" });
    expect((await list("status=open")).reports[0].id).toBe(first.report!.id);
    // And nothing takes it back down.
    await file({ category: "other" });
    expect((await reportService.get(first.report!.id))!.category).toBe("child_safety");
  });

  it("gets through when the reporter has as many open reports as they may", async () => {
    mutable.reportsMaxOpenPerReporter = 1;
    await file({ category: "spam" });
    expect((await file({ category: "spam", targetPubkey: SAGE.pubkey })).limited).toBe(true);
    const urgent = await file({ category: "child_safety", targetPubkey: "7".repeat(64) });
    expect(urgent).toMatchObject({ limited: false, report: { status: "open" } });
    expect((await file({ category: "child_safety", targetPubkey: "8".repeat(64) })).limited).toBe(true);
  });
});

describe("telling the admins", () => {
  it("is a push that says it is urgent, and that the next ordinary one doesn't replace", async () => {
    await db.insert(pushDevices).values({ id: "d1", pubkey: DECKARD.pubkey, provider: "expo", platform: "ios", token: "ExponentPushToken[a]" });
    await file({ category: "child_safety" });
    await file({ category: "spam", targetPubkey: SAGE.pubkey });
    const rows = await db.select().from(notificationQueue).where(eq(notificationQueue.pubkey, DECKARD.pubkey));
    const urgent = rows.find((r) => r.title === "urgent report")!;
    expect(urgent.body).toBe("a child's safety · an account");
    const other = rows.find((r) => r.title === "new report")!;
    expect(other.collapseKey).not.toBe(urgent.collapseKey);
  });

  it("is marked in the webhook", async () => {
    const { report } = await file({ category: "child_safety" });
    expect(await webhookMessage(report!)).toMatch(/^\*\*URGENT report\*\*/);
  });
});

describe("files of a post that is taken down", () => {
  async function postWithImage(color: string) {
    const data = await png(color, 16);
    const sha = sha256Hex(data);
    written.add(sha);
    const { url } = (await upload(server, MARCUS, data, { mime: "image/png" })).json() as { url: string };
    const note = finalizeEvent(
      { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [["imeta", `url ${url}`, `x ${sha}`]], content: url },
      MARCUS.secretKey,
    );
    await insertRelayEvent(note);
    return { note, sha, data };
  }
  const about = (note: { id: string }, category: ReportCategory, reporterPubkey = LUNA.pubkey) =>
    file({ category, reporterPubkey, targetType: "event", targetEventId: note.id, targetKind: 1 });

  it("are kept where nobody can open them when it is about a child", async () => {
    const { note, sha, data } = await postWithImage("#c50001");
    const { report } = await about(note, "child_safety");
    const res = await resolveReport(report!.id, { action: "remove_event" });
    expect(res.json().data.filesKept).toBe(true);

    expect(await exists(join(BLOB_DIR, sha))).toBe(false);
    expect(await exists(join(BLOB_DIR, "held", sha))).toBe(true);
    for (const url of [`/${sha}`, `/held/${sha}`, `/held%2F${sha}`]) {
      for (const headers of [{}, asAdmin]) {
        expect((await server.inject({ method: "GET", url, headers })).statusCode).toBe(404);
      }
    }
    expect((await upload(server, SAGE, data, { mime: "image/png" })).statusCode).toBe(451);
    expect(await listHeld()).toMatchObject([
      { sha256: sha, eventId: note.id, pubkey: MARCUS.pubkey, reportId: report!.id, type: "image/png", size: data.length, heldBy: DECKARD.pubkey, path: join(BLOB_DIR, "held", sha) },
    ]);

    // Any later clean-up of the same file leaves it there.
    await removeUnclaimed(sha);
    expect(await exists(join(BLOB_DIR, "held", sha))).toBe(true);
    expect(await dropHeld(sha)).toBe(true);
    expect(await exists(join(BLOB_DIR, "held", sha))).toBe(false);
    expect(await dropHeld(sha)).toBe(false);
  });

  it("are kept when somebody else reported it over a child", async () => {
    const { note, sha } = await postWithImage("#c50002");
    const { report } = await about(note, "nudity");
    await about(note, "child_safety", SAGE.pubkey);
    await resolveReport(report!.id, { action: "remove_event" });
    expect(await exists(join(BLOB_DIR, "held", sha))).toBe(true);
  });

  it("are deleted for any other reason, unless the admin says to keep them", async () => {
    const gone = await postWithImage("#c50003");
    const first = await resolveReport((await about(gone.note, "spam")).report!.id, { action: "remove_event" });
    expect(first.json().data.filesKept).toBeUndefined();
    expect(await exists(join(BLOB_DIR, gone.sha))).toBe(false);
    expect(await exists(join(BLOB_DIR, "held", gone.sha))).toBe(false);

    const kept = await postWithImage("#c50004");
    await resolveReport((await about(kept.note, "nudity")).report!.id, { action: "remove_event", keepFiles: true });
    expect(await exists(join(BLOB_DIR, "held", kept.sha))).toBe(true);
  });

  it("of a release are kept too, and can't be uploaded again", async () => {
    const data = await png("#c50005", 16);
    const sha = sha256Hex(data);
    written.add(sha);
    const { url } = (await upload(server, MARCUS, data, { mime: "image/png" })).json() as { url: string };
    const track = finalizeEvent(
      { kind: 31683, created_at: Math.floor(Date.now() / 1000), tags: [["d", "cs-track"], ["title", "t"], ["image", url]], content: "" },
      MARCUS.secretKey,
    );
    await insertRelayEvent(track);
    const { report } = await file({ category: "child_safety", targetType: "track", targetEventId: track.id, targetKind: 31683 });
    expect((await resolveReport(report!.id, { action: "remove_music" })).statusCode).toBe(200);
    expect(await exists(join(BLOB_DIR, "held", sha))).toBe(true);
    expect((await upload(server, MARCUS, data, { mime: "image/png" })).statusCode).toBe(451);
  });
});

describe("taking down a post that only another relay has", () => {
  const elsewhere = (content: string, secretKey = MARCUS.secretKey) =>
    finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content }, secretKey);
  const reportOf = (id: string, over: Partial<ReportInput> = {}) =>
    file({ category: "harassment", targetType: "event", targetEventId: id, targetKind: 1, targetPubkey: SAGE.pubkey, ...over });
  const tombstones = async () =>
    (await db.execute(sql`SELECT event_id, pubkey FROM relay.tombstones WHERE restored_at IS NULL`)) as unknown as Array<{
      event_id: string;
      pubkey: string;
    }>;

  it("needs the event, and files the reports of it under its real author", async () => {
    const note = elsewhere("only out there");
    const { report } = await reportOf(note.id); // names SAGE, wrongly
    const other = await reportOf(note.id, { reporterPubkey: DECKARD.pubkey });
    expect((await resolveReport(report!.id, { action: "remove_event" })).json().code).toBe("EVENT_NOT_FOUND");

    const res = await resolveReport(report!.id, { action: "remove_event", event: note });
    expect(res.json().data).toMatchObject({ report: { status: "actioned", resolution: "remove_event" }, closedSiblings: 1 });
    expect(await tombstones()).toEqual([{ event_id: note.id, pubkey: MARCUS.pubkey }]);
    const [row] = await db.select().from(reports).where(eq(reports.id, other.report!.id));
    expect(row).toMatchObject({ authorPubkey: MARCUS.pubkey, status: "actioned" });
    const detail = await server.inject({ method: "GET", url: `/admin/reports/${report!.id}`, headers: asAdmin });
    expect(detail.json().data.target).toMatchObject({ presence: "removed", event: { id: note.id } });
  });

  it("refuses another event, a forged one, and one that isn't by the author on record", async () => {
    const note = elsewhere("the one");
    const { report } = await reportOf(note.id);
    const forged = { ...note, pubkey: SAGE.pubkey };
    for (const event of [elsewhere("another one"), forged, { ...note, sig: "0".repeat(128) }]) {
      const res = await resolveReport(report!.id, { action: "remove_event", event });
      expect([res.statusCode, res.json().code]).toEqual([400, "EVENT_MISMATCH"]);
    }
    expect(await tombstones()).toEqual([]);
    expect((await reportService.get(report!.id))!.status).toBe("open");
  });

  it("goes by this server's own copy when there is one", async () => {
    const note = elsewhere("here as well");
    await insertRelayEvent(note);
    const { report } = await reportOf(note.id);
    const res = await resolveReport(report!.id, { action: "remove_event", event: elsewhere("a decoy") });
    expect(res.statusCode).toBe(200);
    expect(await tombstones()).toEqual([{ event_id: note.id, pubkey: MARCUS.pubkey }]);
  });
});
