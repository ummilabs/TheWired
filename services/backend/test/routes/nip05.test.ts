/**
 * NIP-05 names: one name per account, valid on every served domain
 * (config.nip05Domains: thewired.app and soot.win by default).
 *
 *  - /.well-known/nostr.json answers the same on either host, with the relay
 *    hint from config;
 *  - /nip05/domains lists the served domains;
 *  - /nip05/check, /register, /me, DELETE /me, with the name's address on every
 *    domain in the answers and the reserved names refused.
 *
 * Harness TRUNCATEs app.* between tests.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { config } from "../../src/config.js";
import { nip05Identities } from "../../src/db/schema/nip05.js";

let server: FastifyInstance;
beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

const as = (pubkey: string) => ({ "x-auth-pubkey": pubkey });

function register(pubkey: string | null, username: unknown) {
  return server.inject({
    method: "POST",
    url: "/nip05/register",
    headers: pubkey ? as(pubkey) : {},
    payload: { username },
  });
}

function nostrJson(name: string | null, host?: string) {
  return server.inject({
    method: "GET",
    url: name === null ? "/.well-known/nostr.json" : `/.well-known/nostr.json?name=${encodeURIComponent(name)}`,
    headers: host ? { host } : {},
  });
}

describe("served domains", () => {
  it("serves thewired.app and soot.win by default, thewired.app first", () => {
    expect(config.nip05Domains).toEqual(["thewired.app", "soot.win"]);
  });

  it("GET /nip05/domains lists them without auth", async () => {
    const res = await server.inject({ method: "GET", url: "/nip05/domains" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { domains: ["thewired.app", "soot.win"] } });
  });
});

describe("GET /.well-known/nostr.json", () => {
  it("resolves a claimed name on thewired.app and on soot.win alike", async () => {
    await register(LUNA.pubkey, "luna");
    for (const host of ["thewired.app", "soot.win"]) {
      const res = await nostrJson("luna", host);
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.json()).toEqual({
        names: { luna: LUNA.pubkey },
        relays: { [LUNA.pubkey]: [config.publicRelayUrl] },
      });
    }
  });

  it("takes the relay hint from config, not a literal", async () => {
    await register(LUNA.pubkey, "luna");
    const original = config.publicRelayUrl;
    config.publicRelayUrl = "wss://relay.example.test";
    try {
      const res = await nostrJson("luna", "soot.win");
      expect(res.json().relays).toEqual({ [LUNA.pubkey]: ["wss://relay.example.test"] });
    } finally {
      config.publicRelayUrl = original;
    }
  });

  it("matches the name case-insensitively and keys the answer lowercase", async () => {
    await register(LUNA.pubkey, "luna");
    const res = await nostrJson("LuNa", "soot.win");
    expect(res.json().names).toEqual({ luna: LUNA.pubkey });
  });

  it("answers empty maps, still with CORS, for an unknown name and for no name", async () => {
    for (const res of [await nostrJson("nobody", "soot.win"), await nostrJson(null, "soot.win")]) {
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.json()).toEqual({ names: {}, relays: {} });
    }
  });
});

/** The hosts the proxy sends here, plus the ways a Host header can vary. */
const HOSTS = ["thewired.app", "soot.win", "www.soot.win", "SOOT.WIN", "soot.win:443", "localhost:3002"];

/** A name as a registration from before soot.win left it: a bare row. */
async function seedLegacyName(username: string, pubkey: string) {
  await db.insert(nip05Identities).values({ username, pubkey });
}

