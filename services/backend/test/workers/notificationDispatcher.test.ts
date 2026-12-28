/**
 * One dispatcher pass with a fake Expo sender: grouping by collapse key,
 * TTL expiry, dead-token pruning, badge counts, attempt accounting on
 * transient failures, the per-recipient dm send gate (defer + fold, never
 * drop), the wrap ids a dm push names, receipt-stage errors — and the
 * running dispatcher's dm kick and in-process exclusivity.
 *
 * Harness TRUNCATEs app.* between tests. Needs Postgres `thewired_test`.
 * Redis is ioredis-mock; web-push is mocked in setup.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { randomUUID } from "crypto";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { notificationQueue, pushDevices, pushSubscriptions } from "../../src/db/schema/notifications.js";
import { config } from "../../src/config.js";
import * as webPush from "web-push";
import { pushService } from "../../src/services/pushService.js";
import { getRedis } from "../../src/lib/redis.js";
import {
  BATCH_LIMIT,
  CAP_DM_HEADLESS,
  collapseGroup,
  DISPATCH_KICK_MS,
  dispatchOnce,
  DM_BURST_PUSHES,
  DM_DISPATCH_KICK_MS,
  DM_SEND_GATE_BUSY_SEC,
  GROUP_SEND_GATE_SEC,
  DM_DELIVERY_MARGIN_SEC,
  DM_PUSH_MAX_EVENT_IDS,
  PUSH_MAX_EVENT_IDS,
  DM_SEND_GATE_SEC,
  housekeeping,
  HOUSEKEEPING_KEY,
  MAX_ATTEMPTS,
  pollReceiptsOnce,
  QUEUE_TTL_MS,
  RECEIPT_DELAY_MS,
  requestDispatchSoon,
  RETRY_BASE_MS,
  retryDelayMs,
  startNotificationDispatcher,
  TICKETS_KEY,
} from "../../src/workers/notificationDispatcher.js";
import { enqueueNotification } from "../../src/services/notificationEnqueue.js";
import type { ExpoPushMessage, ExpoReceipt, ExpoSender, ExpoTicket } from "../../src/services/expoPushSender.js";

let server: FastifyInstance;
beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});
beforeEach(async () => {
  // Tickets, dm send gates, wrap markers, remembered errors: the redis mock
  // is shared across tests in this file.
  const keys = await getRedis().keys("notif:*");
  if (keys.length > 0) await getRedis().del(...keys);
});
void server;

/** A running dispatcher a test started; always stopped so its timers
 *  never leak into the next test. */
let running: { stop: () => void } | null = null;
afterEach(() => {
  running?.stop();
  running = null;
});

/** Poll `cond` until true or throw after `timeoutMs` (real time). */
async function until(cond: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 25));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The clock `ms` from now: past a retry's wait, or a lapsed send window. */
const later = (ms: number) => () => Date.now() + ms;

/** A queued dm row as the planner writes it, `ageMs` old. */
function dmRow(wrapId: string, ageMs = 0, pubkey = LUNA.pubkey) {
  return {
    pubkey,
    type: "dm",
    title: "soot",
    body: "new message",
    url: "soot://dm?segment=messages",
    collapseKey: `dm:${pubkey}`,
    data: JSON.stringify({ type: "dm", eventId: wrapId, relay: "wss://relay.test" }),
    createdAt: new Date(Date.now() - ageMs),
  };
}
const wrap = (n: number) => n.toString(16).padStart(64, "0");

const TOKEN = "ExponentPushToken[luna]";

function fakeSender(
  ticketFor: (m: ExpoPushMessage) => ExpoTicket = () => ({ status: "ok", id: randomUUID() }),
) {
  const sent: ExpoPushMessage[][] = [];
  const sender: ExpoSender = {
    send: vi.fn(async (messages) => {
      sent.push(messages);
      return messages.map(ticketFor);
    }),
    receipts: vi.fn(async () => ({})),
  };
  return { sender, sent };
}

async function seed(over: Partial<typeof notificationQueue.$inferInsert> & { pubkey?: string } = {}) {
  const id = randomUUID();
  await db.insert(notificationQueue).values({
    id,
    pubkey: LUNA.pubkey,
    type: "reply",
    title: "reply from alice",
    body: "nice",
    url: "soot://note/x",
    collapseKey: `activity:${LUNA.pubkey}`,
    data: null,
    createdAt: new Date(),
    ...over,
  });
  return id;
}

const rowsFor = (pubkey: string) =>
  db.select().from(notificationQueue).where(eq(notificationQueue.pubkey, pubkey));

async function device(pubkey = LUNA.pubkey, token = TOKEN, lastSeenAt?: Date) {
  await pushService.registerDevice({ pubkey, provider: "expo", token, platform: "ios" });
  if (lastSeenAt) await db.update(pushDevices).set({ lastSeenAt }).where(eq(pushDevices.token, token));
}

describe("collapseGroup (pure)", () => {
  const row = (type: string, title: string) =>
    ({ type, title, body: "b", url: "u" }) as unknown as typeof notificationQueue.$inferSelect;
  it("single rows pass through; a fold shows the newest row whole and counts the rest; dms never grow a count", () => {
    expect(collapseGroup([row("reply", "a")])).toMatchObject({ title: "a", body: "b" });
    // Was "2 new replies" / "2 new notifications" under the newest row's
    // title: a name, then a number about nothing.
    expect(collapseGroup([row("reply", "a"), row("reply", "b")])).toMatchObject({ title: "b", body: "b\n+1 more" });
    expect(collapseGroup([row("reply", "a"), row("zap", "b"), row("reaction", "c")])).toMatchObject({
      title: "c",
      body: "b\n+2 more",
    });
    // A newest row with no body of its own (a like on a photo) is just the count line.
    const bare = { type: "reaction", title: "c liked your photo", body: "", url: "u" } as unknown as typeof notificationQueue.$inferSelect;
    expect(collapseGroup([row("reply", "a"), bare])).toMatchObject({ title: "c liked your photo", body: "+1 more" });
    for (const folded of [collapseGroup([row("reply", "a"), row("zap", "b")]), collapseGroup([row("reply", "a"), bare])]) {
      expect(folded.body).not.toMatch(/new (notifications|replies|reactions|mentions)/);
    }
    expect(collapseGroup([row("dm", "soot"), row("dm", "soot")]).body).toBe("b");
  });
});

