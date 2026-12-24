import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { DECKARD, LUNA, MARCUS, SAGE, ZARA } from "../helpers/testUsers.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { nip05Checks, nip05Identities } from "../../src/db/schema/nip05.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { nip05CheckService } from "../../src/services/nip05CheckService.js";

let server: FastifyInstance;

beforeAll(async () => {
  server = await buildTestServer();
});

afterAll(async () => {
  await closeTestServer();
});

describe("profiles routes", () => {
  describe("GET /profiles/:pubkey", () => {
    it("returns 404 for uncached profile", async () => {
      const response = await server.inject({
        method: "GET",
        url: `/profiles/${LUNA.pubkey}`,
      });
      // Should be 404 since no profiles are cached
      expect(response.statusCode).toBe(404);
    });
  });

  describe("POST /profiles/batch", () => {
    it("returns profiles for batch request", async () => {
      const response = await server.inject({
        method: "POST",
        url: "/profiles/batch",
        payload: { pubkeys: [LUNA.pubkey] },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toHaveProperty("data");
    });
  });

  describe("nip05State", () => {
    const own = `luna@${config.nip05Domains[0]}`;

    async function seed() {
      await db.insert(nip05Identities).values({ username: "luna", pubkey: LUNA.pubkey });
      await db.insert(cachedProfiles).values([
        { pubkey: LUNA.pubkey, nip05: own, fetchedAt: 1 },
        { pubkey: MARCUS.pubkey, nip05: own, fetchedAt: 1 },
        { pubkey: SAGE.pubkey, nip05: "sage@example.com", fetchedAt: 1 },
        { pubkey: ZARA.pubkey, nip05: "zara@example.com", fetchedAt: 1 },
        { pubkey: DECKARD.pubkey, name: "no address", fetchedAt: 1 },
      ]);
      await db.insert(nip05Checks).values({
        pubkey: SAGE.pubkey, nip05: "sage@example.com", domain: "example.com", state: "confirmed", confirmedAt: new Date(),
      });
    }

    it("says of each profile whether its address is its own", async () => {
      await seed();
      const pubkeys = [LUNA, MARCUS, SAGE, ZARA, DECKARD].map((u) => u.pubkey);
      const batch = await server.inject({ method: "POST", url: "/profiles/batch", payload: { pubkeys } });
      const states = Object.fromEntries(batch.json().data.map((p: { pubkey: string; nip05State: unknown }) => [p.pubkey, p.nip05State]));
      expect(states).toEqual({
        [LUNA.pubkey]: "confirmed",
        [MARCUS.pubkey]: "mismatch",
        [SAGE.pubkey]: "confirmed",
        [ZARA.pubkey]: "unknown",
        [DECKARD.pubkey]: null,
      });
      for (const pubkey of pubkeys) {
        const one = await server.inject({ method: "GET", url: `/profiles/${pubkey}` });
        expect(one.json().data).toMatchObject({ pubkey, nip05State: states[pubkey] });
      }
    });

    it("is what makes an address get checked", async () => {
      await seed();
      await server.inject({ method: "GET", url: `/profiles/${ZARA.pubkey}` });
      const due = await nip05CheckService.due(10, 10);
      expect(due.map((r) => r.nip05)).toContain("zara@example.com");
    });
  });
});