describe("GET /.well-known/nostr.json: what was true before still is", () => {
  it("a name registered before the change answers on thewired.app exactly as it did", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    const original = config.publicRelayUrl;
    // Production sets PUBLIC_RELAY_URL to the relay the old literal named.
    config.publicRelayUrl = "wss://relay.thewired.app";
    try {
      const res = await nostrJson("luna", "thewired.app");
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["content-type"]).toContain("application/json");
      // Byte for byte what the route returned when the domain was a literal.
      expect(res.body).toBe(
        JSON.stringify({ names: { luna: LUNA.pubkey }, relays: { [LUNA.pubkey]: ["wss://relay.thewired.app"] } }),
      );
    } finally {
      config.publicRelayUrl = original;
    }
  });

  it("that same name is valid on soot.win with no second claim", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    const onWired = await nostrJson("luna", "thewired.app");
    const onSoot = await nostrJson("luna", "soot.win");
    expect(onSoot.statusCode).toBe(200);
    expect(onSoot.body).toBe(onWired.body);
    expect(onSoot.json().names.luna).toBe(LUNA.pubkey);
  });

  it("gives the same name the same pubkey whatever the Host header says", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    await seedLegacyName("marcus", MARCUS.pubkey);
    for (const host of HOSTS) {
      const luna = await nostrJson("luna", host);
      expect(luna.statusCode, host).toBe(200);
      expect(luna.json().names, host).toEqual({ luna: LUNA.pubkey });
      expect(Object.keys(luna.json().relays), host).toEqual([LUNA.pubkey]);
      // Only the name asked for: nobody else's name rides along.
      const marcus = await nostrJson("marcus", host);
      expect(marcus.json().names, host).toEqual({ marcus: MARCUS.pubkey });
    }
  });

  it("an unknown name is empty on every host, and never an error", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    for (const host of HOSTS) {
      for (const name of ["nobody", "lun", "lunaa", "luna@thewired.app", "luna@soot.win", "_"]) {
        const res = await nostrJson(name, host);
        expect(res.statusCode, `${name} on ${host}`).toBe(200);
        expect(res.json(), `${name} on ${host}`).toEqual({ names: {}, relays: {} });
      }
    }
  });

  it("folds the asked name to lowercase on both hosts", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    for (const host of ["thewired.app", "soot.win"]) {
      for (const asked of ["luna", "Luna", "LUNA", "lUnA"]) {
        const res = await nostrJson(asked, host);
        expect(res.json().names, `${asked} on ${host}`).toEqual({ luna: LUNA.pubkey });
      }
    }
  });

  it("a released name stops answering on both hosts at once", async () => {
    await register(LUNA.pubkey, "luna");
    const del = await server.inject({ method: "DELETE", url: "/nip05/me", headers: as(LUNA.pubkey) });
    expect(del.statusCode).toBe(200);
    for (const host of ["thewired.app", "soot.win"]) {
      expect((await nostrJson("luna", host)).json()).toEqual({ names: {}, relays: {} });
    }
  });

  it("needs no auth and ignores a forged identity header", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    const res = await server.inject({
      method: "GET",
      url: "/.well-known/nostr.json?name=luna",
      headers: { host: "soot.win", "x-auth-pubkey": MARCUS.pubkey },
    });
    expect(res.json().names).toEqual({ luna: LUNA.pubkey });
  });
});

describe("GET /.well-known/nostr.json: requests that skip the gateway", () => {
  it("answers a name outside the name rules as unknown, never as an error", async () => {
    for (const name of ["\0", "lu na", "a".repeat(5000), "%", "'; --"]) {
      const res = await nostrJson(name);
      expect(res.statusCode, JSON.stringify(name.slice(0, 10))).toBe(200);
      expect(res.json()).toEqual({ names: {}, relays: {} });
    }
  });
});

describe("answers older clients read are unchanged", () => {
  it("/nip05/me for a name from before the change still carries name@thewired.app in nip05", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    const res = await server.inject({ method: "GET", url: "/nip05/me", headers: as(LUNA.pubkey) });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ username: "luna", nip05: "luna@thewired.app" });
    expect(res.json().data.addresses).toEqual(["luna@thewired.app", "luna@soot.win"]);
  });

  it("/nip05/register still answers username and nip05 on thewired.app", async () => {
    const res = await register(LUNA.pubkey, "Luna");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ username: "luna", nip05: "luna@thewired.app" });
  });

  it("/nip05/check keeps its shape: available, or not available with a reason", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    const check = (name: string) => server.inject({ method: "GET", url: `/nip05/check/${name}` });
    expect((await check("free.name")).json()).toEqual({ data: { available: true } });
    expect((await check("luna")).json()).toEqual({ data: { available: false } });
    expect((await check("admin")).json()).toEqual({ data: { available: false, reason: "This username is reserved." } });
    expect((await check("thewired")).json().data.available).toBe(false);
    expect((await check("wired")).json().data.available).toBe(false);
    expect((await check("_")).json().data.available).toBe(false);
  });

  it("the error codes clients switch on are the same four", async () => {
    await seedLegacyName("luna", LUNA.pubkey);
    expect((await register(null, "x")).json().code).toBe("UNAUTHORIZED");
    expect((await register(MARCUS.pubkey, "luna")).json().code).toBe("USERNAME_TAKEN");
    expect((await register(MARCUS.pubkey, "admin")).json().code).toBe("RESERVED_USERNAME");
    expect((await register(MARCUS.pubkey, "no spaces")).json().code).toBe("INVALID_USERNAME");
    expect((await register(LUNA.pubkey, "other")).json().code).toBe("ALREADY_REGISTERED");
  });
});

