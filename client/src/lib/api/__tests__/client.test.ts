import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { EventSigner } from "@ishtarservices/core";
import { api, ApiRequestError, setApiBaseUrl } from "../client";
import { buildNip98Header, getSigner } from "../nip98";
import { requestQueue } from "../requestQueue";

// Mock the NIP-98 header builder to avoid needing a real signer
vi.mock("../nip98", () => ({
  buildNip98Header: vi.fn().mockResolvedValue("Nostr dGVzdA=="),
  getSigner: vi.fn(() => null),
}));

const BASE = "http://test-api.local";

const server = setupServer();

beforeAll(() => {
  setApiBaseUrl(BASE);
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
});

afterAll(() => {
  server.close();
});

describe("api client", () => {
  it("makes a successful GET request", async () => {
    server.use(
      http.get(`${BASE}/spaces`, () =>
        HttpResponse.json({ data: [{ id: "s1" }] }),
      ),
    );

    const result = await api<{ id: string }[]>("/spaces");
    expect(result.data).toEqual([{ id: "s1" }]);
  });

  it("makes a successful POST request with body", async () => {
    server.use(
      http.post(`${BASE}/spaces`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ data: { id: "s1", name: body.name } });
      }),
    );

    const result = await api("/spaces", {
      method: "POST",
      body: { name: "Test Space" },
    });
    expect(result.data).toEqual({ id: "s1", name: "Test Space" });
  });

  it("sends Authorization header when auth=true (default)", async () => {
    let authHeader: string | null = null;
    server.use(
      http.get(`${BASE}/test`, ({ request }) => {
        authHeader = request.headers.get("Authorization");
        return HttpResponse.json({ data: "ok" });
      }),
    );

    await api("/test");
    expect(authHeader).toBe("Nostr dGVzdA==");
  });

  it("skips Authorization header when auth=false", async () => {
    let authHeader: string | null = null;
    server.use(
      http.get(`${BASE}/test`, ({ request }) => {
        authHeader = request.headers.get("Authorization");
        return HttpResponse.json({ data: "ok" });
      }),
    );

    await api("/test", { auth: false });
    expect(authHeader).toBeNull();
  });

  it("does not send Content-Type for GET requests", async () => {
    let contentType: string | null = null;
    server.use(
      http.get(`${BASE}/test`, ({ request }) => {
        contentType = request.headers.get("Content-Type");
        return HttpResponse.json({ data: "ok" });
      }),
    );

    await api("/test");
    expect(contentType).toBeNull();
  });

  it("sends Content-Type: application/json for POST with body", async () => {
    let contentType: string | null = null;
    server.use(
      http.post(`${BASE}/test`, ({ request }) => {
        contentType = request.headers.get("Content-Type");
        return HttpResponse.json({ data: "ok" });
      }),
    );

    await api("/test", { method: "POST", body: { key: "val" } });
    expect(contentType).toBe("application/json");
  });

  it("throws ApiRequestError on non-200 response", async () => {
    server.use(
      http.get(`${BASE}/fail`, () =>
        HttpResponse.json(
          { error: "Not Found", code: "NOT_FOUND" },
          { status: 404 },
        ),
      ),
    );

    await expect(api("/fail")).rejects.toThrow(ApiRequestError);

    try {
      await api("/fail");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiRequestError);
      expect((err as ApiRequestError).status).toBe(404);
      expect((err as ApiRequestError).code).toBe("NOT_FOUND");
    }
  });

  it("retries once on 429 via request queue", { timeout: 30_000 }, async () => {
    let callCount = 0;
    server.use(
      http.get(`${BASE}/limited`, () => {
        callCount++;
        if (callCount <= 1) {
          return HttpResponse.json(
            { error: "Rate limited", code: "RATE_LIMIT" },
            { status: 429, headers: { "Retry-After": "1" } },
          );
        }
        return HttpResponse.json({ data: "success" });
      }),
    );

    const result = await api<string>("/limited");
    expect(result.data).toBe("success");
    expect(callCount).toBe(2); // 1 failure + 1 retry success
  });

  it("throws after retry also gets 429", { timeout: 30_000 }, async () => {
    server.use(
      http.get(`${BASE}/always-limited`, () =>
        HttpResponse.json(
          { error: "Rate limited", code: "RATE_LIMIT" },
          { status: 429, headers: { "Retry-After": "1" } },
        ),
      ),
    );

    await expect(api("/always-limited")).rejects.toThrow(ApiRequestError);
  });

  it("handles non-JSON error responses gracefully", async () => {
    server.use(
      http.get(`${BASE}/server-error`, () =>
        new HttpResponse("Internal Server Error", { status: 500 }),
      ),
    );

    try {
      await api("/server-error");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiRequestError);
      expect((err as ApiRequestError).code).toBe("UNKNOWN");
    }
  });
});

describe("X-Wired-Client", () => {
  it("rides along with Authorization and is absent on unauthenticated calls", async () => {
    let seen: string | null = "unset";
    server.use(
      http.get(`${BASE}/who`, ({ request }) => {
        seen = request.headers.get("X-Wired-Client");
        return HttpResponse.json({ data: "ok" });
      }),
    );

    await api("/who");
    expect(seen).toMatch(/^desktop\/0\.0\.0-test \(\w+\)$/);

    await api("/who", { auth: false });
    expect(seen).toBeNull();
  });
});

const ALICE = { name: "alice" } as unknown as ReturnType<typeof getSigner>;
const BOB = { name: "bob" } as unknown as ReturnType<typeof getSigner>;

