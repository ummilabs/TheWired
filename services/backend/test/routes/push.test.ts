/**
 * Mobile push device registration + client-declared suppression.
 *
 * - POST /push/devices upserts on TOKEN and rebinds the pubkey (a shared
 *   phone that switched accounts without a clean logout must not keep
 *   pushing the previous user).
 * - DELETE /push/devices only removes a token the caller owns.
 * - POST /push/suppress is a deprecated, auth-required no-op.
 *
 * Harness TRUNCATEs app.* between tests → build state inline.
 * Needs Postgres `thewired_test` (pnpm dev:infra). Redis is ioredis-mock.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { pushDevices } from "../../src/db/schema/notifications.js";
import { pushService, MAX_DEVICES_PER_PUBKEY } from "../../src/services/pushService.js";
import { notificationQueue } from "../../src/db/schema/notifications.js";
import { TEST_PUSH } from "../../src/routes/push.js";
import { getRedis } from "../../src/lib/redis.js";
import { config } from "../../src/config.js";

let server: FastifyInstance;
const TOKEN = "ExponentPushToken[abc123_-XYZ]";

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

async function register(pubkey: string, over: Record<string, unknown> = {}) {
  return server.inject({
    method: "POST",
    url: "/push/devices",
    headers: { "x-auth-pubkey": pubkey },
    payload: { provider: "expo", token: TOKEN, platform: "ios", appVersion: "0.1.0", ...over },
  });
}

describe("POST /push/devices", () => {
  it("rejects anonymous callers and malformed expo tokens", async () => {
    const anon = await server.inject({
      method: "POST",
      url: "/push/devices",
      payload: { provider: "expo", token: TOKEN, platform: "ios" },
    });
    expect(anon.statusCode).toBe(401);

    const bad = await register(LUNA.pubkey, { token: "not-a-token" });
    expect(bad.statusCode).toBe(400);
    const badPlatform = await register(LUNA.pubkey, { platform: "web" });
    expect(badPlatform.statusCode).toBe(400);
  });

  it("refuses raw APNs and FCM tokens: nothing here can send to one", async () => {
    for (const provider of ["apns", "fcm"]) {
      const res = await register(LUNA.pubkey, { provider, token: "a".repeat(64) });
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toContain("provider");
    }
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(0);
  });

  it("registers once, heartbeats on re-register, and rebinds to a new pubkey", async () => {
    const first = await register(LUNA.pubkey);
    expect(first.statusCode).toBe(200);
    const id = first.json().data.id;
    expect(id).toBeTruthy();

    const again = await register(LUNA.pubkey, { appVersion: "0.2.0" });
    expect(again.statusCode).toBe(200);
    let rows = await db.select().from(pushDevices).where(eq(pushDevices.token, TOKEN));
    expect(rows).toHaveLength(1);
    expect(rows[0].appVersion).toBe("0.2.0");
    expect(rows[0].pubkey).toBe(LUNA.pubkey);

    // MARCUS signs in on the same phone: the token now belongs to him.
    const rebound = await register(MARCUS.pubkey);
    expect(rebound.statusCode).toBe(200);
    rows = await db.select().from(pushDevices).where(eq(pushDevices.token, TOKEN));
    expect(rows).toHaveLength(1);
    expect(rows[0].pubkey).toBe(MARCUS.pubkey);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(0);
  });

  it("caps devices per pubkey; a known token still heartbeats at the cap", async () => {
    for (let i = 0; i < MAX_DEVICES_PER_PUBKEY; i++) {
      await pushService.registerDevice({
        pubkey: LUNA.pubkey,
        provider: "expo",
        token: `ExponentPushToken[cap${i}]`,
        platform: "ios",
      });
    }
    const over = await register(LUNA.pubkey, { token: "ExponentPushToken[capOver]" });
    expect(over.statusCode).toBe(400);
    expect(over.json().code).toBe("TOO_MANY_DEVICES");
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(MAX_DEVICES_PER_PUBKEY);

    // Re-registering an existing token is a heartbeat, not a new device.
    const heartbeat = await register(LUNA.pubkey, { token: "ExponentPushToken[cap0]" });
    expect(heartbeat.statusCode).toBe(200);
    // Another account on a fresh device is unaffected by LUNA's cap.
    const other = await register(MARCUS.pubkey, { token: "ExponentPushToken[capOther]" });
    expect(other.statusCode).toBe(200);
  });
});

describe("DELETE /push/devices", () => {
  it("removes only the caller's own token", async () => {
    await register(LUNA.pubkey);

    const anon = await server.inject({ method: "DELETE", url: "/push/devices", payload: { token: TOKEN } });
    expect(anon.statusCode).toBe(401);

    const other = await server.inject({
      method: "DELETE",
      url: "/push/devices",
      headers: { "x-auth-pubkey": MARCUS.pubkey },
      payload: { token: TOKEN },
    });
    expect(other.statusCode).toBe(200);
    expect(other.json().data.removed).toBe(false);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(1);

    const own = await server.inject({
      method: "DELETE",
      url: "/push/devices",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { token: TOKEN },
    });
    expect(own.json().data.removed).toBe(true);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(0);
  });
});

describe("POST /push/suppress (deprecated no-op)", () => {
  const EVENT = "e".repeat(64);

  it("still requires auth, answers 200 + deprecated, and records nothing", async () => {
    const anon = await server.inject({ method: "POST", url: "/push/suppress", payload: { eventIds: [EVENT] } });
    expect(anon.statusCode).toBe(401);

    const ok = await server.inject({
      method: "POST",
      url: "/push/suppress",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { eventIds: [EVENT] },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ success: true, deprecated: true });
    // No Redis state: the relay flags self-wraps itself now.
    expect(await getRedis().keys("notif:suppress:*")).toEqual([]);
  });
});

describe("pushService housekeeping", () => {
  it("prunes devices not seen for N days and deletes dead tokens", async () => {
    await register(LUNA.pubkey);
    await db
      .update(pushDevices)
      .set({ lastSeenAt: new Date(Date.now() - 100 * 24 * 3600 * 1000) })
      .where(eq(pushDevices.token, TOKEN));
    expect(await pushService.pruneStaleDevices(90)).toBe(1);

    await register(LUNA.pubkey);
    await pushService.deleteToken(TOKEN);
    expect(await pushService.devicesFor(LUNA.pubkey)).toHaveLength(0);
  });
});

describe("device capabilities + POST /push/seen", () => {
  const deviceRow = async () => (await db.select().from(pushDevices).where(eq(pushDevices.token, TOKEN)))[0];

  it("keeps the capability flags it knows, drops the rest, and lists them", async () => {
    const res = await register(LUNA.pubkey, { platform: "android", caps: ["dm-headless", "from-the-future", "dm-headless"] });
    expect(res.statusCode).toBe(200);
    expect((await deviceRow()).caps).toEqual(["dm-headless"]);
    const listed = await server.inject({ method: "GET", url: "/push/devices", headers: { "x-auth-pubkey": LUNA.pubkey } });
    expect(listed.json().data.devices[0].caps).toEqual(["dm-headless"]);

    // A build that no longer has the task registers without the flag: it goes.
    await register(LUNA.pubkey, { platform: "android" });
    expect((await deviceRow()).caps).toEqual([]);

    const junk = await register(LUNA.pubkey, { caps: "dm-headless" });
    expect(junk.statusCode).toBe(400);
  });

  it("records the badge baseline for the caller's own token only", async () => {
    await register(LUNA.pubkey);
    expect(await deviceRow()).toMatchObject({ badgeBase: 0, badgeAt: null });

    const seen = (pubkey: string | null, payload: Record<string, unknown>) =>
      server.inject({
        method: "POST",
        url: "/push/seen",
        headers: pubkey ? { "x-auth-pubkey": pubkey } : {},
        payload,
      });

    expect((await seen(null, { token: TOKEN, badge: 2 })).statusCode).toBe(401);
    expect((await seen(LUNA.pubkey, { token: TOKEN, badge: -1 })).statusCode).toBe(400);
    expect((await seen(LUNA.pubkey, { token: TOKEN, badge: 1.5 })).statusCode).toBe(400);
    expect((await seen(LUNA.pubkey, { token: TOKEN })).statusCode).toBe(400);

    // Someone else naming this token changes nothing.
    const foreign = await seen(MARCUS.pubkey, { token: TOKEN, badge: 9 });
    expect(foreign.statusCode).toBe(200);
    expect(foreign.json().data).toEqual({ known: false });
    expect((await deviceRow()).badgeBase).toBe(0);

    const before = Date.now();
    const ok = await seen(LUNA.pubkey, { token: TOKEN, badge: 4 });
    expect(ok.json().data).toEqual({ known: true });
    const row = await deviceRow();
    expect(row.badgeBase).toBe(4);
    expect(row.badgeAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);

    // The heartbeat (same account re-registering) keeps the baseline…
    await register(LUNA.pubkey);
    expect((await deviceRow()).badgeBase).toBe(4);
    // …a rebind to another account starts that account from zero.
    await register(MARCUS.pubkey);
    expect(await deviceRow()).toMatchObject({ pubkey: MARCUS.pubkey, badgeBase: 0, badgeAt: null });
  });
});

describe("GET /push/devices (diagnostics)", () => {
  it("lists the caller's devices with a token suffix and the last delivery error", async () => {
    const anon = await server.inject({ method: "GET", url: "/push/devices" });
    expect(anon.statusCode).toBe(401);

    await getRedis().del(`notif:lastdm:${LUNA.pubkey}`, "ingest:lastwrap");
    const empty = await server.inject({ method: "GET", url: "/push/devices", headers: { "x-auth-pubkey": LUNA.pubkey } });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().data).toEqual({ devices: [], lastError: null, lastDm: null, ingestLastWrapAt: null });

    await register(LUNA.pubkey);
    await pushService.recordDeliveryError(LUNA.pubkey, "InvalidCredentials", "no APNs key");
    const res = await server.inject({ method: "GET", url: "/push/devices", headers: { "x-auth-pubkey": LUNA.pubkey } });
    const data = res.json().data;
    expect(data.devices).toHaveLength(1);
    expect(data.devices[0].tokenSuffix).toBe(TOKEN.slice(-8));
    expect(data.devices[0]).not.toHaveProperty("token");
    expect(data.lastError).toMatchObject({ error: "InvalidCredentials", message: "no APNs key" });

    // Another account sees nothing of it.
    const other = await server.inject({ method: "GET", url: "/push/devices", headers: { "x-auth-pubkey": MARCUS.pubkey } });
    expect(other.json().data).toEqual({ devices: [], lastError: null, lastDm: null, ingestLastWrapAt: null });

    await pushService.clearDeliveryError(LUNA.pubkey);
    expect(await pushService.lastDeliveryError(LUNA.pubkey)).toBeNull();
  });

  it("names the dm hop: the decision for the caller's newest wrap and when the ingester last took one", async () => {
    await getRedis().del(`notif:lastdm:${LUNA.pubkey}`, `notif:lastdm:${MARCUS.pubkey}`, "ingest:lastwrap");
    const before = Date.now();
    await pushService.recordWrapIngested();
    await pushService.recordDmOutcome(LUNA.pubkey, "signal");
    await pushService.recordDmOutcome(LUNA.pubkey, "queued");

    const res = await server.inject({ method: "GET", url: "/push/devices", headers: { "x-auth-pubkey": LUNA.pubkey } });
    const data = res.json().data;
    expect(data.lastDm).toEqual({ at: expect.any(Number), outcome: "queued" });
    expect(data.lastDm.at).toBeGreaterThanOrEqual(before);
    expect(typeof data.ingestLastWrapAt).toBe("number");

    // lastDm is per account; ingestLastWrapAt is the ingester's, global.
    const other = await server.inject({ method: "GET", url: "/push/devices", headers: { "x-auth-pubkey": MARCUS.pubkey } });
    expect(other.json().data.lastDm).toBeNull();
    expect(other.json().data.ingestLastWrapAt).toBe(data.ingestLastWrapAt);
    await getRedis().del(`notif:lastdm:${LUNA.pubkey}`, "ingest:lastwrap");
  });

  it("gives the exact time of the last wrap to platform admins, and its half day to everyone else", async () => {
    const at = Date.UTC(2026, 11, 24, 17, 42, 31, 250);
    await getRedis().set("ingest:lastwrap", String(at));
    const seenBy = async (pubkey: string) =>
      (await server.inject({ method: "GET", url: "/push/devices", headers: { "x-auth-pubkey": pubkey } })).json()
        .data.ingestLastWrapAt;

    const mutableConfig = config as unknown as { adminPubkeys: string[] };
    const savedAdmins = mutableConfig.adminPubkeys;
    mutableConfig.adminPubkeys = [MARCUS.pubkey];
    try {
      expect(await seenBy(MARCUS.pubkey)).toBe(at);
      expect(await seenBy(LUNA.pubkey)).toBe(Date.UTC(2026, 11, 24, 12));
    } finally {
      mutableConfig.adminPubkeys = savedAdmins;
      await getRedis().del("ingest:lastwrap");
    }
  });
});

describe("POST /push/test", () => {
  it("queues one test push to the caller's own devices, once a minute", async () => {
    await getRedis().del(`notif:test:${LUNA.pubkey}`);
    const anon = await server.inject({ method: "POST", url: "/push/test", payload: {} });
    expect(anon.statusCode).toBe(401);

    const noDevice = await server.inject({ method: "POST", url: "/push/test", headers: { "x-auth-pubkey": LUNA.pubkey }, payload: {} });
    expect(noDevice.statusCode).toBe(409);
    expect(noDevice.json().code).toBe("NO_DEVICES");

    await register(LUNA.pubkey);
    const ok = await server.inject({ method: "POST", url: "/push/test", headers: { "x-auth-pubkey": LUNA.pubkey }, payload: {} });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ queued: true, devices: 1 });
    const rows = await db.select().from(notificationQueue).where(eq(notificationQueue.pubkey, LUNA.pubkey));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "test", title: TEST_PUSH.title, body: TEST_PUSH.body, url: TEST_PUSH.url, sent: false });

    const again = await server.inject({ method: "POST", url: "/push/test", headers: { "x-auth-pubkey": LUNA.pubkey }, payload: {} });
    expect(again.statusCode).toBe(429);
    await getRedis().del(`notif:test:${LUNA.pubkey}`);
  });
});

describe("web push subscriptions without an identity", () => {
  it.each(["POST", "DELETE"] as const)("%s /push/subscribe answers 401, not a 200 with an error in it", async (method) => {
    const res = await server.inject({ method, url: "/push/subscribe", payload: { endpoint: "https://push.example/x" } });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "Authentication required", code: "UNAUTHORIZED" });
  });
});
