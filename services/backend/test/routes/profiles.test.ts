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
        wanted: false,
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

    it("has an address checked for somebody signed in who has it on screen, and for nobody else", async () => {
      await seed();
      const signedIn = { "x-auth-pubkey": LUNA.pubkey };
      const batch = (headers: Record<string, string>, more = {}) =>
        server.inject({ method: "POST", url: "/profiles/batch", headers, payload: { pubkeys: [ZARA.pubkey], ...more } });
      const waiting = async () =>
        (await nip05CheckService.due({ platform: 9, confirmed: 9, others: 9 }, 9)).map((r) => r.nip05);

      // A guest reads, and somebody signed in who loads the author of a note.
      for (const headers of [{}, signedIn]) {
        await server.inject({ method: "GET", url: `/profiles/${ZARA.pubkey}`, headers });
        expect((await batch(headers)).json().data).toMatchObject([{ nip05State: "unknown", nip05Due: true }]);
      }
      expect((await batch({}, { checkNip05: true })).statusCode).toBe(200);
      expect(await waiting()).toEqual([]);

      expect((await batch(signedIn, { checkNip05: true })).json().data).toMatchObject([{ nip05State: "unknown", nip05Due: false }]);
      expect(await waiting()).toEqual(["zara@example.com"]);
    });
  });
});