describe("a request over the limit", () => {
  /** Answers like the gateway: a signed event is used up before the limit is
   *  looked at, so sending the same one again is refused for that. */
  function gateway(refusals: number, retryAfter?: string) {
    const seen = { at: [] as number[], auth: [] as (string | null)[], done: [] as unknown[] };
    server.use(
      http.all(`${BASE}/spaces`, async ({ request }) => {
        const auth = request.headers.get("Authorization");
        const used = seen.auth.includes(auth);
        seen.at.push(Date.now());
        seen.auth.push(auth);
        if (used) {
          return HttpResponse.json({ error: "auth event already used", code: "AUTH_REPLAY" }, { status: 401 });
        }
        if (seen.at.length <= refusals) {
          return HttpResponse.json(
            { error: "too many requests", code: "RATE_LIMITED" },
            { status: 429, headers: retryAfter ? { "Retry-After": retryAfter } : {} },
          );
        }
        seen.done.push(await request.json().catch(() => null));
        return HttpResponse.json({ data: "ok" });
      }),
    );
    return seen;
  }

  /** The pause is the queue's own business (requestQueue.test.ts); leave it out
   *  where a test is not about waiting, and see how long it was asked to be. */
  const skipPause = () => vi.spyOn(requestQueue, "triggerGlobalBackoff").mockImplementation(() => {});

  beforeEach(() => {
    let n = 0;
    vi.mocked(buildNip98Header).mockReset().mockImplementation(async () => `Nostr ${++n}`);
    vi.mocked(getSigner).mockReset().mockReturnValue(ALICE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is signed again for the second attempt, which is not made sooner than the server says", async () => {
    const seen = gateway(1, "1");
    const signer = { name: "project key" } as unknown as EventSigner;
    const body = { name: "Garden" };

    await expect(api("/spaces", { method: "POST", body, signer })).resolves.toEqual({ data: "ok" });

    expect(seen.auth).toEqual(["Nostr 1", "Nostr 2"]);
    expect(seen.at[1] - seen.at[0]).toBeGreaterThanOrEqual(1000);
    // The same request both times: same key, same body, and done once.
    const signed = [`${BASE}/spaces`, "POST", { signer, body: JSON.stringify(body) }];
    expect(vi.mocked(buildNip98Header).mock.calls).toEqual([signed, signed]);
    expect(seen.done).toEqual([body]);
  });

  it("is tried again once, not until it goes through", async () => {
    skipPause();
    const seen = gateway(5, "1");
    await expect(api("/spaces")).rejects.toMatchObject({ status: 429, code: "RATE_LIMITED" });
    expect(seen.auth).toEqual(["Nostr 1", "Nostr 2"]);
  });

  it("is tried again after the longest pause when the server does not say how long", async () => {
    const pause = skipPause();
    const seen = gateway(1);
    await expect(api("/spaces")).resolves.toEqual({ data: "ok" });
    expect(pause.mock.calls).toEqual([[5]]);
    expect(seen.auth).toEqual(["Nostr 1", "Nostr 2"]);
  });

  it("is reported at once, in the server's words, when the limit lasts longer than that", async () => {
    skipPause();
    const seen = gateway(1, "60");
    await expect(api("/spaces", { method: "POST", body: {} })).rejects.toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
      message: "too many requests",
    });
    expect(seen.at).toHaveLength(1);
  });

  it("is not sent again once another account is signed in", async () => {
    skipPause();
    const seen = gateway(1, "1");
    const request = api("/spaces", { method: "POST", body: {} });
    vi.mocked(getSigner).mockReturnValue(BOB);
    await expect(request).rejects.toMatchObject({ status: 429 });
    expect(seen.at).toHaveLength(1);
  });

  it("is not sent again without a signature when the signer fails", async () => {
    skipPause();
    const seen = gateway(1, "1");
    vi.mocked(buildNip98Header).mockReset().mockResolvedValueOnce("Nostr 1").mockRejectedValue(new Error("locked"));
    await expect(api("/spaces")).rejects.toMatchObject({ status: 429 });
    expect(seen.auth).toEqual(["Nostr 1"]);
  });
});

describe("a write that failed for another reason", () => {
  it.each([
    ["the server broke", () => HttpResponse.json({ error: "oops", code: "INTERNAL" }, { status: 500 })],
    ["the gateway gave up waiting", () => new HttpResponse(null, { status: 504 })],
    ["the signature was refused", () => HttpResponse.json({ error: "used", code: "AUTH_REPLAY" }, { status: 401 })],
    ["the connection broke", () => HttpResponse.error()],
  ])("is not sent again: %s", async (_why, answer) => {
    let requests = 0;
    server.use(
      http.post(`${BASE}/spaces`, () => {
        requests++;
        return answer();
      }),
    );
    await expect(api("/spaces", { method: "POST", body: {} })).rejects.toThrow();
    expect(requests).toBe(1);
  });
});

describe("two identical reads at the same time", () => {
  it("are one request for one account, and never shared between two", async () => {
    let requests = 0;
    server.use(http.get(`${BASE}/mine`, () => HttpResponse.json({ data: ++requests })));

    vi.mocked(getSigner).mockReturnValue(ALICE);
    const first = api("/mine");
    const second = api("/mine");
    vi.mocked(getSigner).mockReturnValue(BOB);
    const other = api("/mine");

    expect(await second).toBe(await first);
    expect(await other).not.toEqual(await first);
    expect(requests).toBe(2);
  });
});
