/**
 * Inputs that name Redis keys or drive one query per element are bounded:
 * a play is recorded only for a stored track address, and the reorder lists
 * take at most 200 ids.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA } from "../helpers/testUsers.js";
import { ensureRelayEventsTable, insertMusicEvent } from "../helpers/relayEvents.js";
import { getRedis } from "../../src/lib/redis.js";
import { musicService } from "../../src/services/musicService.js";

let server: FastifyInstance;

beforeAll(async () => {
  server = await buildTestServer();
  await ensureRelayEventsTable();
});
afterAll(async () => {
  await closeTestServer();
});

const play = (trackId: string) =>
  server.inject({ method: "POST", url: "/music/play", headers: { "x-auth-pubkey": LUNA.pubkey }, payload: { trackId } });

describe("POST /music/play", () => {
  it("refuses anything that isn't a bounded track address", async () => {
    for (const trackId of ["x".repeat(1024), `31683:${LUNA.pubkey}:`, `31683:${LUNA.pubkey}:${"d".repeat(257)}`, `1:${LUNA.pubkey}:d`, "31683:ABC:d"]) {
      expect((await play(trackId)).statusCode, trackId.slice(0, 40)).toBe(400);
    }
  });

  it("records nothing for a track this relay doesn't hold", async () => {
    const trackId = `31683:${LUNA.pubkey}:never-published`;
    const res = await play(trackId);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.recorded).toBe(false);
    expect(await getRedis().get(`play_count:${trackId}`)).toBeNull();
  });

  it("knows a stored track address from an unknown one", async () => {
    await insertMusicEvent({ kind: 31683, pubkey: LUNA.pubkey, slug: "bounds-real-track" });
    expect(await musicService.trackAddressExists(`31683:${LUNA.pubkey}:bounds-real-track`)).toBe(true);
    expect(await musicService.trackAddressExists(`31683:${LUNA.pubkey}:bounds-other-track`)).toBe(false);
  });
});

describe("reorder lists", () => {
  it("take at most 200 ids", async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `id-${i}`);
    for (const url of [
      "/spaces/bounds-space/roles/reorder",
      "/spaces/bounds-space/onboarding/questions/reorder",
      "/spaces/bounds-space/onboarding/todos/reorder",
    ]) {
      const res = await server.inject({ method: "POST", url, headers: { "x-auth-pubkey": LUNA.pubkey }, payload: { orderedIds: ids } });
      expect(res.statusCode, url).toBe(400);
    }
  });
});
