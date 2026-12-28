/** GET /feeds/personalized needs an identity and says so in the status. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA } from "../helpers/testUsers.js";

let server: FastifyInstance;
beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

describe("GET /feeds/personalized", () => {
  it("answers 401 without an identity", async () => {
    const res = await server.inject({ method: "GET", url: "/feeds/personalized" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "Authentication required", code: "UNAUTHORIZED" });
  });

  it("answers 200 with one", async () => {
    const res = await server.inject({
      method: "GET",
      url: "/feeds/personalized",
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(res.statusCode).toBe(200);
  });
});