describe("dispatchOnce", () => {
  it("sends one push per collapse group with a badge, then marks the rows sent", async () => {
    await device(LUNA.pubkey, TOKEN, new Date(Date.now() - 60_000));
    await seed({ title: "reply from alice" });
    await seed({ type: "zap", title: "21 sats from bob" });
    await seed({ pubkey: MARCUS.pubkey, collapseKey: `activity:${MARCUS.pubkey}` }); // no device → marked sent silently
    const { sender, sent } = fakeSender();

    const stats = await dispatchOnce({ sender });
    expect(stats.sent).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(1);
    expect(sent[0][0]).toMatchObject({
      to: TOKEN,
      title: "21 sats from bob",
      body: "nice\n+1 more",
      badge: 2,
      channelId: "activity",
      priority: "high",
      data: { type: "zap", url: "soot://note/x" },
    });
    expect((await rowsFor(LUNA.pubkey)).every((r) => r.sent)).toBe(true);
    expect((await rowsFor(MARCUS.pubkey)).every((r) => r.sent)).toBe(true);
    expect(await getRedis().llen(TICKETS_KEY)).toBe(1);
  });

  it("expires stale rows unsent and gives up after MAX_ATTEMPTS", async () => {
    await device();
    await seed({ createdAt: new Date(Date.now() - QUEUE_TTL_MS - 1000) });
    await seed({ attempts: MAX_ATTEMPTS });
    const { sender, sent } = fakeSender();
    const stats = await dispatchOnce({ sender });
    expect(stats.expired).toBe(2);
    expect(sent).toHaveLength(0);
    // Retired but never delivered: sent = true (never retry), sent_at NULL
    // (never counted by the badge).
    expect((await rowsFor(LUNA.pubkey)).every((r) => r.sent && r.sentAt === null)).toBe(true);
  });

  it("the badge counts pending and delivered rows, never retired-undelivered ones", async () => {
    await device(LUNA.pubkey, TOKEN, new Date(Date.now() - 3600_000));
    // A row retired without delivery (sent = true, sent_at NULL — e.g. expired
    // before dispatch) plus a real reply.
    await seed({
      type: "dm",
      title: "soot",
      body: "new message",
      collapseKey: `dm:${LUNA.pubkey}`,
      data: JSON.stringify({ type: "dm", eventId: "d".repeat(64), relay: "wss://r" }),
      createdAt: new Date(Date.now() - 5000),
      sent: true,
      sentAt: null,
    });
    await seed({ type: "reply" });

    const { sender, sent } = fakeSender();
    const stats = await dispatchOnce({ sender });
    expect(stats.sent).toBe(1);
    expect(sent).toHaveLength(1);
    // Without the sent_at gate this would be 2: the dm row is newer than the
    // device's last_seen_at but was never delivered.
    expect(sent[0][0].badge).toBe(1);
  });

  it("runs housekeeping at most once per hour", async () => {
    await getRedis().del(HOUSEKEEPING_KEY);
    await device();
    const old = await seed({ createdAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) });
    await db.update(pushDevices).set({ lastSeenAt: new Date(Date.now() - 100 * 24 * 3600 * 1000) }).where(eq(pushDevices.token, TOKEN));

    await housekeeping();
    expect((await rowsFor(LUNA.pubkey)).map((r) => r.id)).not.toContain(old);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(0);

    // Second call inside the window is throttled: nothing is pruned.
    const old2 = await seed({ createdAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) });
    await housekeeping();
    expect((await rowsFor(LUNA.pubkey)).map((r) => r.id)).toContain(old2);
    await getRedis().del(HOUSEKEEPING_KEY);
  });

  it("a dm push wakes the iOS extension: mutableContent + category + DMPushData, body still content-free", async () => {
    await device();
    const wrapId = "e".repeat(64);
    await seed({
      type: "dm",
      title: "soot",
      body: "new message",
      url: "soot://dm?segment=messages",
      collapseKey: `dm:${LUNA.pubkey}`,
      data: JSON.stringify({ type: "dm", eventId: wrapId, relay: "wss://relay.test" }),
    });
    const { sender, sent } = fakeSender();
    const stats = await dispatchOnce({ sender });
    expect(stats.sent).toBe(1);
    expect(sent[0][0]).toMatchObject({
      title: "soot",
      body: "new message",
      channelId: "dms",
      mutableContent: true,
      categoryId: "dm",
      data: { type: "dm", url: "soot://dm?segment=messages", eventId: wrapId, relay: "wss://relay.test" },
    });
    expect(sent[0][0].data!.eventIds).toEqual([wrapId]);
    // Any other push to an iPhone wakes the extension too (it owns the
    // badge) but is not a dm: no category, nothing to fetch.
    await seed({ type: "reply" });
    const second = fakeSender();
    await dispatchOnce({ sender: second.sender });
    expect(second.sent[0][0].mutableContent).toBe(true);
    expect(second.sent[0][0].categoryId).toBeUndefined();
    expect(second.sent[0][0].data!.eventIds).toBeUndefined();
  });

  it("the badge starts from what the app reported (POST /push/seen), plus rows queued since", async () => {
    await device(LUNA.pubkey, TOKEN, new Date(Date.now() - 6 * 3600_000));
    // Read in the app before it reported in: must not count again.
    await seed({ type: "reply", createdAt: new Date(Date.now() - 3600_000), sent: true, sentAt: new Date(Date.now() - 3600_000) });
    // The app left the foreground showing 3 unread.
    expect(await pushService.markSeen(LUNA.pubkey, TOKEN, 3)).toBe(true);
    await db.update(pushDevices).set({ badgeAt: new Date(Date.now() - 60_000) }).where(eq(pushDevices.token, TOKEN));
    // Since then: a delivered dm row (a message or a receipt — the server
    // cannot tell) and a new reply.
    await seed({ ...dmRow(wrap(40), 30_000), sent: true, sentAt: new Date(Date.now() - 30_000) });
    await seed({ type: "reply" });

    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    // Fallback badge: baseline 3 + the reply + the dm row.
    expect(sent[0][0].badge).toBe(5);
    // What only the server knows, for the extension: the non-dm rows.
    expect(sent[0][0].data!.badgeRows).toBe(1);
  });

  it("likes that trickle in fold into one push per window instead of one push each", async () => {
    await device();
    const gate = `notif:groupsent:${LUNA.pubkey}:activity:${LUNA.pubkey}`;
    await seed({ type: "reaction", title: "ana liked your note" });
    const first = fakeSender();
    await dispatchOnce({ sender: first.sender });
    expect(first.sent).toHaveLength(1);
    const ttl = await getRedis().ttl(gate);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(GROUP_SEND_GATE_SEC);

    // Two more land seconds later. Each asks for a pass (the per-row kick);
    // without the window that would be a push per like, where the 30-s tick
    // used to send one for all of them.
    await seed({ type: "reaction", title: "ben liked your note" });
    await seed({ type: "reaction", title: "cy liked your note" });
    const second = fakeSender();
    const held = await dispatchOnce({ sender: second.sender });
    expect(second.sent).toHaveLength(0);
    expect(held.deferred).toBe(2);
    // Held, never dropped.
    expect((await rowsFor(LUNA.pubkey)).filter((r) => !r.sent)).toHaveLength(2);

    // A different group is not held by it: a space mention goes out now.
    await seed({ type: "chat", title: "ana in the cellar", body: "mentioned you", collapseKey: `space:cellar:${LUNA.pubkey}` });
    const other = fakeSender();
    await dispatchOnce({ sender: other.sender });
    expect(other.sent).toHaveLength(1);
    expect(other.sent[0][0].title).toBe("ana in the cellar");

    // The window lapses: the two that waited go out as one.
    await getRedis().del(gate);
    const third = fakeSender();
    await dispatchOnce({ sender: third.sender, now: later(GROUP_SEND_GATE_SEC * 1000) });
    expect(third.sent).toHaveLength(1);
    expect(third.sent[0][0].body).toBe("nice\n+1 more");
    expect((await rowsFor(LUNA.pubkey)).every((r) => r.sent)).toBe(true);
  });

  it("the window never holds a retry, and only starts when a push went out", async () => {
    await device();
    const gate = `notif:groupsent:${LUNA.pubkey}:activity:${LUNA.pubkey}`;
    // The whole Expo request fails: nothing went out, so no window.
    await seed({ type: "reply", title: "reply from ana" });
    const failing: ExpoSender = { send: vi.fn(async () => { throw new Error("expo down"); }), receipts: vi.fn(async () => ({})) };
    await dispatchOnce({ sender: failing });
    expect(await getRedis().exists(gate)).toBe(0);
    expect((await rowsFor(LUNA.pubkey))[0]).toMatchObject({ sent: false, attempts: 1 });
    // The retry goes out even with a window open from some other push.
    await getRedis().set(gate, "1", "EX", GROUP_SEND_GATE_SEC);
    const ok = fakeSender();
    await dispatchOnce({ sender: ok.sender, now: later(RETRY_BASE_MS) });
    expect(ok.sent).toHaveLength(1);
  });

  it("a recipient who is being sprayed with dm pushes gets the wider gate back", async () => {
    await device();
    const gate = `notif:dmsent:${LUNA.pubkey}`;
    // A sender that still stamps room-key wraps past the signal line fans one
    // out on every join and leave of a call. The first few go at the short
    // gate; after that the recipient is back on the pre-1.6 spacing.
    for (let i = 0; i < DM_BURST_PUSHES; i++) {
      await seed({ ...dmRow(wrap(100 + i)) });
      const { sender, sent } = fakeSender();
      await dispatchOnce({ sender });
      expect(sent).toHaveLength(1);
      expect(await getRedis().ttl(gate)).toBeLessThanOrEqual(DM_SEND_GATE_SEC);
      await getRedis().del(gate); // the short gate lapsed
    }
    await seed({ ...dmRow(wrap(200)) });
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    expect(sent).toHaveLength(1);
    const busy = await getRedis().ttl(gate);
    expect(busy).toBeGreaterThan(DM_SEND_GATE_SEC);
    expect(busy).toBeLessThanOrEqual(DM_SEND_GATE_BUSY_SEC);
    // Quiet for the window: the short gate is back.
    await getRedis().del(gate, `notif:dmburst:${LUNA.pubkey}`);
    await seed({ ...dmRow(wrap(201)) });
    await dispatchOnce({ sender: fakeSender().sender });
    expect(await getRedis().ttl(gate)).toBeLessThanOrEqual(DM_SEND_GATE_SEC);
  });

  it("a device that never reported in counts from its last heartbeat, baseline zero", async () => {
    await device(LUNA.pubkey, TOKEN, new Date(Date.now() - 60_000));
    await seed({ type: "reply", createdAt: new Date(Date.now() - 3600_000), sent: true, sentAt: new Date(Date.now() - 3600_000) });
    await seed({ type: "reply" });
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    expect(sent[0][0].badge).toBe(1);
  });

  it("an Android build with the background dm task gets its dm data-only; everything else stays visible", async () => {
    const ANDROID = "ExponentPushToken[lunadroid]";
    const OLD_ANDROID = "ExponentPushToken[lunaolddroid]";
    await pushService.registerDevice({ pubkey: LUNA.pubkey, provider: "expo", token: ANDROID, platform: "android", caps: [CAP_DM_HEADLESS] });
    await pushService.registerDevice({ pubkey: LUNA.pubkey, provider: "expo", token: OLD_ANDROID, platform: "android" });
    await seed({ ...dmRow(wrap(50)) });
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    const byToken = new Map(sent[0].map((m) => [m.to, m]));

    // Data-only: no title, body, sound, badge or channel — FCM hands it to
    // the app, which decrypts and posts the notification itself.
    const headless = byToken.get(ANDROID)!;
    expect(Object.keys(headless).sort()).toEqual(["data", "priority", "to", "ttl"]);
    expect(headless.priority).toBe("high");
    expect(headless.data).toMatchObject({ type: "dm", eventId: wrap(50), eventIds: [wrap(50)], relay: "wss://relay.test" });

    // A build without the task keeps the visible generic push.
    expect(byToken.get(OLD_ANDROID)).toMatchObject({ title: "soot", body: "new message", channelId: "dms", sound: "default" });

    // A reply to the same headless device is an ordinary visible push.
    await seed({ type: "reply", title: "reply from alice" });
    const second = fakeSender();
    await dispatchOnce({ sender: second.sender });
    const reply = second.sent[0].find((m) => m.to === ANDROID)!;
    expect(reply).toMatchObject({ title: "reply from alice", channelId: "activity", sound: "default" });
    expect(reply.mutableContent).toBeUndefined();
    expect(reply.data!.badgeRows).toBeUndefined();
  });

  it("a report push carries { type: report, reportId } for the admin inbox and nothing else", async () => {
    await device();
    await seed({
      type: "report",
      title: "new report",
      body: "spam · a post",
      url: "soot://admin/reports/rep123",
      collapseKey: "report",
      data: JSON.stringify({ reportId: "rep123" }),
    });
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    expect(sent[0][0].data).toEqual({
      reportId: "rep123",
      type: "report",
      url: "soot://admin/reports/rep123",
      badgeRows: 1,
    });
    expect(sent[0][0].categoryId).toBeUndefined();
  });

  it("reports in a space fold into one push that names the space and whom it is for", async () => {
    await device();
    const row = (body: string, over: Record<string, unknown> = {}) => ({
      type: "space_report", title: "cellar tapes", body, url: "soot://space/s1", collapseKey: "space-reports:s1",
      data: JSON.stringify({ spaceId: "s1", recipient: LUNA.pubkey }), ...over,
    });
    await seed(row("a message was reported for spam"));
    await seed(row("a member was reported"));
    await seed(row("a post was reported", { title: "the annex", url: "soot://space/s2", collapseKey: "space-reports:s2" }));
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    const messages = sent.flat();
    expect(messages.map((m) => [m.title, m.channelId]).sort()).toEqual([["cellar tapes", "spaces"], ["the annex", "spaces"]]);
    expect(messages.find((m) => m.title === "the annex")!.body).toBe("a post was reported");
    expect(messages.find((m) => m.title === "cellar tapes")!.data).toMatchObject({
      type: "space_report", url: "soot://space/s1", spaceId: "s1", recipient: LUNA.pubkey,
    });
  });

  it("an activity push names the events it folds, newest first — ids only, never who or where", async () => {
    await device();
    const note = "e".repeat(64);
    await seed({
      type: "reaction",
      title: "ana liked your note",
      url: `soot://note/${note}`,
      data: JSON.stringify({ eventId: wrap(1), actor: "a".repeat(64), targetEventId: note }),
    });
    await seed({
      type: "reply",
      title: "reply from ben",
      url: `soot://note/${note}`,
      data: JSON.stringify({ eventId: wrap(2), actor: "b".repeat(64) }),
      createdAt: new Date(Date.now() + 1),
    });
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    const data = sent[0][0].data!;
    expect(data).toMatchObject({
      type: "reply",
      url: `soot://note/${note}`,
      eventId: wrap(2),
      eventIds: [wrap(2), wrap(1)],
    });
    expect(Object.keys(data).sort()).toEqual(["badgeRows", "eventId", "eventIds", "type", "url"]);
  });

  it("a space push names a folded chat reaction's event but never the space", async () => {
    await device();
    const collapseKey = `space:cellar:${LUNA.pubkey}`;
    await seed({
      type: "reaction",
      title: "ana reacted 🔥 to your message in the cellar",
      body: "",
      url: "soot://space/cellar",
      collapseKey,
      data: JSON.stringify({ eventId: wrap(3), actor: "a".repeat(64), targetEventId: wrap(9), spaceId: "cellar" }),
    });
    await seed({
      type: "chat",
      title: "ben in the cellar",
      body: "mentioned you",
      url: "soot://space/cellar/channel/general",
      collapseKey,
      data: JSON.stringify({ eventId: wrap(4), actor: "b".repeat(64), spaceId: "cellar", channelId: "general" }),
      createdAt: new Date(Date.now() + 1),
    });
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    const data = sent[0][0].data!;
    expect(data.eventIds).toEqual([wrap(4), wrap(3)]);
    expect(data.spaceId).toBeUndefined();
    expect(data.channelId).toBeUndefined();
    expect(data.actor).toBeUndefined();
  });

  it("a release push names no event (its url carries the address); a malformed id is never sent; ten ids at most", async () => {
    await device();
    await seed({
      type: "release",
      title: "ana",
      body: "new track: night drive",
      url: "soot://music/track/31683:x:y",
      collapseKey: `release:${LUNA.pubkey}`,
      data: JSON.stringify({ address: "31683:x:y", actor: "a".repeat(64), kind: 31683 }),
    });
    for (let i = 0; i < PUSH_MAX_EVENT_IDS + 2; i++) {
      await seed({
        type: "reaction",
        data: JSON.stringify({ eventId: i === 0 ? "not-an-id" : wrap(100 + i) }),
        createdAt: new Date(Date.now() + i),
      });
    }
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    const all = sent.flat();
    const release = all.find((m) => m.title === "ana")!;
    expect(release.data!.eventId).toBeUndefined();
    expect(release.data!.eventIds).toBeUndefined();
    const likes = all.find((m) => m.title !== "ana")!;
    expect(likes.data!.eventIds).toHaveLength(PUSH_MAX_EVENT_IDS);
    expect(likes.data!.eventIds).not.toContain("not-an-id");
    expect(likes.data!.eventId).toBe(wrap(100 + PUSH_MAX_EVENT_IDS + 1));
  });

  it("deletes a device on DeviceNotRegistered and still marks the row sent", async () => {
    await device();
    await seed();
    const { sender } = fakeSender(() => ({ status: "error", message: "gone", details: { error: "DeviceNotRegistered" } }));
    const stats = await dispatchOnce({ sender });
    expect(stats.pruned).toBe(1);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(0);
    expect((await rowsFor(LUNA.pubkey))[0].sent).toBe(true);
  });

  it("a transient failure bumps attempts and leaves the row for the next pass", async () => {
    await device();
    await seed();
    const sender: ExpoSender = { send: vi.fn(async () => { throw new Error("503"); }), receipts: vi.fn(async () => ({})) };
    await dispatchOnce({ sender });
    const [row] = await rowsFor(LUNA.pubkey);
    expect(row.sent).toBe(false);
    expect(row.attempts).toBe(1);
  });

  it("a failed push waits before each retry, twice as long every time, and is given up after MAX_ATTEMPTS", async () => {
    await device();
    await seed();
    let clock = Date.now();
    const now = () => clock;
    const down: ExpoSender = { send: vi.fn(async () => { throw new Error("503"); }), receipts: vi.fn(async () => ({})) };
    for (let tries = 1; tries < MAX_ATTEMPTS; tries++) {
      await dispatchOnce({ sender: down, now });
      expect(down.send).toHaveBeenCalledTimes(tries);
      const [row] = await rowsFor(LUNA.pubkey);
      expect(row).toMatchObject({ sent: false, attempts: tries });
      expect(row.nextAttemptAt!.getTime()).toBe(clock + retryDelayMs(tries));
      // Any number of passes meanwhile (each new row asks for one) try nothing.
      clock += retryDelayMs(tries) - 1;
      await dispatchOnce({ sender: down, now });
      expect(down.send).toHaveBeenCalledTimes(tries);
      clock += 1;
    }
    expect([1, 2, 3, 4].map((n) => retryDelayMs(n))).toEqual([30_000, 60_000, 120_000, 240_000]);
    // A dm starts sooner: a call invite is one, and it is over in two minutes.
    expect([1, 2, 3, 4].map((n) => retryDelayMs(n, "dm"))).toEqual([3_000, 12_000, 48_000, 192_000]);
    await dispatchOnce({ sender: down, now });
    expect(down.send).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    // The last failure retires it at once: no pass finds it pending again.
    expect((await rowsFor(LUNA.pubkey))[0]).toMatchObject({ sent: true, sentAt: null });
  });

  it("a row one device took and another never did stays counted in the badge when it is given up", async () => {
    await device(LUNA.pubkey, "ExponentPushToken[luna-phone]", new Date(Date.now() - 60_000));
    await device(LUNA.pubkey, "ExponentPushToken[luna-tablet]", new Date(Date.now() - 60_000));
    await seed({ attempts: MAX_ATTEMPTS - 1, createdAt: new Date(Date.now() - 1000) });
    const { sender } = fakeSender((m) =>
      m.to === "ExponentPushToken[luna-tablet]"
        ? { status: "error", message: "boom", details: { error: "MessageRateExceeded" } }
        : { status: "ok", id: randomUUID() },
    );
    expect(await dispatchOnce({ sender })).toMatchObject({ sent: 0, expired: 1 });
    const [row] = await rowsFor(LUNA.pubkey);
    expect(row.sent).toBe(true);
    expect(row.sentAt).not.toBeNull();
    await seed({ collapseKey: `space:s:${LUNA.pubkey}`, type: "chat" });
    const next = fakeSender();
    await dispatchOnce({ sender: next.sender });
    expect(next.sent[0].map((m) => m.badge)).toEqual([2, 2]);
  });

  it("a target that keeps failing neither turns the send window off nor re-sends to the one that works", async () => {
    await device(LUNA.pubkey, "ExponentPushToken[luna-phone]");
    await device(LUNA.pubkey, "ExponentPushToken[luna-tablet]");
    const broken = () =>
      fakeSender((m) =>
        m.to === "ExponentPushToken[luna-tablet]"
          ? { status: "error", message: "boom", details: { error: "MessageRateExceeded" } }
          : { status: "ok", id: randomUUID() },
      );
    await seed({ type: "reaction", title: "ana liked your note", createdAt: new Date(Date.now() - 2000) });
    await dispatchOnce({ sender: broken().sender });

    // The next like lands inside the window: it waits, although the group
    // has a retry in it.
    await seed({ type: "reaction", title: "ben liked your note" });
    const second = broken();
    expect(await dispatchOnce({ sender: second.sender })).toMatchObject({ deferred: 1 });
    expect(second.sent).toHaveLength(0);

    // Both fall due together. Each device gets what it has not had: the phone
    // one like, the tablet two.
    await getRedis().del(`notif:groupsent:${LUNA.pubkey}:activity:${LUNA.pubkey}`);
    const third = fakeSender();
    await dispatchOnce({ sender: third.sender, now: later(RETRY_BASE_MS + 1000) });
    const bodies = Object.fromEntries(third.sent[0].map((m) => [m.to, m.body]));
    expect(bodies).toEqual({
      "ExponentPushToken[luna-phone]": "nice",
      "ExponentPushToken[luna-tablet]": "nice\n+1 more",
    });
    expect((await rowsFor(LUNA.pubkey)).every((r) => r.sent)).toBe(true);
  });

  it("a retry due inside an open window goes out alone, without the new rows", async () => {
    await device();
    await getRedis().set(`notif:groupsent:${LUNA.pubkey}:activity:${LUNA.pubkey}`, "1", "EX", GROUP_SEND_GATE_SEC);
    await seed({ title: "reply from ana", attempts: 1, createdAt: new Date(Date.now() - 5000) });
    await seed({ title: "reply from ben" });
    const { sender, sent } = fakeSender();
    expect(await dispatchOnce({ sender })).toMatchObject({ sent: 1, deferred: 1 });
    expect(sent[0][0]).toMatchObject({ title: "reply from ana", body: "nice" });
  });

  it("after an outage a group comes back as one push, not one per row, and a row taken along loses no try", async () => {
    await device();
    const at = (ms: number) => new Date(Date.now() + ms);
    const waits = { attempts: 2, type: "reaction" };
    await seed({ ...waits, title: "ana liked your note", createdAt: at(-90_000), nextAttemptAt: at(-1) });
    await seed({ ...waits, title: "ben liked your note", createdAt: at(-60_000), nextAttemptAt: at(40_000) });
    await seed({ ...waits, title: "cleo liked your note", createdAt: at(-30_000), nextAttemptAt: at(90_000) });
    const down: ExpoSender = { send: vi.fn(async () => { throw new Error("503"); }), receipts: vi.fn(async () => ({})) };
    await dispatchOnce({ sender: down });
    const byTitle = Object.fromEntries((await rowsFor(LUNA.pubkey)).map((r) => [r.title.split(" ")[0], r.attempts]));
    expect(byTitle).toEqual({ ana: 3, ben: 2, cleo: 2 });

    const up = fakeSender();
    await dispatchOnce({ sender: up.sender, now: later(40_000) });
    expect(up.sent).toHaveLength(1);
    expect(up.sent[0][0]).toMatchObject({ title: "cleo liked your note", body: "nice\n+2 more" });
    expect((await rowsFor(LUNA.pubkey)).every((r) => r.sent)).toBe(true);
  });

  it("an account whose only device is of a kind nothing here can send to has nowhere to push", async () => {
    await db.insert(pushDevices).values({ id: randomUUID(), pubkey: MARCUS.pubkey, provider: "apns", platform: "ios", token: "old" });
    expect(await pushService.hasTargets(MARCUS.pubkey)).toBe(false);
    expect(await pushService.devicesFor(MARCUS.pubkey)).toEqual([]);
  });

  it("each device's badge counts from its own last report, whatever the other one said", async () => {
    await device(LUNA.pubkey, "ExponentPushToken[luna-phone]", new Date(Date.now() - 3600_000));
    await device(LUNA.pubkey, "ExponentPushToken[luna-tablet]", new Date(Date.now() - 3600_000));
    await db
      .update(pushDevices)
      .set({ badgeBase: 4, badgeAt: new Date(Date.now() - 30_000) })
      .where(eq(pushDevices.token, "ExponentPushToken[luna-tablet]"));
    const old = new Date(Date.now() - 600_000);
    await seed({ createdAt: old, sent: true, sentAt: old });
    await seed({ ...dmRow(wrap(60), 600_000), sent: true, sentAt: old });
    // Somebody else's rows are nobody's business here.
    await seed({ pubkey: MARCUS.pubkey, createdAt: old, sent: true, sentAt: old });
    await seed();
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    const byToken = new Map(sent[0].map((m) => [m.to, m]));
    expect(byToken.get("ExponentPushToken[luna-phone]")).toMatchObject({ badge: 3, data: { badgeRows: 2 } });
    expect(byToken.get("ExponentPushToken[luna-tablet]")).toMatchObject({ badge: 5, data: { badgeRows: 1 } });
  });

  it("an account with only a device type nothing here can send to is retired as undelivered", async () => {
    await db.insert(pushDevices).values({
      id: randomUUID(), pubkey: LUNA.pubkey, provider: "apns", token: "raw-apns-token", platform: "ios",
    });
    await seed();
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    expect(sent).toHaveLength(0);
    expect((await rowsFor(LUNA.pubkey))[0]).toMatchObject({ sent: true, sentAt: null });
  });

  it("a partial delivery retries only the device that missed it, never the one that got it", async () => {
    await device(LUNA.pubkey, "ExponentPushToken[luna-phone]");
    await device(LUNA.pubkey, "ExponentPushToken[luna-tablet]");
    await seed();
    let tabletFails = true;
    const { sender, sent } = fakeSender((m) =>
      m.to === "ExponentPushToken[luna-tablet]" && tabletFails
        ? { status: "error", message: "boom", details: { error: "MessageRateExceeded" } }
        : { status: "ok", id: randomUUID() },
    );
    await dispatchOnce({ sender });
    expect(sent).toHaveLength(1);
    expect(sent[0].map((m) => m.to).sort()).toEqual(["ExponentPushToken[luna-phone]", "ExponentPushToken[luna-tablet]"]);
    let [row] = await rowsFor(LUNA.pubkey);
    expect(row.sent).toBe(false);
    expect(row.attempts).toBe(1);

    // The retry goes to the tablet alone; then the row is done.
    tabletFails = false;
    await dispatchOnce({ sender, now: later(RETRY_BASE_MS) });
    expect(sent).toHaveLength(2);
    expect(sent[1].map((m) => m.to)).toEqual(["ExponentPushToken[luna-tablet]"]);
    [row] = await rowsFor(LUNA.pubkey);
    expect(row.sent).toBe(true);
    expect(row.sentAt).not.toBeNull();
    await dispatchOnce({ sender });
    expect(sent).toHaveLength(2);
  });

  it("a failed Expo request is retried even when web push took it, and the browser is not pushed again", async () => {
    const saved = { pub: config.vapidPublicKey, priv: config.vapidPrivateKey };
    config.vapidPublicKey = "test-public";
    config.vapidPrivateKey = "test-private";
    try {
      await device();
      await db.insert(pushSubscriptions).values({
        id: randomUUID(),
        pubkey: LUNA.pubkey,
        endpoint: "https://fcm.googleapis.com/fcm/send/luna-browser",
        p256dh: "p256dh",
        auth: "auth",
      });
      await seed();
      const webPushSend = vi.mocked(webPush.sendNotification);
      webPushSend.mockClear();
      let expoUp = false;
      const sent: ExpoPushMessage[][] = [];
      const sender: ExpoSender = {
        send: vi.fn(async (messages) => {
          if (!expoUp) throw new Error("expo 503");
          sent.push(messages);
          return messages.map(() => ({ status: "ok" as const, id: randomUUID() }));
        }),
        receipts: vi.fn(async () => ({})),
      };
      await dispatchOnce({ sender });
      expect(webPushSend).toHaveBeenCalledTimes(1);
      let [row] = await rowsFor(LUNA.pubkey);
      expect(row.sent).toBe(false);
      expect(row.attempts).toBe(1);
      expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "send_failed" });

      expoUp = true;
      await dispatchOnce({ sender, now: later(RETRY_BASE_MS) });
      expect(sent).toHaveLength(1);
      expect(sent[0].map((m) => m.to)).toEqual([TOKEN]);
      expect(webPushSend).toHaveBeenCalledTimes(1); // not pushed to the browser twice
      [row] = await rowsFor(LUNA.pubkey);
      expect(row.sent).toBe(true);
    } finally {
      config.vapidPublicKey = saved.pub;
      config.vapidPrivateKey = saved.priv;
    }
  });

  /** Redis at its memory limit: writes are refused, reads are answered. */
  function fullRedis() {
    const redis = getRedis();
    const refuse = () => Promise.reject(new Error("OOM command not allowed when used memory > 'maxmemory'."));
    const multi = redis.multi.bind(redis);
    const spies = [
      vi.spyOn(redis, "set").mockImplementation(refuse as never),
      vi.spyOn(redis, "lpush").mockImplementation(refuse as never),
      vi.spyOn(redis, "eval").mockImplementation(refuse as never),
      vi.spyOn(redis, "multi").mockImplementation(((...args: []) =>
        Object.assign(multi(...args), { exec: refuse })) as never),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];
    return () => spies.forEach((s) => s.mockRestore());
  }

  it("a push that went out is marked sent although Redis refuses every write", async () => {
    await device();
    await device(LUNA.pubkey, "ExponentPushToken[luna-ipad]");
    await seed();
    await seed(dmRow(wrap(1)));
    const { sender, sent } = fakeSender();
    const restore = fullRedis();
    try {
      await dispatchOnce({ sender });
      expect(sent.map((m) => m[0].data!.type)).toEqual(["dm", "reply"]);
      expect((await rowsFor(LUNA.pubkey)).every((r) => r.sent && r.sentAt !== null)).toBe(true);
      await dispatchOnce({ sender, now: later(RETRY_BASE_MS) });
      expect(sent).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("when nobody can record who took a push, the device that has it is not pushed again for the one that missed it", async () => {
    await device();
    await device(LUNA.pubkey, "ExponentPushToken[luna-ipad]");
    await seed();
    const { sender, sent } = fakeSender((m) =>
      m.to === TOKEN ? { status: "ok", id: randomUUID() } : { status: "error", message: "try later" },
    );
    const restore = fullRedis();
    try {
      await dispatchOnce({ sender });
      await dispatchOnce({ sender, now: later(RETRY_BASE_MS) });
      expect(sent).toHaveLength(1);
      expect((await rowsFor(LUNA.pubkey))[0].sent).toBe(true);
    } finally {
      restore();
    }
  });

  /** Expo takes the push and answers after we stopped listening. */
  function slowExpo() {
    const send = vi.fn(async (_: ExpoPushMessage[]): Promise<ExpoTicket[]> => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    return { send, sender: { send, receipts: async () => ({}) } satisfies ExpoSender };
  }

  it("a request that timed out is tried once more, not five times: the push may have arrived", async () => {
    await device();
    await seed();
    const { sender, send } = slowExpo();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await dispatchOnce({ sender });
      let [row] = await rowsFor(LUNA.pubkey);
      expect(row.sent).toBe(false);
      // The usual first wait, not the last one's.
      expect(row.nextAttemptAt!.getTime() - Date.now()).toBeLessThanOrEqual(RETRY_BASE_MS);
      for (let i = 1; i <= MAX_ATTEMPTS; i++) await dispatchOnce({ sender, now: later(i * 60_000) });
      expect(send).toHaveBeenCalledTimes(2);
      [row] = await rowsFor(LUNA.pubkey);
      expect(row).toMatchObject({ sent: true, sentAt: null });
    } finally {
      error.mockRestore();
    }
  });

  it("nor is it when newer rows take it along: that was its second try", async () => {
    await device();
    await seed({ title: "first" });
    const { sender, send } = slowExpo();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await dispatchOnce({ sender });
      await seed({ title: "second" });
      await dispatchOnce({ sender }); // "first" still waits, and goes along
      expect(send.mock.calls[1][0][0]).toMatchObject({ title: "second", body: "nice\n+1 more" });
      const byTitle = Object.fromEntries((await rowsFor(LUNA.pubkey)).map((r) => [r.title, r.sent]));
      expect(byTitle).toEqual({ first: true, second: false });
    } finally {
      error.mockRestore();
    }
  });

  it("one device's ticket error is not erased by another device's ok ticket in the same batch", async () => {
    await device(LUNA.pubkey, "ExponentPushToken[luna-phone]");
    await device(LUNA.pubkey, "ExponentPushToken[luna-tablet]");
    await seed();
    const { sender } = fakeSender((m) =>
      m.to === "ExponentPushToken[luna-tablet]"
        ? { status: "error", message: "no APNs key", details: { error: "InvalidCredentials" } }
        : { status: "ok", id: randomUUID() },
    );
    await dispatchOnce({ sender });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "InvalidCredentials" });
  });

  it("a refused web-push subscription's error survives an ok Expo ticket in the same pass", async () => {
    const saved = { pub: config.vapidPublicKey, priv: config.vapidPrivateKey };
    config.vapidPublicKey = "test-public";
    config.vapidPrivateKey = "test-private";
    const webPushSend = vi.mocked(webPush.sendNotification);
    try {
      await device();
      await db.insert(pushSubscriptions).values({
        id: randomUUID(),
        pubkey: LUNA.pubkey,
        endpoint: "https://fcm.googleapis.com/fcm/send/luna-browser",
        p256dh: "p256dh",
        auth: "auth",
      });
      await seed();
      webPushSend.mockRejectedValueOnce(Object.assign(new Error("boom"), { statusCode: 500 }));
      const { sender } = fakeSender();
      await dispatchOnce({ sender });
      expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "webpush_failed" });
    } finally {
      config.vapidPublicKey = saved.pub;
      config.vapidPrivateKey = saved.priv;
    }
  });

  it("a dm wrap inside the delivery margin is retired unsent; an expiring group's push lives no longer than its wraps", async () => {
    await device();
    const soon = JSON.stringify({
      type: "dm", eventId: wrap(1), relay: "wss://relay.test", expiresAt: Date.now() + (DM_DELIVERY_MARGIN_SEC - 3) * 1000,
    });
    await seed({ ...dmRow(wrap(1)), data: soon });
    const later = JSON.stringify({ type: "dm", eventId: wrap(2), relay: "wss://relay.test", expiresAt: Date.now() + 90_000 });
    await seed({ ...dmRow(wrap(2)), data: later });
    const { sender, sent } = fakeSender();
    const stats = await dispatchOnce({ sender });
    expect(stats.expired).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0][0].data!.eventIds).toEqual([wrap(2)]);
    // 90 s left, less the margin.
    expect(sent[0][0].ttl).toBeLessThanOrEqual(90 - DM_DELIVERY_MARGIN_SEC);
    expect(sent[0][0].ttl).toBeGreaterThanOrEqual(90 - DM_DELIVERY_MARGIN_SEC - 2);
  });

  it("a group with a wrap that never expires keeps the default push lifetime", async () => {
    await device();
    await seed(dmRow(wrap(1)));
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    expect(sent[0][0].ttl).toBe(3600);
  });

  it("a dm row whose wrap already expired (data.expiresAt) is retired unsent — no loud, empty 'new message'", async () => {
    await device();
    const data = JSON.stringify({ type: "dm", eventId: wrap(1), relay: "wss://relay.test", expiresAt: Date.now() - 1000 });
    await seed({ ...dmRow(wrap(1)), data });
    const live = JSON.stringify({ type: "dm", eventId: wrap(2), relay: "wss://relay.test", expiresAt: Date.now() + 60_000 });
    await seed({ ...dmRow(wrap(2)), data: live });
    const { sender, sent } = fakeSender();
    const stats = await dispatchOnce({ sender });
    expect(stats.expired).toBe(1);
    expect(stats.sent).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0][0].data!.eventIds).toEqual([wrap(2)]);
    const rows = await rowsFor(LUNA.pubkey);
    const retired = rows.find((r) => (r.data ?? "").includes(wrap(1)))!;
    expect(retired.sent).toBe(true);
    expect(retired.sentAt).toBeNull();
  });
});

