/**
 * The share routes skip the gateway, so they carry their own per-IP limits:
 * one bucket shared by every page, embed, oEmbed and JSON request, and a
 * tighter one for rendered preview images. The NIP-05 lookup skips the gateway
 * too and has the same limit in a bucket of its own. Nothing else on the
 * backend is limited by it.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { config } from "../../src/config.js";
import { createServer } from "../../src/server.js";

let server: FastifyInstance;

beforeAll(async () => {
  const c = config as { shareRateLimitPerMin: number; shareOgRateLimitPerMin: number };
  c.shareRateLimitPerMin = 3;
  c.shareOgRateLimitPerMin = 2;
  server = await createServer();
  await server.ready();
});

afterAll(async () => {
  await server.close();
});

const from = (ip: string, url: string) =>
  server.inject({ method: "GET", url, remoteAddress: ip, headers: { "user-agent": "iPhone" } });

describe("share-route rate limit", () => {
  it("allows the limit per IP, then answers 429 with Retry-After", async () => {
    for (let i = 0; i < 3; i++) expect((await from("203.0.113.10", "/dm/x")).statusCode).toBe(200);
    const over = await from("203.0.113.10", "/dm/x");
    expect(over.statusCode).toBe(429);
    expect(over.json()).toMatchObject({ code: "RATE_LIMITED", statusCode: 429 });
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    // Another client is unaffected.
    expect((await from("203.0.113.11", "/dm/x")).statusCode).toBe(200);
  });

  it("is one bucket across pages, embeds, oEmbed and the JSON API", async () => {
    const ip = "203.0.113.20";
    expect((await from(ip, "/note/abc")).statusCode).toBe(200);
    expect((await from(ip, "/embed/nevent1x")).statusCode).toBe(200);
    expect((await from(ip, "/public/events/nevent1x")).statusCode).toBe(404);
    expect((await from(ip, `/oembed?url=${encodeURIComponent("https://soot.win/nevent1x")}`)).statusCode).toBe(429);
  });

  it("limits preview images separately and tighter", async () => {
    const ip = "203.0.113.30";
    expect((await from(ip, "/og/x.png")).statusCode).toBe(200);
    expect((await from(ip, "/og/x.png")).statusCode).toBe(200);
    expect((await from(ip, "/og/x.png")).statusCode).toBe(429);
    expect((await from(ip, "/dm/x")).statusCode).toBe(200);
  });

  it("limits the NIP-05 lookup per IP, separately from the pages", async () => {
    const ip = "203.0.113.50";
    const lookup = (client: string) => from(client, "/.well-known/nostr.json?name=luna");
    for (let i = 0; i < 3; i++) expect((await lookup(ip)).statusCode).toBe(200);
    const over = await lookup(ip);
    expect(over.statusCode).toBe(429);
    expect(over.json()).toMatchObject({ code: "RATE_LIMITED", statusCode: 429 });
    expect((await lookup("203.0.113.51")).statusCode).toBe(200);
    expect((await from(ip, "/dm/x")).statusCode).toBe(200);
  });

  it("follows X-Forwarded-For from the proxy, not the proxy's own address", async () => {
    const via = (client: string) =>
      server.inject({ method: "GET", url: "/dm/x", remoteAddress: "172.18.0.5", headers: { "x-forwarded-for": client } });
    for (let i = 0; i < 3; i++) expect((await via("198.51.100.1")).statusCode).toBe(200);
    expect((await via("198.51.100.1")).statusCode).toBe(429);
    expect((await via("198.51.100.2")).statusCode).toBe(200);
  });

  it("does not touch the rest of the backend", async () => {
    for (let i = 0; i < 6; i++) expect((await from("203.0.113.40", "/health")).statusCode).not.toBe(429);
    for (let i = 0; i < 6; i++) {
      expect((await from("203.0.113.40", "/_share/v1/img/grain.png")).statusCode).toBe(200);
    }
  });
});