describe("GET /nip05/check/:username", () => {
  it("says a free name is available and a claimed one is not", async () => {
    expect((await server.inject({ method: "GET", url: "/nip05/check/luna" })).json()).toEqual({
      data: { available: true },
    });
    await register(LUNA.pubkey, "luna");
    expect((await server.inject({ method: "GET", url: "/nip05/check/LUNA" })).json()).toEqual({
      data: { available: false },
    });
  });

  it("refuses the reserved names, soot and its lookalikes included", async () => {
    for (const name of [
      "soot", "s00t", "soot.win", "getsoot", "soot_official", "thewired", "wired", "admin", "_",
      "support-team", "account.security", "pay", "soot2",
    ]) {
      const res = await server.inject({ method: "GET", url: `/nip05/check/${encodeURIComponent(name)}` });
      expect(res.json(), name).toEqual({ data: { available: false, reason: "This username is reserved." } });
    }
  });

  it("refuses a name outside the allowed characters", async () => {
    const res = await server.inject({ method: "GET", url: `/nip05/check/${encodeURIComponent("lu na")}` });
    expect(res.json().data.available).toBe(false);
    expect(res.json().data.reason).toMatch(/^Invalid username/);
  });
});

describe("POST /nip05/register", () => {
  it("needs auth", async () => {
    const res = await register(null, "luna");
    expect(res.statusCode).toBe(401);
  });

  it("claims the name on every served domain and returns each address", async () => {
    const res = await register(LUNA.pubkey, "Luna");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      data: {
        username: "luna",
        nip05: "luna@thewired.app",
        addresses: ["luna@thewired.app", "luna@soot.win"],
      },
    });
    const rows = await db.select().from(nip05Identities);
    expect(rows.map((r) => [r.username, r.pubkey])).toEqual([["luna", LUNA.pubkey]]);
  });

  it("follows the configured domain list", async () => {
    const original = config.nip05Domains;
    config.nip05Domains = ["soot.win"];
    try {
      const res = await register(LUNA.pubkey, "luna");
      expect(res.json().data).toEqual({ username: "luna", nip05: "luna@soot.win", addresses: ["luna@soot.win"] });
    } finally {
      config.nip05Domains = original;
    }
  });

  it("succeeds again for the name the caller already holds", async () => {
    await register(LUNA.pubkey, "luna");
    const again = await register(LUNA.pubkey, "LUNA");
    expect(again.statusCode).toBe(200);
    expect(again.json().data.addresses).toEqual(["luna@thewired.app", "luna@soot.win"]);
    expect(await db.select().from(nip05Identities)).toHaveLength(1);
  });

  it("refuses a second name, naming the held one on both domains", async () => {
    await register(LUNA.pubkey, "luna");
    const res = await register(LUNA.pubkey, "moon");
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("ALREADY_REGISTERED");
    expect(res.json().error).toContain("luna@thewired.app");
    expect(res.json().error).toContain("luna@soot.win");
  });

  it("refuses a name another account holds, whatever domain they show", async () => {
    await register(LUNA.pubkey, "luna");
    const res = await register(MARCUS.pubkey, "luna");
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("USERNAME_TAKEN");
  });

  it("refuses reserved and invalid names", async () => {
    for (const name of ["soot", "s00t", "soot-win", "sootsupport", "wired", "support-team", "soot.billing", "wallet", "team1"]) {
      const res = await register(LUNA.pubkey, name);
      expect(res.statusCode, name).toBe(400);
      expect(res.json().code, name).toBe("RESERVED_USERNAME");
    }
    const invalid = await register(LUNA.pubkey, "lu na");
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe("INVALID_USERNAME");
    expect(await db.select().from(nip05Identities)).toHaveLength(0);
  });

  // Clients in the field read ALREADY_REGISTERED as "go on" and publish the
  // address, so a name that can never verify must not get that answer.
  it("refuses a reserved or invalid name with its own code even when the caller holds a name", async () => {
    await register(LUNA.pubkey, "luna");
    const reserved = await register(LUNA.pubkey, "admin");
    expect(reserved.statusCode).toBe(400);
    expect(reserved.json().code).toBe("RESERVED_USERNAME");
    const invalid = await register(LUNA.pubkey, "l\u00fcna");
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe("INVALID_USERNAME");
  });

  it("lets the holder of a name that is now reserved keep answering for it", async () => {
    await db.insert(nip05Identities).values({ username: "soot", pubkey: LUNA.pubkey });
    const res = await register(LUNA.pubkey, "soot");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.addresses).toEqual(["soot@thewired.app", "soot@soot.win"]);
  });
});

