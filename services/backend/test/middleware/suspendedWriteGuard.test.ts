/**
 * A suspended account through the API (middleware/suspendedWriteGuard.ts): it
 * can't create or change anything, can still read, leave, delete and report,
 * and nobody else is held up. The relay refuses its events on its own.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";

const lk = vi.hoisted(() => ({
  generateToken: vi.fn(async () => "mock.jwt"),
  createRoom: vi.fn(async () => ({})),
  listRooms: vi.fn(async () => [] as Array<{ name: string }>),
  listParticipants: vi.fn(async (_room: string) => [] as Array<{ identity: string }>),
  removeParticipant: vi.fn(async (_room: string, _who: string) => ({})),
}));
vi.mock("../../src/services/livekitService.js", () => ({
  livekitService: { ...lk, getClientUrl: () => "wss://livekit.test" },
}));

import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, DECKARD, ZARA } from "../helpers/testUsers.js";
import { resetRelayModeration } from "../helpers/relayEvents.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { liftSuspension, suspendPubkey } from "../../src/services/platformModeration.js";
import { voiceModeration } from "../../src/services/voiceModeration.js";

let server: FastifyInstance;
const mutable = config as unknown as { adminPubkeys: string[] };
const savedAdmins = [...config.adminPubkeys];
const SPACE = "guard-space";
const headers = { "x-auth-pubkey": MARCUS.pubkey };

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const call = (method: Method, url: string, payload?: object, who = headers) =>
  server.inject({ method, url, headers: who, ...(payload ? { payload } : {}) });
const suspend = (mode: "suspended" | "shadowed" = "suspended", pubkey = MARCUS.pubkey) =>
  suspendPubkey(pubkey, { actor: DECKARD.pubkey }, mode);

/** One of each kind of thing an account creates here. */
const WRITES: Array<[Method, string, object?]> = [
  ["POST", "/spaces", { id: "guard-new", name: "New", hostRelay: "wss://relay.example.com" }],
  ["PATCH", `/spaces/${SPACE}`, { name: "Renamed" }],
  ["POST", "/invites", { spaceId: SPACE }],
  ["POST", "/invites/some-code/redeem", {}],
  ["POST", `/spaces/${SPACE}/members/me`, {}],
  ["POST", "/voice/token", { spaceId: SPACE, channelId: "c", supportsE2EE: true }],
  ["POST", "/voice/dm-token", { partnerPubkey: LUNA.pubkey, roomId: "r".repeat(64), supportsE2EE: true }],
  ["POST", "/nip05/register", { username: "marcus" }],
  ["PUT", `/spaces/${SPACE}/onboarding/config`, {}],
];

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await resetRelayModeration();
  suspensionService.invalidate();
  await closeTestServer();
});
beforeEach(async () => {
  for (const fn of Object.values(lk)) fn.mockClear();
  mutable.adminPubkeys = [DECKARD.pubkey];
  await resetRelayModeration();
  suspensionService.invalidate();
  await server.inject({
    method: "POST", url: "/spaces", headers,
    payload: { id: SPACE, name: "Guard", hostRelay: "wss://relay.example.com" },
  });
});
afterEach(() => {
  mutable.adminPubkeys = savedAdmins;
});

