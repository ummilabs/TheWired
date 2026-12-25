/** The GIF proxy: what it accepts, what it keeps in Redis, what it answers
 *  when the GIF service fails. The service itself is a stub. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { config } from "../../src/config.js";
import { getRedis } from "../../src/lib/redis.js";

let server: FastifyInstance;
const mutableConfig = config as unknown as { gifApiKey: string };
const savedKey = mutableConfig.gifApiKey;
const upstream = vi.fn<(url: URL) => Response>();

beforeAll(async () => {
  server = await buildTestServer();
  mutableConfig.gifApiKey = "test-key";
});
afterAll(async () => {
  mutableConfig.gifApiKey = savedKey;
  await closeTestServer();
});
beforeEach(async () => {
  upstream.mockReset().mockImplementation(() => Response.json({ results: [], next: "" }));
  vi.stubGlobal("fetch", async (url: string) => upstream(new URL(url)));
  const keys = await getRedis().keys("gif:*");
  if (keys.length > 0) await getRedis().del(...keys);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const get = (path: string, query: Record<string, string>) =>
  server.inject({ method: "GET", url: `/gif/${path}`, query });

describe("GIF proxy", () => {
  it("answers a failure of the GIF service with one fixed text", async () => {
    upstream.mockImplementation(() => new Response("detail from the service", { status: 403 }));
    for (const [path, query] of [
      ["trending", {}],
      ["search", { q: "cats" }],
      ["autocomplete", { q: "cats" }],
    ] as const) {
      const res = await get(path, query);
      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual({ error: "GIFs are not available right now", code: "GIF_API_ERROR" });
    }

    mutableConfig.gifApiKey = "";
    try {
      expect((await get("trending", {})).json()).toEqual({
        error: "GIFs are not available right now",
        code: "GIF_API_ERROR",
      });
    } finally {
      mutableConfig.gifApiKey = "test-key";
    }
  });

  it("searches by the first 100 characters of a long text, and keeps short keys", async () => {
    const long = "cat ".repeat(500);
    expect((await get("search", { q: long })).statusCode).toBe(200);
    expect((await get("autocomplete", { q: long })).statusCode).toBe(200);
    const share = await server.inject({
      method: "POST",
      url: "/gif/register-share",
      payload: { id: "123", searchTerm: long },
    });
    expect(share.statusCode).toBe(204);
    expect(upstream.mock.calls.map(([url]) => url.searchParams.get("q")?.length)).toEqual([100, 100, 100]);

    const keys = await getRedis().keys("gif:*");
    expect(keys).toHaveLength(2);
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThan(100);
  });

  it("refuses a paging cursor or an id longer than the service hands out", async () => {
    const long = "x".repeat(600);
    expect((await get("trending", { pos: long })).statusCode).toBe(400);
    expect((await get("search", { q: "cats", pos: long })).statusCode).toBe(400);
    const share = await server.inject({ method: "POST", url: "/gif/register-share", payload: { id: long } });
    expect(share.statusCode).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("caches each search for itself", async () => {
    upstream.mockImplementation((url) =>
      Response.json({ results: [], next: `${url.searchParams.get("q")}|${url.searchParams.get("pos")}` }),
    );
    const next = async (query: Record<string, string>) => (await get("search", query)).json().data.next;
    expect(await next({ q: "cats", limit: "20", pos: "20:0" })).toBe("cats|20:0");
    expect(await next({ q: "cats:20", limit: "20" })).toBe("cats:20|null");
    expect(await next({ q: "cats", limit: "20", pos: "20:0" })).toBe("cats|20:0");
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});