describe("POST /nip05/register: requests that cross", () => {
  afterEach(() => vi.restoreAllMocks());

  /** The next insert loses to a conflict, and `meanwhile` commits before the
   *  route reads who won. */
  function loseNextInsert(meanwhile: () => Promise<unknown>) {
    const returning = async () => {
      await meanwhile();
      return [];
    };
    return vi
      .spyOn(db, "insert")
      .mockImplementationOnce((() => ({ values: () => ({ onConflictDoNothing: () => ({ returning }) }) })) as never);
  }
  const seed = (username: string, pubkey: string) => db.execute(
    sql`insert into app.nip05_identities (username, pubkey) values (${username}, ${pubkey})`,
  );
  const rows = async () => (await db.select().from(nip05Identities)).map((r) => [r.username, r.pubkey]);

  it("the same name twice from one account: both succeed, one row", async () => {
    const both = await Promise.all([register(LUNA.pubkey, "luna"), register(LUNA.pubkey, "luna")]);
    expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(await rows()).toEqual([["luna", LUNA.pubkey]]);

    await db.delete(nip05Identities);
    loseNextInsert(() => seed("luna", LUNA.pubkey));
    expect((await register(LUNA.pubkey, "luna")).statusCode).toBe(200);
  });

  it("two names from one account: one wins, the other is ALREADY_REGISTERED", async () => {
    const both = await Promise.all([register(LUNA.pubkey, "luna"), register(LUNA.pubkey, "moon")]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.statusCode === 409)!.json().code).toBe("ALREADY_REGISTERED");
    expect(await rows()).toHaveLength(1);

    await db.delete(nip05Identities);
    loseNextInsert(() => seed("moon", LUNA.pubkey));
    expect((await register(LUNA.pubkey, "luna")).json().code).toBe("ALREADY_REGISTERED");
  });

  it("two accounts, one name: one wins, the other is USERNAME_TAKEN", async () => {
    const both = await Promise.all([register(LUNA.pubkey, "luna"), register(MARCUS.pubkey, "luna")]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.statusCode === 409)!.json().code).toBe("USERNAME_TAKEN");
    expect(await rows()).toHaveLength(1);
  });

  it("claims a name its holder released in between, instead of saying the caller has one", async () => {
    await register(MARCUS.pubkey, "luna");
    const insert = loseNextInsert(() => db.delete(nip05Identities).where(eq(nip05Identities.pubkey, MARCUS.pubkey)));
    const res = await register(LUNA.pubkey, "luna");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.username).toBe("luna");
    expect(insert).toHaveBeenCalledTimes(2);
    expect(await rows()).toEqual([["luna", LUNA.pubkey]]);
  });
});

describe("GET /nip05/me and DELETE /nip05/me", () => {
  it("need auth", async () => {
    expect((await server.inject({ method: "GET", url: "/nip05/me" })).statusCode).toBe(401);
    expect((await server.inject({ method: "DELETE", url: "/nip05/me" })).statusCode).toBe(401);
  });

  it("returns null without a name, then the name with each address", async () => {
    const before = await server.inject({ method: "GET", url: "/nip05/me", headers: as(LUNA.pubkey) });
    expect(before.json()).toEqual({ data: null });

    await register(LUNA.pubkey, "luna");
    const after = await server.inject({ method: "GET", url: "/nip05/me", headers: as(LUNA.pubkey) });
    expect(after.json()).toEqual({
      data: { username: "luna", nip05: "luna@thewired.app", addresses: ["luna@thewired.app", "luna@soot.win"] },
    });
  });

  it("release frees the name on both domains for someone else", async () => {
    await register(LUNA.pubkey, "luna");
    const released = await server.inject({ method: "DELETE", url: "/nip05/me", headers: as(LUNA.pubkey) });
    expect(released.statusCode).toBe(200);
    expect(released.json()).toEqual({ data: { released: "luna" } });

    expect((await nostrJson("luna", "soot.win")).json()).toEqual({ names: {}, relays: {} });
    expect((await nostrJson("luna", "thewired.app")).json()).toEqual({ names: {}, relays: {} });

    const claimed = await register(MARCUS.pubkey, "luna");
    expect(claimed.statusCode).toBe(200);
    expect((await nostrJson("luna", "soot.win")).json().names).toEqual({ luna: MARCUS.pubkey });
  });

  it("release with no name is a 404", async () => {
    const res = await server.inject({ method: "DELETE", url: "/nip05/me", headers: as(LUNA.pubkey) });
    expect(res.statusCode).toBe(404);
  });
});
