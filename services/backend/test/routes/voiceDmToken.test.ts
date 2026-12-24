/**
 * /voice/dm-token guards.
 *
 * The room name is derived from a secret only the two call parties hold,
 * so the only cheap misuse is minting a token for a "call with yourself"
 * (room maxParticipants is 2 — a self-join would block the real partner).
 *
 * E2EE gate (docs/E2EE_CALLS.md): rooms are frame-encrypted, no plaintext
 * mode. A client that does not promise `supportsE2EE: true` gets 409 —
 * an outdated build in the room would hear noise and be heard by nobody.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";
import { getRedis } from "../../src/lib/redis.js";

let server: FastifyInstance;

beforeAll(async () => {
  server = await buildTestServer();
});

afterAll(async () => {
  await closeTestServer();
});

describe("POST /voice/dm-token", () => {
  it("requires auth", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/voice/dm-token",
      payload: { partnerPubkey: MARCUS.pubkey, roomId: "r".repeat(64) },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a call with yourself", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/voice/dm-token",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { partnerPubkey: LUNA.pubkey, roomId: "r".repeat(64) },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("BAD_REQUEST");
  });

  it("refuses a client that does not advertise E2EE support (409 E2EE_REQUIRED)", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/voice/dm-token",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { partnerPubkey: MARCUS.pubkey, roomId: "r".repeat(64) },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("E2EE_REQUIRED");
  });

  it("refuses supportsE2EE: false the same way", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/voice/dm-token",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { partnerPubkey: MARCUS.pubkey, roomId: "r".repeat(64), supportsE2EE: false },
    });
    expect(res.statusCode).toBe(409);
  });

  it("mints a token (with screen-share audio) for a client that supports E2EE", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/voice/dm-token",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { partnerPubkey: MARCUS.pubkey, roomId: "r".repeat(64), supportsE2EE: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json().data as { token: string; roomName: string; url: string };
    expect(body.roomName).toBe(`dm:${"r".repeat(64)}`);
    // The JWT payload is base64url JSON; the grant must carry the identity
    // and the DM sources incl. screen_share_audio (Windows shares system audio).
    const payload = JSON.parse(Buffer.from(body.token.split(".")[1], "base64url").toString("utf8"));
    expect(payload.sub).toBe(LUNA.pubkey);
    expect(payload.video.room).toBe(body.roomName);
    expect(payload.video.canPublishSources).toEqual(
      expect.arrayContaining(["microphone", "camera", "screen_share", "screen_share_audio"]),
    );
  });

  it("binds the room to the first two parties; a third pubkey is refused (403)", async () => {
    const roomId = "b".repeat(64);
    const mint = (who: string, partner: string) =>
      server.inject({
        method: "POST",
        url: "/voice/dm-token",
        headers: { "x-auth-pubkey": who },
        payload: { partnerPubkey: partner, roomId, supportsE2EE: true },
      });
    // Caller mints first, then the callee — both parties of the same pair.
    expect((await mint(LUNA.pubkey, MARCUS.pubkey)).statusCode).toBe(200);
    expect((await mint(MARCUS.pubkey, LUNA.pubkey)).statusCode).toBe(200);
    // Re-minting (reconnect) by a party still works.
    expect((await mint(LUNA.pubkey, MARCUS.pubkey)).statusCode).toBe(200);
    // Anyone else who learned the roomId is not a party.
    const third = "c".repeat(64);
    const res = await mint(third, LUNA.pubkey);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("FORBIDDEN");
  });

  describe("binding the room", () => {
    const mint = (roomId: string, who = LUNA.pubkey, partner = MARCUS.pubkey) =>
      server.inject({
        method: "POST",
        url: "/voice/dm-token",
        headers: { "x-auth-pubkey": who },
        payload: { partnerPubkey: partner, roomId, supportsE2EE: true },
      });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("gives no token when it cannot be recorded (503)", async () => {
      vi.spyOn(getRedis(), "set").mockRejectedValue(new Error("Connection is closed."));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const res = await mint("d".repeat(64));
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({
        error: "Calls are not available right now. Try again in a moment.",
        code: "VOICE_UNAVAILABLE",
      });
    });

    it("answers within a few seconds when Redis does not, and the next try works", async () => {
      const roomId = "f".repeat(64);
      const redis = getRedis();
      const write = redis.set.bind(redis) as (...args: unknown[]) => Promise<"OK" | null>;
      // Without a connection, commands wait until there is one again.
      let connected!: () => void;
      const connection = new Promise<void>((resolve) => (connected = resolve));
      vi.spyOn(redis, "set").mockImplementationOnce((async (...args: unknown[]) => {
        await connection;
        return write(...args);
      }) as never);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const asked = Date.now();
      const res = await mint(roomId);
      expect([res.statusCode, res.json().code]).toEqual([503, "VOICE_UNAVAILABLE"]);
      expect(Date.now() - asked).toBeLessThan(3500);

      // The first one is written after all. It names the same two people.
      connected();
      await vi.waitFor(async () => expect(await redis.get(`voice:dm:${roomId}`)).not.toBeNull());
      expect((await mint(roomId)).statusCode).toBe(200);
      expect((await mint(roomId, MARCUS.pubkey, LUNA.pubkey)).statusCode).toBe(200);
    });

    it("is made again when the old one lapsed while it was being read", async () => {
      const roomId = "e".repeat(64);
      const redis = getRedis();
      await redis.set(`voice:dm:${roomId}`, "somebody,else");
      const get = vi.spyOn(redis, "get").mockImplementationOnce(async () => {
        await redis.del(`voice:dm:${roomId}`);
        return null;
      });
      expect((await mint(roomId)).statusCode).toBe(200);
      get.mockRestore();
      expect(await redis.get(`voice:dm:${roomId}`)).toBe([LUNA.pubkey, MARCUS.pubkey].sort().join(","));
    });

    it("lasts as long as the newest token", async () => {
      const roomId = "f".repeat(64);
      expect((await mint(roomId)).statusCode).toBe(200);
      await getRedis().expire(`voice:dm:${roomId}`, 60);
      expect((await mint(roomId, MARCUS.pubkey, LUNA.pubkey)).statusCode).toBe(200);
      expect(await getRedis().ttl(`voice:dm:${roomId}`)).toBeGreaterThan(3500);
    });
  });

  it("validates the body", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/voice/dm-token",
      headers: { "x-auth-pubkey": LUNA.pubkey },
      payload: { partnerPubkey: "not-a-pubkey", roomId: "" },
    });
    expect(res.statusCode).toBe(400);
  });
});
