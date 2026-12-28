import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";

/**
 * Who is calling is decided in one place, middleware/authContext.ts. Routes ask
 * `requirePubkey` or `callerPubkey` (lib/authz.ts) and never the header.
 */
const ROUTES = resolve(import.meta.dirname, "../../src/routes");
/** Not moved yet. Take a name out when its file is; never add one. */
const STILL_READ_THE_HEADER = ["blossom.ts", "music.ts", "proposals.ts"];

describe("the caller's identity", () => {
  let server: FastifyInstance;
  beforeAll(async () => {
    server = await buildTestServer();
  });
  afterAll(async () => {
    await closeTestServer();
  });

  it("is not read from the header by a route", () => {
    const readers = readdirSync(ROUTES)
      .filter((file) => file.endsWith(".ts") && !STILL_READ_THE_HEADER.includes(file))
      .filter((file) => /headers\s*(\.|\[)[^\]\n]*auth[-_]?pubkey/i.test(readFileSync(join(ROUTES, file), "utf8")));
    expect(readers).toEqual([]);
  });

  it.each([
    ["GET", "/spaces/my-spaces"],
    ["POST", "/spaces/s1/members/me"],
    ["PUT", "/spaces/s1/channels/layout"],
    ["POST", "/spaces/s1/roles", { name: "Crew", permissions: [] }],
    ["GET", "/spaces/s1/onboarding/me"],
    ["GET", "/spaces/s1/relays"],
    ["POST", "/relays/tunnel/provision"],
    ["GET", "/permissions/check"],
    ["GET", "/notifications/preferences"],
    ["GET", "/push/devices"],
    ["GET", "/feeds/personalized"],
    ["POST", "/content/spaces/s1/pin"],
    ["GET", "/music/insights-summary"],
    ["POST", "/voice/dm-token"],
    ["GET", "/nip05/me"],
  ] as Array<["GET" | "POST" | "PUT", string, object?]>)("is asked for in one way: %s %s", async (method, url, payload) => {
    for (const headers of [{}, { "x-auth-pubkey": "not-a-key" }]) {
      const res = await server.inject({ method, url, headers, payload });
      expect([res.statusCode, res.json()]).toEqual([
        401,
        { error: "Authentication required", code: "UNAUTHORIZED" },
      ]);
    }
  });
});
