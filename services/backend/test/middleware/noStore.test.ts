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

async function cacheControl(url: string, headers: Record<string, string> = {}) {
  const res = await server.inject({ method: "GET", url, headers });
  return { status: res.statusCode, cacheControl: res.headers["cache-control"] };
}

const signedIn = { "x-auth-pubkey": LUNA.pubkey };

describe("Cache-Control on signed-in answers", () => {
  it("is no-store on an answer to a signed-in request, errors included", async () => {
    expect(await cacheControl("/spaces/my-spaces", signedIn)).toEqual({ status: 200, cacheControl: "no-store" });
    expect(await cacheControl("/spaces/no-such-space", signedIn)).toEqual({ status: 404, cacheControl: "no-store" });
    expect(await cacheControl("/no-such-route-at-all/x", signedIn)).toEqual({ status: 404, cacheControl: "no-store" });
  });

  it("is no-store where the route checks the Authorization header itself", async () => {
    const res = await cacheControl(`/list/${LUNA.pubkey}`, { authorization: "Nostr bm90IGEgdG9rZW4=" });
    expect(res.cacheControl).toBe("no-store");
  });

  it("is left to the route on an answer to nobody in particular", async () => {
    expect(await cacheControl("/health")).toEqual({ status: 200, cacheControl: undefined });
  });

  it("keeps what a route sets itself, signed in or not", async () => {
    const url = `/music/variants/${"ab".repeat(32)}`;
    expect(await cacheControl(url, signedIn)).toEqual({ status: 200, cacheControl: "public, max-age=10" });
    expect(await cacheControl(url)).toEqual({ status: 200, cacheControl: "public, max-age=10" });
  });
});
