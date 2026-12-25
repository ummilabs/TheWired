/**
 * Push regressions, 2026-12 audit ("late notifications, inconsistent
 * previews"). One test per defect, written against behaviour a phone or a
 * person can observe, and using only entry points that already existed —
 * so the same file runs against the code before the fixes and fails there
 * on its assertions (see the PR for that run).
 *
 * Part 1: defects that were live. Part 2: guards for the two things the
 * first version of the fix would itself have broken, and for earlier fixes
 * this work must not undo (call-time push spam, one push per message).
 *
 * Needs Postgres (test/setup.ts). Redis is ioredis-mock.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { notificationQueue, pushDevices } from "../../src/db/schema/notifications.js";
import { processEvent, type IngestContext, type NostrEvent } from "../../src/workers/ingestHandlers.js";
import { dispatchOnce, startNotificationDispatcher } from "../../src/workers/notificationDispatcher.js";
import { enqueueNotification } from "../../src/services/notificationEnqueue.js";
import { pushService } from "../../src/services/pushService.js";
import type { ExpoPushMessage, ExpoSender } from "../../src/services/expoPushSender.js";
import { getRedis } from "../../src/lib/redis.js";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { ensureRelayEventsTable } from "../helpers/relayEvents.js";
import { LUNA, MARCUS, SAGE, JAYDEE } from "../helpers/testUsers.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const IOS = "ExponentPushToken[reg-luna-ios]";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);

function signed(sk: Uint8Array, kind: number, tags: string[][], content = ""): NostrEvent {
  return finalizeEvent({ kind, created_at: nowSec(), tags, content }, sk) as NostrEvent;
}
const wrapFor = (recipient: string, ttlSec?: number) =>
  signed(
    generateSecretKey(),
    1059,
    [["p", recipient], ...(ttlSec !== undefined ? [["expiration", String(nowSec() + ttlSec)]] : [])],
    "ciphertext",
  );

function recorder() {
  const sent: ExpoPushMessage[][] = [];
  const sender: ExpoSender = {
    send: vi.fn(async (messages) => {
      sent.push(messages);
      return messages.map(() => ({ status: "ok" as const, id: randomUUID() }));
    }),
    receipts: vi.fn(async () => ({})),
  };
  return { sender, sent, all: () => sent.flat() };
}

async function phone(pubkey: string, token: string, over: Record<string, unknown> = {}) {
  await pushService.registerDevice({ pubkey, provider: "expo", token, platform: "ios", ...over } as Parameters<
    typeof pushService.registerDevice
  >[0]);
}
const rowsFor = (pubkey: string) => db.select().from(notificationQueue).where(eq(notificationQueue.pubkey, pubkey));
const allRows = () => db.select().from(notificationQueue);

async function until(cond: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const started = Date.now();
  while (!(await cond())) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(20);
  }
  return true;
}

let server: FastifyInstance;
let running: { stop: () => void } | null = null;

beforeAll(async () => {
  server = await buildTestServer();
  await ensureRelayEventsTable();
});
afterAll(async () => {
  await closeTestServer();
});
beforeEach(async () => {
  const keys = await getRedis().keys("notif:*");
  if (keys.length > 0) await getRedis().del(...keys);
  await phone(LUNA.pubkey, IOS);
});
afterEach(() => {
  running?.stop();
  running = null;
});

const prefs = (pubkey: string, payload: Record<string, unknown>) =>
  server.inject({ method: "PUT", url: "/notifications/preferences", headers: { "x-auth-pubkey": pubkey }, payload });

async function space(id: string, creator: string, members: string[]) {
  await db.insert(spaces).values({ id, name: id, hostRelay: "wss://relay.test", creatorPubkey: creator, createdAt: Date.now() });
  await db.insert(spaceMembers).values([...new Set([creator, ...members])].map((pubkey) => ({ spaceId: id, pubkey })));
}

describe("late pushes", () => {
  it("a reply is pushed within seconds of being queued, not at the next 30 s tick", async () => {
    const { sender, sent } = recorder();
    // The tick is an hour away: only whatever the enqueue itself sets in
    // motion can send.
    running = startNotificationDispatcher({ sender, initialDelayMs: 3_600_000, intervalMs: 3_600_000 });
    await enqueueNotification({
      pubkey: LUNA.pubkey,
      type: "reply",
      title: "reply from marcus",
      body: "agreed",
      url: "soot://note/x",
      collapseKey: `activity:${LUNA.pubkey}`,
      data: { eventId: "1".repeat(64) },
    });
    expect(await until(() => sent.length === 1, 4000)).toBe(true);
  });

  it("a dm is on its way in well under a second", async () => {
    const { sender, sent } = recorder();
    running = startNotificationDispatcher({ sender, initialDelayMs: 3_600_000, intervalMs: 3_600_000 });
    const t0 = Date.now();
    await processEvent(wrapFor(LUNA.pubkey), own);
    expect(await until(() => sent.length === 1, 3000)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(800);
  });

  it("a receipt holds the reply typed right after it for about two seconds, not five", async () => {
    const { sender } = recorder();
    await processEvent(wrapFor(LUNA.pubkey), own); // a read receipt, as far as the server can tell
    await dispatchOnce({ sender });
    const gate = await getRedis().ttl(`notif:dmsent:${LUNA.pubkey}`);
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThanOrEqual(2);
  });
});

describe("one notification per thing", () => {
  it("an event the relay replays after a reconnect is pushed once", async () => {
    const mention = signed(MARCUS.secretKey, 1, [["p", LUNA.pubkey]], "tagging you");
    await processEvent(mention, own);
    await processEvent(mention, own); // the ingester reconnected; the relay sent it again
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });

  it("nothing is queued for an account with no device and no browser subscription", async () => {
    await processEvent(signed(MARCUS.secretKey, 1, [["p", JAYDEE.pubkey], ["p", LUNA.pubkey]], "hello both"), own);
    expect(await rowsFor(JAYDEE.pubkey)).toHaveLength(0);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });
});

describe("badge", () => {
  it("one new reply shows 1 on the icon after the app reported nothing unread, whatever was pushed earlier today", async () => {
    // The device last sent its heartbeat six hours ago…
    await db.update(pushDevices).set({ lastSeenAt: new Date(Date.now() - 6 * 3600_000) }).where(eq(pushDevices.token, IOS));
    // …and since then five things were pushed and read in the app.
    for (let i = 0; i < 5; i++) {
      await db.insert(notificationQueue).values({
        id: randomUUID(),
        pubkey: LUNA.pubkey,
        type: "reply",
        title: "t",
        body: "b",
        sent: true,
        sentAt: new Date(Date.now() - 3 * 3600_000),
        createdAt: new Date(Date.now() - 3 * 3600_000),
      });
    }
    // The app leaves the foreground with nothing unread.
    await server.inject({
      method: "POST",
      url: "/push/seen",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { token: IOS, badge: 0 },
    });
    await processEvent(signed(MARCUS.secretKey, 1, [["p", LUNA.pubkey]], "one new thing"), own);
    const { sender, all } = recorder();
    await dispatchOnce({ sender });
    expect(all()).toHaveLength(1);
    expect(all()[0].badge).toBe(1);
  });

  it("every push to an iPhone wakes the extension and tells it how many non-message rows are waiting", async () => {
    await processEvent(signed(MARCUS.secretKey, 1, [["p", LUNA.pubkey]], "a mention"), own);
    const { sender, all } = recorder();
    await dispatchOnce({ sender });
    expect(all()[0].mutableContent).toBe(true);
    expect(all()[0].data).toMatchObject({ badgeRows: 1 });
  });
});

describe("previews on Android", () => {
  it("a build that decrypts for itself gets its dm data-only; one that cannot keeps the visible push", async () => {
    await phone(LUNA.pubkey, "ExponentPushToken[reg-android-task]", { platform: "android", caps: ["dm-headless"] });
    await phone(LUNA.pubkey, "ExponentPushToken[reg-android-plain]", { platform: "android" });
    await processEvent(wrapFor(LUNA.pubkey), own);
    const { sender, all } = recorder();
    await dispatchOnce({ sender });
    const by = new Map(all().map((m) => [m.to, m]));
    const task = by.get("ExponentPushToken[reg-android-task]")!;
    // No title and no body: otherwise the system draws "new message" itself
    // and the app never gets to decrypt.
    expect(task.title).toBeUndefined();
    expect(task.body).toBeUndefined();
    expect(task.data).toMatchObject({ type: "dm" });
    expect(by.get("ExponentPushToken[reg-android-plain]")).toMatchObject({ title: "soot", body: "new message" });
  });
});

describe("space settings", () => {
  const mention = (spaceId: string) => signed(MARCUS.secretKey, 9, [["h", spaceId], ["p", LUNA.pubkey]], "luna, look");

  it("the mentions switch stops space mention pushes, and the unread-badge switch does not", async () => {
    await space("reg-a", MARCUS.pubkey, [LUNA.pubkey]);
    await space("reg-b", MARCUS.pubkey, [LUNA.pubkey]);
    await prefs(LUNA.pubkey, { mentions: false, chatMessages: true });
    await processEvent(mention("reg-a"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);

    await prefs(LUNA.pubkey, { mentions: true, chatMessages: false });
    await processEvent(mention("reg-b"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });

  it("a space muted for an hour pushes again once the hour is over, with no client around to say so", async () => {
    await space("reg-hour", MARCUS.pubkey, [LUNA.pubkey]);
    await space("reg-still", MARCUS.pubkey, [LUNA.pubkey]);
    // What the app sent when the mutes were set; one of them has since ended.
    await prefs(LUNA.pubkey, {
      mutedSpaces: ["reg-hour", "reg-still"],
      spaceMuteUntil: { "reg-hour": nowSec() - 60, "reg-still": nowSec() + 3600 },
    });
    await processEvent(mention("reg-still"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
    await processEvent(mention("reg-hour"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });

  it("@everyone pings members when the author may, nobody when the author may not, and never someone who turned it off", async () => {
    await phone(SAGE.pubkey, "ExponentPushToken[reg-sage]");
    await space("reg-hall", MARCUS.pubkey, [LUNA.pubkey, SAGE.pubkey]);
    await prefs(SAGE.pubkey, { everyoneMutedSpaces: ["reg-hall"] });
    await processEvent(signed(MARCUS.secretKey, 9, [["h", "reg-hall"]], "@everyone doors at ten"), own);
    const rows = await allRows();
    expect(rows.map((r) => r.pubkey)).toEqual([LUNA.pubkey]);
    expect(rows[0].body).toBe("mentioned everyone");

    await processEvent(signed(LUNA.secretKey, 9, [["h", "reg-hall"]], "@everyone me too"), own);
    expect(await allRows()).toHaveLength(1);
  });
});

describe("guards: what this work must not break", () => {
  it("call signals (45 s key and control wraps, 30 s typing) never queue a push", async () => {
    for (let i = 0; i < 5; i++) await processEvent(wrapFor(LUNA.pubkey, 45), own);
    await processEvent(wrapFor(LUNA.pubkey, 30), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
  });

  it("a wrap is pushed once however often the relay hands it over", async () => {
    const wrap = wrapFor(LUNA.pubkey);
    await processEvent(wrap, own);
    await processEvent(wrap, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });

  it("likes that trickle in are one push per window, not one push each", async () => {
    const like = (n: number) => ({
      pubkey: LUNA.pubkey,
      type: "reaction",
      title: `fan ${n} liked your note`,
      body: "",
      url: "soot://note/x",
      collapseKey: `activity:${LUNA.pubkey}`,
      data: { eventId: `${n}`.padStart(64, "0") },
    });
    await enqueueNotification(like(1));
    const first = recorder();
    await dispatchOnce({ sender: first.sender });
    expect(first.all()).toHaveLength(1);
    // Two more, each of which asks for a dispatch pass of its own.
    await enqueueNotification(like(2));
    const second = recorder();
    await dispatchOnce({ sender: second.sender });
    await enqueueNotification(like(3));
    const third = recorder();
    await dispatchOnce({ sender: third.sender });
    expect(second.all().length + third.all().length).toBe(0);
    // Held, never dropped.
    expect((await rowsFor(LUNA.pubkey)).filter((r) => !r.sent)).toHaveLength(2);
  });

  it("a recipient sprayed with long-lived wraps (an old client in a room call) is throttled back to one push per five seconds", async () => {
    const gate = `notif:dmsent:${LUNA.pubkey}`;
    for (let i = 0; i < 4; i++) {
      await processEvent(wrapFor(LUNA.pubkey, 120), own);
      await dispatchOnce({ sender: recorder().sender });
      await getRedis().del(gate); // the short gate lapsed
    }
    await processEvent(wrapFor(LUNA.pubkey, 120), own);
    await dispatchOnce({ sender: recorder().sender });
    expect(await getRedis().ttl(gate)).toBeGreaterThan(2);
  });

  it("a burst of wraps folds into one push that names every wrap", async () => {
    const wraps = [wrapFor(LUNA.pubkey), wrapFor(LUNA.pubkey), wrapFor(LUNA.pubkey)];
    for (const wrap of wraps) await processEvent(wrap, own);
    const { sender, all } = recorder();
    await dispatchOnce({ sender });
    expect(all()).toHaveLength(1);
    expect(new Set(all()[0].data!.eventIds as string[])).toEqual(new Set(wraps.map((w) => w.id)));
  });
});