describe("a suspended account", () => {
  it("is refused every write, until the suspension is lifted", async () => {
    await suspend();
    for (const [method, url, payload] of WRITES) {
      const res = await call(method, url, payload);
      expect([res.statusCode, res.json().code], `${method} ${url}`).toEqual([403, "ACCOUNT_SUSPENDED"]);
    }
    expect((await db.execute(sql`SELECT id FROM app.spaces WHERE id = 'guard-new'`)) as unknown as unknown[]).toHaveLength(0);
    expect(lk.generateToken).not.toHaveBeenCalled();

    await liftSuspension(MARCUS.pubkey, DECKARD.pubkey);
    expect((await call("POST", "/spaces", { id: "guard-new", name: "New", hostRelay: "wss://relay.example.com" })).statusCode).toBe(200);
  });

  it("can still read, use its own settings, report someone, and take its things away", async () => {
    await suspend();
    const open: Array<[Method, string, object?]> = [
      ["GET", `/spaces/${SPACE}`],
      ["GET", "/spaces/my-spaces"],
      ["POST", "/profiles/batch", { pubkeys: [LUNA.pubkey] }],
      ["PUT", "/notifications/preferences", { enabled: false }],
      ["POST", "/reports", { target: "user", pubkey: ZARA.pubkey, category: "spam" }],
      ["DELETE", `/spaces/${SPACE}`],
    ];
    for (const [method, url, payload] of open) {
      const res = await call(method, url, payload);
      expect(res.statusCode, `${method} ${url} ${res.body.slice(0, 200)}`).toBeLessThan(300);
    }
    // A path that only starts like an open one is not open.
    expect((await call("POST", "/reports-export", {})).json().code).toBe("ACCOUNT_SUSPENDED");
  });

  it("can't upload: that request is signed on its own, not at the gateway", async () => {
    await suspend();
    const auth = finalizeEvent(
      {
        kind: 24242, created_at: Math.floor(Date.now() / 1000), content: "upload",
        tags: [["t", "upload"], ["x", "a".repeat(64)], ["expiration", String(Math.floor(Date.now() / 1000) + 600)]],
      },
      MARCUS.secretKey,
    );
    const res = await server.inject({
      method: "PUT", url: "/upload", payload: Buffer.from("bytes"),
      headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString("base64")}`, "content-type": "image/png" },
    });
    expect([res.statusCode, res.json().error]).toEqual([403, "account_suspended"]);
  });

  it("is taken out of every voice room it is in", async () => {
    lk.listRooms.mockResolvedValue([{ name: `${SPACE}:lounge` }, { name: "dm:abc" }]);
    lk.listParticipants.mockImplementation(async (room) =>
      [LUNA.pubkey, ...(room === "dm:abc" ? [MARCUS.pubkey] : [`${MARCUS.pubkey}:phone`, `${MARCUS.pubkey}:web`])].map((identity) => ({ identity })),
    );
    await suspend();
    await voiceModeration.settled();
    expect(lk.removeParticipant.mock.calls.sort()).toEqual([
      ["dm:abc", MARCUS.pubkey],
      [`${SPACE}:lounge`, `${MARCUS.pubkey}:phone`],
      [`${SPACE}:lounge`, `${MARCUS.pubkey}:web`],
    ]);
  });

  it("stays refused while the list can't be read: what was read last holds", async () => {
    await suspend();
    expect(await suspensionService.isSuspended(MARCUS.pubkey)).toBe(true);
    suspensionService.invalidate();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const down = vi.spyOn(db, "execute").mockRejectedValue(new Error("connection lost"));
    try {
      expect(await suspensionService.isSuspended(MARCUS.pubkey)).toBe(true);
      expect(await suspensionService.modeOf(MARCUS.pubkey)).toBe("suspended");
      // Asked once, then left alone for a moment.
      expect(down).toHaveBeenCalledTimes(1);
    } finally {
      down.mockRestore();
      warn.mockRestore();
    }
    // Back again, the list is read anew.
    await liftSuspension(MARCUS.pubkey, DECKARD.pubkey);
    expect(await suspensionService.isSuspended(MARCUS.pubkey)).toBe(false);
  });
});

describe("everyone else", () => {
  it("a shadowed account is let through and stays in its calls: a refusal would tell it", async () => {
    lk.listRooms.mockResolvedValue([{ name: "dm:abc" }]);
    lk.listParticipants.mockResolvedValue([{ identity: MARCUS.pubkey }]);
    await suspend("shadowed");
    await voiceModeration.settled();
    expect(lk.removeParticipant).not.toHaveBeenCalled();
    expect((await call("POST", "/spaces", { id: "guard-new", name: "New", hostRelay: "wss://relay.example.com" })).statusCode).toBe(200);
  });

  it("other accounts and signed-out callers are untouched", async () => {
    await suspend();
    const other = await call("POST", "/spaces", { id: "guard-other", name: "Other", hostRelay: "wss://relay.example.com" }, { "x-auth-pubkey": LUNA.pubkey });
    expect(other.statusCode).toBe(200);
    const anon = await server.inject({ method: "POST", url: "/spaces", payload: { id: "guard-anon", name: "x", hostRelay: "wss://relay.example.com" } });
    expect(anon.statusCode).toBe(401);
  });

  it("an admin can't be suspended, and a stray row doesn't lock one out", async () => {
    expect(await suspend("suspended", DECKARD.pubkey)).toEqual({ ok: false, code: "TARGET_IS_ADMIN" });
    expect(await suspensionService.modeOf(DECKARD.pubkey)).toBeNull();
    // Suspended first, made an admin later.
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${DECKARD.pubkey}, 'cli:old')`);
    suspensionService.invalidate();
    const res = await call("POST", "/spaces", { id: "guard-admin", name: "x", hostRelay: "wss://relay.example.com" }, { "x-auth-pubkey": DECKARD.pubkey });
    expect(res.statusCode).toBe(200);
  });
});
