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
import { describe, it, expect, beforeAll, afterAll } from "vitest";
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
    for (const name of ["soot", "s00t", "soot.win", "getsoot", "soot_official", "thewired", "wired", "admin", "_"]) {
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
    for (const name of ["soot", "s00t", "soot-win", "sootsupport", "wired"]) {
      const res = await register(LUNA.pubkey, name);
      expect(res.statusCode, name).toBe(400);
      expect(res.json().code, name).toBe("RESERVED_USERNAME");
    }
    const invalid = await register(LUNA.pubkey, "lu na");
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe("INVALID_USERNAME");
    expect(await db.select().from(nip05Identities)).toHaveLength(0);
  });

  it("lets the holder of a name that is now reserved keep answering for it", async () => {
    await db.insert(nip05Identities).values({ username: "soot", pubkey: LUNA.pubkey });
    const res = await register(LUNA.pubkey, "soot");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.addresses).toEqual(["soot@thewired.app", "soot@soot.win"]);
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