describe("dm send gate (defer + fold, never drop)", () => {
  it("one push names every folded wrap, newest first, capped; eventId stays the newest", async () => {
    await device();
    for (let i = 1; i <= DM_PUSH_MAX_EVENT_IDS + 2; i++) await seed(dmRow(wrap(i), (20 - i) * 1000));
    const { sender, sent } = fakeSender();
    const stats = await dispatchOnce({ sender });
    expect(stats.sent).toBe(DM_PUSH_MAX_EVENT_IDS + 2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(1);
    const data = sent[0][0].data!;
    const newestFirst = Array.from({ length: DM_PUSH_MAX_EVENT_IDS }, (_, k) => wrap(DM_PUSH_MAX_EVENT_IDS + 2 - k));
    expect(data.eventIds).toEqual(newestFirst);
    expect(data.eventId).toBe(wrap(DM_PUSH_MAX_EVENT_IDS + 2));
    expect(sent[0][0]).toMatchObject({ title: "soot", body: "new message", mutableContent: true, categoryId: "dm" });
  });

  it("a dm right after a dm push waits behind the gate unsent, then folds into the next push", async () => {
    // Regression: a 120 s drop window at enqueue meant a receipt or typing
    // wrap that pushed first swallowed the real message behind it.
    await device();
    await seed(dmRow(wrap(1), 2000));
    const first = fakeSender();
    expect((await dispatchOnce({ sender: first.sender })).sent).toBe(1);
    const gateTtl = await getRedis().ttl(`notif:dmsent:${LUNA.pubkey}`);
    expect(gateTtl).toBeGreaterThan(0);
    expect(gateTtl).toBeLessThanOrEqual(DM_SEND_GATE_SEC);

    // Two more wraps inside the gate: deferred — not sent, not dropped, no
    // attempt burned.
    await seed(dmRow(wrap(2), 1000));
    await seed(dmRow(wrap(3), 0));
    const gated = fakeSender();
    const stats = await dispatchOnce({ sender: gated.sender });
    expect(stats).toMatchObject({ sent: 0, deferred: 2 });
    expect(gated.sent).toHaveLength(0);
    const pending = (await rowsFor(LUNA.pubkey)).filter((r) => !r.sent);
    expect(pending).toHaveLength(2);
    expect(pending.every((r) => r.attempts === 0)).toBe(true);

    // The gate lapses: ONE push for both, naming both.
    await getRedis().del(`notif:dmsent:${LUNA.pubkey}`);
    const next = fakeSender();
    expect((await dispatchOnce({ sender: next.sender, now: later(DM_SEND_GATE_SEC * 1000) })).sent).toBe(2);
    expect(next.sent).toHaveLength(1);
    expect(next.sent[0][0].data!.eventIds).toEqual([wrap(3), wrap(2)]);
    expect((await rowsFor(LUNA.pubkey)).every((r) => r.sent)).toBe(true);
  });

  it("a retry neither waits for the gate nor shuts it: a browser that keeps failing does not slow the phone", async () => {
    await device(LUNA.pubkey, "ExponentPushToken[luna-phone]");
    await device(LUNA.pubkey, "ExponentPushToken[luna-tablet]");
    await seed({ ...dmRow(wrap(1), 1000), attempts: 1 });
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    expect(sent).toHaveLength(1);
    expect(await getRedis().exists(`notif:dmsent:${LUNA.pubkey}`)).toBe(0);
    expect(await getRedis().exists(`notif:dmburst:${LUNA.pubkey}`)).toBe(0);

    // Gate shut by a real push: the retry goes, the new message waits.
    await getRedis().set(`notif:dmsent:${LUNA.pubkey}`, "1", "EX", DM_SEND_GATE_SEC);
    await seed({ ...dmRow(wrap(2), 1000), attempts: 1 });
    await seed(dmRow(wrap(3)));
    expect(await dispatchOnce({ sender })).toMatchObject({ sent: 1, deferred: 1 });
    expect(sent[1][0].data!.eventIds).toEqual([wrap(2)]);
  });

  it("the gate is per recipient and dm-only", async () => {
    await device(LUNA.pubkey, TOKEN);
    await device(MARCUS.pubkey, "ExponentPushToken[marcus]");
    await getRedis().set(`notif:dmsent:${LUNA.pubkey}`, "1", "EX", DM_SEND_GATE_SEC);
    await seed(dmRow(wrap(1)));
    await seed(dmRow(wrap(2), 0, MARCUS.pubkey));
    await seed({ type: "reply" }); // luna's activity push ignores her dm gate
    const { sender, sent } = fakeSender();
    const stats = await dispatchOnce({ sender });
    expect(stats).toMatchObject({ sent: 2, deferred: 1 });
    expect(sent.flat().map((m) => m.to).sort()).toEqual(["ExponentPushToken[marcus]", TOKEN].sort());
    expect(sent.flat().find((m) => m.to === TOKEN)!.data!.type).toBe("reply");
  });

  it("deferred rows still expire after QUEUE_TTL_MS", async () => {
    await device();
    await getRedis().set(`notif:dmsent:${LUNA.pubkey}`, "1", "EX", DM_SEND_GATE_SEC);
    await seed(dmRow(wrap(1), QUEUE_TTL_MS + 1000));
    const { sender, sent } = fakeSender();
    expect(await dispatchOnce({ sender })).toMatchObject({ expired: 1, deferred: 0 });
    expect(sent).toHaveLength(0);
  });
});

describe("running dispatcher: dm kick", () => {
  it("a queued dm is pushed a moment after enqueue, not at the next tick", async () => {
    await device();
    const { sender, sent } = fakeSender();
    // Tick far away: only the kick can send within this test.
    running = startNotificationDispatcher({ sender, initialDelayMs: 60_000, intervalMs: 60_000 });
    const t0 = Date.now();
    expect(await enqueueNotification({ ...dmRow(wrap(1)), data: { type: "dm", eventId: wrap(1), relay: "wss://r" } })).toBe(true);
    await sleep(Math.floor(DM_DISPATCH_KICK_MS / 3));
    expect(sent).toHaveLength(0); // coalescing window: not instantly
    await until(() => sent.length === 1);
    expect(Date.now() - t0).toBeLessThan(DM_DISPATCH_KICK_MS + 1200);
    expect(sent[0][0].data!.eventIds).toEqual([wrap(1)]);
  });

  it("a queued reply is pushed a couple of seconds after enqueue, not at the next tick", async () => {
    await device();
    const { sender, sent } = fakeSender();
    running = startNotificationDispatcher({ sender, initialDelayMs: 60_000, intervalMs: 60_000 });
    const t0 = Date.now();
    const reply = {
      pubkey: LUNA.pubkey,
      type: "reply",
      title: "reply from alice",
      body: "nice",
      url: "soot://note/x",
      collapseKey: `activity:${LUNA.pubkey}`,
    };
    expect(await enqueueNotification(reply)).toBe(true);
    // A like right behind it folds into the same push.
    await sleep(300);
    expect(await enqueueNotification({ ...reply, type: "reaction", title: "bob liked your note", body: "" })).toBe(true);
    expect(sent).toHaveLength(0);
    await until(() => sent.length === 1, DISPATCH_KICK_MS + 3000);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(DISPATCH_KICK_MS - 50);
    expect(Date.now() - t0).toBeLessThan(DISPATCH_KICK_MS + 2500);
    expect(sent[0][0]).toMatchObject({ title: "bob liked your note", body: "+1 more" });
  });

  it("a dm deferred by the gate is re-requested when the gate lapses", async () => {
    await device();
    const { sender, sent } = fakeSender();
    running = startNotificationDispatcher({ sender, initialDelayMs: 60_000, intervalMs: 60_000 });
    // A push went out just now; the gate has ~1.6 s left.
    await getRedis().set(`notif:dmsent:${LUNA.pubkey}`, "1", "PX", 1600);
    const t0 = Date.now();
    await enqueueNotification({ ...dmRow(wrap(7)), data: { type: "dm", eventId: wrap(7), relay: "wss://r" } });
    // The kick (~1 s) finds the gate shut and leaves the row unsent…
    await until(async () => Date.now() - t0 > 1250);
    expect(sent).toHaveLength(0);
    expect((await rowsFor(LUNA.pubkey))[0].sent).toBe(false);
    // …and asks again when it lapses (~1.6 s), well before any tick.
    await until(() => sent.length === 1);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("never runs two passes at once in-process, even when the Redis lock is unavailable", async () => {
    await device();
    await seed({ type: "reply" });
    const redis = getRedis();
    const realSet = redis.set.bind(redis);
    // runWithWorkerLock runs UNGUARDED when Redis errors on the lock.
    const set = vi.spyOn(redis, "set").mockImplementation(((key: string, ...args: unknown[]) =>
      key.startsWith("worker:lock:")
        ? Promise.reject(new Error("redis down"))
        : (realSet as (...a: unknown[]) => Promise<unknown>)(key, ...args)) as typeof redis.set);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let releaseSend!: () => void;
    const sendHeld = new Promise<void>((r) => (releaseSend = r));
    let sends = 0;
    const sender: ExpoSender = {
      send: vi.fn(async (messages: ExpoPushMessage[]) => {
        sends++;
        await sendHeld;
        return messages.map(() => ({ status: "ok" as const, id: randomUUID() }));
      }),
      receipts: vi.fn(async () => ({})),
    };
    try {
      running = startNotificationDispatcher({ sender, initialDelayMs: 1, intervalMs: 60_000 });
      await until(() => sends === 1); // the tick's pass is mid-send
      requestDispatchSoon(0); // a kick lands meanwhile
      await sleep(300);
      expect(sends).toBe(1); // it waits instead of re-reading the unsent row
      releaseSend();
      await sleep(300);
      expect(sends).toBe(1); // and then finds nothing left to send
      expect((await rowsFor(LUNA.pubkey))[0].sent).toBe(true);
    } finally {
      set.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("running dispatcher: backlog", () => {
  it("a full batch of rows held by a send window does not stand in front of a dm", async () => {
    await device(LUNA.pubkey, TOKEN);
    await device(MARCUS.pubkey, "ExponentPushToken[marcus]");
    await getRedis().set(`notif:groupsent:${LUNA.pubkey}:activity:${LUNA.pubkey}`, "1", "EX", GROUP_SEND_GATE_SEC);
    await db.insert(notificationQueue).values(
      Array.from({ length: BATCH_LIMIT + 5 }, () => ({
        id: randomUUID(),
        pubkey: LUNA.pubkey,
        type: "reaction",
        title: "t",
        body: "b",
        collapseKey: `activity:${LUNA.pubkey}`,
        createdAt: new Date(Date.now() - 10_000),
      })),
    );
    await seed(dmRow(wrap(1), 0, MARCUS.pubkey));
    const { sender, sent } = fakeSender();
    await dispatchOnce({ sender });
    expect(sent.flat().map((m) => m.to)).toEqual(["ExponentPushToken[marcus]"]);

    // Nor in front of anybody's activity: held rows leave the batch.
    await seed({ pubkey: MARCUS.pubkey, collapseKey: `activity:${MARCUS.pubkey}` });
    await dispatchOnce({ sender });
    expect(sent.flat().map((m) => m.data!.type)).toEqual(["dm", "reply"]);
  });

  it("a waiting row is sent when it falls due, not at the next tick, even past an earlier kick", async () => {
    await device();
    await seed({ attempts: 1, nextAttemptAt: new Date(Date.now() + 1200) });
    const { sender, sent } = fakeSender();
    running = startNotificationDispatcher({ sender, initialDelayMs: 60_000, intervalMs: 60_000 });
    requestDispatchSoon(100);
    await sleep(700);
    expect(sent).toHaveLength(0);
    await until(() => sent.length === 1);
  });

  /** LUNA's dm is held behind her gate; MARCUS's goes out in the same pass. */
  async function heldNextToMarcus() {
    await device();
    await device(MARCUS.pubkey, "ExponentPushToken[marcus]");
    await seed(dmRow(wrap(1), 2000));
    await seed(dmRow(wrap(2), 1000, MARCUS.pubkey));
    await getRedis().set(`notif:dmsent:${LUNA.pubkey}`, "1", "PX", 1500);
  }

  it("a dm whose gate lapses while the pass is still sending to others is not left to the tick", async () => {
    await heldNextToMarcus();
    const { sender, sent } = fakeSender();
    const quick = sender.send;
    const slow: ExpoSender = { ...sender, send: async (m) => (await sleep(2200), quick(m)) };
    running = startNotificationDispatcher({ sender: slow, initialDelayMs: 1, intervalMs: 60_000 });
    await until(() => sent.length === 2, 12_000);
    expect(sent.map((m) => m[0].to)).toEqual(["ExponentPushToken[marcus]", TOKEN]);
  }, 20_000);

  it("a pass that fails half-way is run again soon, for what it held and what it had not got to", async () => {
    await heldNextToMarcus();
    const redis = getRedis();
    const members = vi.spyOn(redis, "smembers").mockRejectedValueOnce(new Error("redis down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { sender, sent } = fakeSender();
      running = startNotificationDispatcher({ sender, initialDelayMs: 1, intervalMs: 60_000 });
      await until(() => sent.length === 2, 12_000);
    } finally {
      members.mockRestore();
      error.mockRestore();
    }
  }, 20_000);

  /** A sender that waits inside its first request until let go. */
  function heldSender() {
    const { sender, sent } = fakeSender();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const slow: ExpoSender = {
      ...sender,
      send: async (m) => {
        if (++calls === 1) await held;
        return sender.send(m);
      },
    };
    return { sender: slow, sent, release, started: () => calls > 0 };
  }

  it("a dm queued during a long pass goes out when the pass ends, although its own kick gave up", async () => {
    await device();
    await device(MARCUS.pubkey, "ExponentPushToken[marcus]");
    await seed({ pubkey: MARCUS.pubkey, collapseKey: `activity:${MARCUS.pubkey}` });
    const { sender, sent, release, started } = heldSender();
    running = startNotificationDispatcher({ sender, initialDelayMs: 1, intervalMs: 60_000 });
    await until(started);
    // Written without a kick: what is left once the retries on the lock ran out.
    await seed(dmRow(wrap(1)));
    release();
    await until(() => sent.length === 2);
    expect(sent[1][0]).toMatchObject({ to: TOKEN, data: { eventId: wrap(1) } });
  });

  /** Passes started, by the lock each one got. A kick that comes while the
   *  last pass is still letting go of the lock is refused and asks again: that
   *  is an attempt, not a pass, and a slow machine makes more of them. */
  function passCounter() {
    const set = vi.spyOn(getRedis(), "set");
    return {
      count: () =>
        set.mock.calls.filter(
          ([key], i) =>
            key === "worker:lock:notificationDispatcher" && set.mock.settledResults[i]?.value === "OK",
        ).length,
      restore: () => set.mockRestore(),
    };
  }

  it("a row a pass read and could not settle does not keep passes going", async () => {
    await device();
    await seed({ createdAt: new Date(Date.now() - 10_000) });
    const { sender, sent } = fakeSender();
    const passes = passCounter();
    // The row stays as it was: unsent, with no time to wait for.
    const update = vi.spyOn(db, "update").mockImplementation((() => ({
      set: () => ({ where: async () => {} }),
    })) as never);
    try {
      running = startNotificationDispatcher({ sender, initialDelayMs: 1, intervalMs: 60_000 });
      await until(() => sent.length === 1);
      await sleep(1000);
      expect(passes.count()).toBe(1);
    } finally {
      update.mockRestore();
      passes.restore();
    }
  });

  it("an @everyone still being queued while it is sent reaches each member once, in a few passes, and lets a dm by", async () => {
    const members = Array.from({ length: BATCH_LIMIT * 2 + 50 }, (_, i) => ({ pubkey: wrap(i), token: `ExponentPushToken[m${i}]` }));
    await db.insert(pushDevices).values(
      members.map((m) => ({ id: randomUUID(), ...m, provider: "expo", platform: "ios" })),
    );
    const rows = members.map((m) => ({
      id: randomUUID(), pubkey: m.pubkey, type: "chat", title: "t", body: "b", collapseKey: `space:s:${m.pubkey}`,
      createdAt: new Date(Date.now() - 5000),
    }));
    await device();
    await db.insert(notificationQueue).values(rows.slice(0, 50));
    const passes = passCounter();
    const { sender, sent, release, started } = heldSender();
    try {
      running = startNotificationDispatcher({ sender, initialDelayMs: 1, intervalMs: 60_000 });
      await until(started);
      await db.insert(notificationQueue).values(rows.slice(50));
      await seed(dmRow(wrap(1)));
      release();
      await until(() => sent.length === members.length + 1, 25_000);
      await sleep(500);
      const to = sent.flat().map((m) => m.to);
      expect(to.indexOf(TOKEN)).toBe(50); // first in the pass after the one it met
      expect(new Set(to).size).toBe(to.length);
      expect(to).toHaveLength(members.length + 1);
      // 50, then 401 rows in batches of 200, then nothing left to ask for.
      expect(passes.count()).toBeLessThanOrEqual(5);
    } finally {
      passes.restore();
    }
  }, 40_000);

  it("a queue longer than one batch drains without waiting for the tick", async () => {
    await db.insert(notificationQueue).values(
      Array.from({ length: BATCH_LIMIT + 5 }, (_, i) => ({
        id: randomUUID(),
        // Nobody registered: each row is retired, which is progress enough.
        pubkey: wrap(i),
        type: "chat",
        title: "t",
        body: "b",
        collapseKey: `space:s:${i}`,
      })),
    );
    running = startNotificationDispatcher({ sender: fakeSender().sender, initialDelayMs: 1, intervalMs: 60_000 });
    await until(
      async () => (await db.select().from(notificationQueue).where(eq(notificationQueue.sent, false))).length === 0,
      20_000,
    );
  });
});

describe("pollReceiptsOnce", () => {
  it("asks for receipts only on old tickets and prunes dead tokens", async () => {
    await device();
    const now = Date.now();
    await getRedis().lpush(
      TICKETS_KEY,
      JSON.stringify({ id: "old", token: TOKEN, at: now - RECEIPT_DELAY_MS - 1 }),
      JSON.stringify({ id: "young", token: TOKEN, at: now }),
    );
    const receipts = vi.fn(async () => ({ old: { status: "error" as const, details: { error: "DeviceNotRegistered" } } }));
    const sender: ExpoSender = { send: vi.fn(async () => []), receipts };
    expect(await pollReceiptsOnce({ sender, now: () => now })).toBe(1);
    expect(receipts).toHaveBeenCalledWith(["old"]);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(0);
    expect(await getRedis().llen(TICKETS_KEY)).toBe(1); // the young one waits
    // A ticket queued before entries carried their owner still finds it
    // (through the token, before the prune) — and the prune is remembered.
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({
      error: "DeviceNotRegistered",
      stage: "receipt",
      sentAt: now - RECEIPT_DELAY_MS - 1,
    });
  });

  it("an ok ticket's entry names the device owner", async () => {
    await device();
    await seed();
    const { sender } = fakeSender(() => ({ status: "ok", id: "tkt-1" }));
    await dispatchOnce({ sender });
    const [entry] = await getRedis().lrange(TICKETS_KEY, 0, -1);
    expect(JSON.parse(entry)).toMatchObject({ id: "tkt-1", token: TOKEN, pubkey: LUNA.pubkey });
  });

  it("puts tickets back when the receipts call fails", async () => {
    await device();
    const now = Date.now();
    await getRedis().lpush(
      TICKETS_KEY,
      JSON.stringify({ id: "old", token: TOKEN, at: now - RECEIPT_DELAY_MS - 1 }),
    );
    const sender: ExpoSender = {
      send: vi.fn(async () => []),
      receipts: vi.fn(async () => {
        throw new Error("503");
      }),
    };
    expect(await pollReceiptsOnce({ sender, now: () => now })).toBe(0);
    // The ticket survives for the next poll; the device is untouched.
    const restored = await getRedis().lrange(TICKETS_KEY, 0, -1);
    expect(restored.map((e) => JSON.parse(e).id)).toEqual(["old"]);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(1);
  });
});

describe("last delivery error (You → Notifications diagnostics)", () => {
  it("remembers a non-fatal ticket error per account and clears it on the next ok send", async () => {
    await device();
    await seed();
    const failing = fakeSender(() => ({ status: "error", message: "no APNs key", details: { error: "InvalidCredentials" } }));
    await dispatchOnce({ sender: failing.sender });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "InvalidCredentials", message: "no APNs key" });

    // The row is retried; a working sender clears the remembered error.
    const working = fakeSender();
    await dispatchOnce({ sender: working.sender, now: later(RETRY_BASE_MS) });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toBeNull();
  });

  it("remembers a receipt-stage error (APNs refused after an ok ticket); a later ok ticket does not erase it", async () => {
    await device();
    const sentAt = Date.now() - RECEIPT_DELAY_MS - 1000;
    await getRedis().lpush(TICKETS_KEY, JSON.stringify({ id: "r1", token: TOKEN, pubkey: LUNA.pubkey, at: sentAt }));
    const receipts = vi.fn(async (): Promise<Record<string, ExpoReceipt>> => ({
      r1: { status: "error", message: "The Apple Push Notification service key is invalid", details: { error: "InvalidCredentials" } },
    }));
    await pollReceiptsOnce({ sender: { send: vi.fn(async () => []), receipts } });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({
      error: "InvalidCredentials",
      stage: "receipt",
      sentAt,
    });
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(1); // not a dead token

    // The next push gets an ok TICKET — that proves the send path, not
    // delivery: the receipt-stage error stays.
    await seed();
    const ok = fakeSender(() => ({ status: "ok", id: "r2" }));
    await dispatchOnce({ sender: ok.sender });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "InvalidCredentials" });

    // Its RECEIPT comes back ok: delivery works again, the error goes.
    const [entry] = await getRedis().lrange(TICKETS_KEY, 0, -1);
    const later = JSON.parse(entry).at + RECEIPT_DELAY_MS + 1;
    await pollReceiptsOnce({
      sender: { send: vi.fn(async () => []), receipts: vi.fn(async () => ({ r2: { status: "ok" as const } })) },
      now: () => later,
    });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toBeNull();
  });

  it("other receipt errors are remembered too; an ok receipt for an OLDER push never clears a newer error", async () => {
    await device();
    const now = Date.now();
    const old = now - RECEIPT_DELAY_MS - 60_000;
    const newer = now - RECEIPT_DELAY_MS - 1000;
    await getRedis().lpush(
      TICKETS_KEY,
      JSON.stringify({ id: "a", token: TOKEN, pubkey: LUNA.pubkey, at: old }),
      JSON.stringify({ id: "b", token: TOKEN, pubkey: LUNA.pubkey, at: newer }),
    );
    // Older push delivered, newer one refused (in either response order).
    const receipts = vi.fn(async (): Promise<Record<string, ExpoReceipt>> => ({
      b: { status: "error", message: "too big", details: { error: "MessageTooBig" } },
      a: { status: "ok" },
    }));
    await pollReceiptsOnce({ sender: { send: vi.fn(async () => []), receipts }, now: () => now });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "MessageTooBig", stage: "receipt", sentAt: newer });

    // A straggler ok receipt for a push sent before the refused one: stays.
    await getRedis().lpush(TICKETS_KEY, JSON.stringify({ id: "c", token: TOKEN, pubkey: LUNA.pubkey, at: old - 1 }));
    await pollReceiptsOnce({
      sender: { send: vi.fn(async () => []), receipts: vi.fn(async () => ({ c: { status: "ok" as const } })) },
      now: () => now,
    });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "MessageTooBig" });

    // A ticket-stage error about a later push survives an ok receipt for an
    // earlier one as well.
    await pushService.recordDeliveryError(LUNA.pubkey, "MessageRateExceeded", "slow down");
    await getRedis().lpush(TICKETS_KEY, JSON.stringify({ id: "d", token: TOKEN, pubkey: LUNA.pubkey, at: newer + 1 }));
    await pollReceiptsOnce({
      sender: { send: vi.fn(async () => []), receipts: vi.fn(async () => ({ d: { status: "ok" as const } })) },
      now: () => now,
    });
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "MessageRateExceeded", stage: "ticket" });
  });

  it("a dead token is pruned AND remembered, so the phone can re-register", async () => {
    await device();
    await seed();
    const dead = fakeSender(() => ({ status: "error", message: "gone", details: { error: "DeviceNotRegistered" } }));
    await dispatchOnce({ sender: dead.sender });
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(0);
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toMatchObject({ error: "DeviceNotRegistered" });
    await pushService.clearDeliveryError(LUNA.pubkey);
  });
});
