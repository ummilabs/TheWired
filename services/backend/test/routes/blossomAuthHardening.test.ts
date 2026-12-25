/**
 * Kind-24242 auth hardening (middleware/blossomAuth.ts) + GET /list/:pubkey
 * query validation:
 *  - a delete token must name the blob (`x` tag): without one it was a wildcard
 *    over every blob the signer owns until `expiration`;
 *  - upload/delete tokens live at most MAX_WRITE_TOKEN_LIFETIME_SEC past their
 *    created_at (get/list keep the plain "not yet expired" rule);
 *  - a malformed token is refused, never an exception;
 *  - `limit` / `since` on the list route are validated (a non-number was a
 *    NaN in SQL).
 * Plus the two places where a client's own claim is read strictly: the size in
 * the upload preflight, and the server a list token is meant for.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { finalizeEvent } from "nostr-tools";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";
import { blossomAuth, ownerRows, png, sha256Hex, upload } from "../helpers/media.js";
import { MAX_WRITE_TOKEN_LIFETIME_SEC } from "../../src/middleware/blossomAuth.js";
import { config } from "../../src/config.js";
import type { TestUser } from "../helpers/testUsers.js";

let server: FastifyInstance;
const BLOB_DIR = join(process.cwd(), config.blobDir);
const created = new Set<string>();

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  for (const sha of created) await unlink(join(BLOB_DIR, sha)).catch(() => {});
  await closeTestServer();
});

/** A kind-24242 header with explicit timing/tags. */
function token(
  user: TestUser,
  action: "upload" | "delete" | "get" | "list",
  opts: { createdAt?: number; expiration?: number; x?: string[]; server?: string[]; content?: string } = {},
): string {
  return `Nostr ${Buffer.from(JSON.stringify(signedToken(user, action, opts))).toString("base64")}`;
}

function signedToken(
  user: TestUser,
  action: "upload" | "delete" | "get" | "list",
  opts: { createdAt?: number; expiration?: number; x?: string[]; server?: string[]; content?: string } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  const created_at = opts.createdAt ?? now;
  const tags: string[][] = [["t", action], ["expiration", String(opts.expiration ?? created_at + 300)]];
  for (const x of opts.x ?? []) tags.push(["x", x]);
  for (const s of opts.server ?? []) tags.push(["server", s]);
  return finalizeEvent({ kind: 24242, created_at, tags, content: opts.content ?? action }, user.secretKey);
}

async function seedBlob(user: TestUser, color: string): Promise<string> {
  const data = await png(color);
  const res = await upload(server, user, data, { mime: "image/png" });
  expect([200, 201]).toContain(res.statusCode);
  const sha = sha256Hex(data);
  created.add(sha);
  return sha;
}

const del = (sha: string, authorization: string) =>
  server.inject({ method: "DELETE", url: `/${sha}`, headers: { authorization } });

describe("DELETE /<sha> token scope", () => {
  it("refuses a delete token without an x tag (no wildcard over the signer's blobs)", async () => {
    const sha = await seedBlob(LUNA, "#d10001");
    const res = await del(sha, token(LUNA, "delete"));
    expect(res.statusCode).toBe(401);
    expect(String(res.headers["x-reason"])).toMatch(/x tag/i);
    expect(await ownerRows(sha)).toHaveLength(1);
  });

  it("refuses a delete token whose x names a different blob (403), accepts the matching one (204)", async () => {
    const sha = await seedBlob(LUNA, "#d10002");
    const other = await seedBlob(LUNA, "#d10003");
    expect((await del(sha, token(LUNA, "delete", { x: [other] }))).statusCode).toBe(403);
    expect((await del(sha, token(LUNA, "delete", { x: [sha] }))).statusCode).toBe(204);
    expect(await ownerRows(sha)).toHaveLength(0);
  });

  it("the media helper's delete auth (x set) still works end to end", async () => {
    const sha = await seedBlob(MARCUS, "#d10004");
    expect((await del(sha, blossomAuth(MARCUS, "delete", { sha256: sha }))).statusCode).toBe(204);
  });
});

describe("write-token lifetime", () => {
  const now = () => Math.floor(Date.now() / 1000);

  it("refuses an upload token that would live longer than the cap, accepts one at the cap", async () => {
    const data = await png("#d20001");
    const sha = sha256Hex(data);
    const put = (authorization: string) =>
      server.inject({
        method: "PUT",
        url: "/upload",
        headers: { authorization, "content-type": "image/png", "x-sha-256": sha },
        payload: data,
      });
    const long = await put(token(LUNA, "upload", { x: [sha], expiration: now() + MAX_WRITE_TOKEN_LIFETIME_SEC + 60 }));
    expect(long.statusCode).toBe(401);
    expect(String(long.headers["x-reason"])).toMatch(/lifetime|long/i);

    // Back-dated: created long ago, expiring soon — still a long-lived token.
    const old = await put(
      token(LUNA, "upload", { x: [sha], createdAt: now() - 7 * 86_400, expiration: now() + 60 }),
    );
    expect(old.statusCode).toBe(401);

    const ok = await put(token(LUNA, "upload", { x: [sha], expiration: now() + MAX_WRITE_TOKEN_LIFETIME_SEC }));
    expect([200, 201]).toContain(ok.statusCode);
    created.add(sha);
  });

  it("refuses a long-lived delete token", async () => {
    const sha = await seedBlob(LUNA, "#d20002");
    const res = await del(sha, token(LUNA, "delete", { x: [sha], expiration: now() + 86_400 }));
    expect(res.statusCode).toBe(401);
    expect(await ownerRows(sha)).toHaveLength(1);
  });

  it("a list token may still be long-lived (read-only)", async () => {
    const res = await server.inject({
      method: "GET",
      url: `/list/${LUNA.pubkey}`,
      headers: { authorization: token(LUNA, "list", { expiration: now() + 86_400 }), "x-auth-pubkey": LUNA.pubkey },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe("token encoding", () => {
  it("takes the URL-safe base64 the spec asks for, and text that isn't ASCII", async () => {
    // Long enough that the standard alphabet would use + and /.
    const content = "Hochladen: Größe geprüft ✓ 🎵 ".repeat(8);
    for (const encoding of ["base64url", "base64"] as const) {
      const data = await png(encoding === "base64" ? "#d40001" : "#d40002");
      const sha = sha256Hex(data);
      const event = signedToken(LUNA, "upload", { x: [sha], content });
      const encoded = Buffer.from(JSON.stringify(event)).toString(encoding);
      const res = await server.inject({
        method: "PUT",
        url: "/upload",
        headers: { authorization: `Nostr ${encoded}`, "content-type": "image/png" },
        payload: data,
      });
      expect(res.statusCode, `${encoding}: ${String(res.headers["x-reason"])}`).toBeLessThan(300);
      created.add(sha);
    }
  });

  it("refuses a malformed token with 401, on every route that reads one", async () => {
    const good = signedToken(LUNA, "delete", { x: ["a".repeat(64)] });
    const exp = ["expiration", String(Math.floor(Date.now() / 1000) + 300)];
    const malformed: unknown[] = [
      null,
      [],
      "text",
      7,
      {},
      { ...good, tags: undefined },
      { ...good, tags: "t" },
      { ...good, tags: [null] },
      { ...good, tags: [["t", "delete"], exp, null] },
      { ...good, tags: [["t", "delete"], exp, ["x", 5]] },
      { ...good, pubkey: undefined },
      { ...good, pubkey: "00" },
      { ...good, created_at: undefined },
      { ...good, content: { a: 1 } },
      { ...good, sig: undefined },
      { ...good, sig: "zz" },
      { ...good, id: undefined },
    ];
    const headers = malformed.map((v) => `Nostr ${Buffer.from(JSON.stringify(v)).toString("base64")}`);
    for (const authorization of [...headers, "Nostr", "Nostr ", "Nostr %%%", "Nostr bm90IGpzb24="]) {
      for (const [method, url] of [
        ["DELETE", `/${"a".repeat(64)}`],
        ["PUT", "/upload"],
        ["HEAD", "/upload"],
        ["GET", `/list/${LUNA.pubkey}`],
      ] as const) {
        const res = await server.inject({ method, url, headers: { authorization } });
        expect(res.statusCode, `${method} ${url} ${authorization.slice(0, 60)}`).toBe(401);
      }
    }
  });
});

describe("HEAD /upload declared size", () => {
  const preflight = (size: string | undefined) =>
    server.inject({
      method: "HEAD",
      url: "/upload",
      headers: {
        authorization: token(LUNA, "upload", { x: ["b".repeat(64)] }),
        "x-sha-256": "b".repeat(64),
        ...(size === undefined ? {} : { "x-content-length": size }),
      },
    });

  it.each([
    [undefined, 411],
    ["", 400],
    ["0", 400],
    ["-5", 400],
    ["12abc", 400],
    ["abc", 400],
    ["1.5", 400],
    ["1e3", 400],
    ["0x10", 400],
    ["5, 6", 400],
    [String(config.maxBlobSize + 1), 413],
    ["9".repeat(400), 413],
    [String(config.maxBlobSize), 204],
    ["1000", 204],
  ])("%s → %i", async (size, status) => {
    expect((await preflight(size)).statusCode).toBe(status);
  });
});

describe("GET /list/:pubkey with a t=list token", () => {
  const list = (authorization: string, pubkey = LUNA.pubkey) =>
    server.inject({ method: "GET", url: `/list/${pubkey}`, headers: { authorization } });
  const here = [config.blossomServerNames[0]];

  it("lists the signer's own blobs", async () => {
    const sha = await seedBlob(LUNA, "#d50001");
    const res = await list(token(LUNA, "list", { server: here }));
    expect(res.statusCode).toBe(200);
    expect((res.json() as { sha256: string }[]).map((b) => b.sha256)).toEqual([sha]);
  });

  it("refuses a token that doesn't name this server, which another server could replay", async () => {
    await seedBlob(LUNA, "#d50002");
    const unscoped = await list(token(LUNA, "list"));
    expect(unscoped.statusCode).toBe(401);
    expect(String(unscoped.headers["x-reason"])).toMatch(/server tag/);
    expect((await list(token(LUNA, "list", { server: ["cdn.example.com"] }))).statusCode).toBe(403);
  });

  it("refuses somebody else's list, an expired token and a token for another action", async () => {
    expect((await list(token(MARCUS, "list", { server: here }))).statusCode).toBe(403);
    const past = Math.floor(Date.now() / 1000) - 5;
    expect((await list(token(LUNA, "list", { server: here, expiration: past }))).statusCode).toBe(401);
    for (const action of ["get", "upload", "delete"] as const) {
      expect((await list(token(LUNA, action, { server: here }))).statusCode, action).toBe(401);
    }
  });

  it("refuses a request without any proof", async () => {
    expect((await server.inject({ url: `/list/${LUNA.pubkey}` })).statusCode).toBe(401);
  });
});

describe("GET /list/:pubkey query validation", () => {
  const list = (qs: string) =>
    server.inject({ method: "GET", url: `/list/${LUNA.pubkey}${qs}`, headers: { "x-auth-pubkey": LUNA.pubkey } });

  it("400s a non-numeric or out-of-range limit / since", async () => {
    expect((await list("?limit=abc")).statusCode).toBe(400);
    expect((await list("?limit=0")).statusCode).toBe(400);
    expect((await list("?limit=501")).statusCode).toBe(400);
    expect((await list("?since=abc")).statusCode).toBe(400);
    expect((await list("?since=-1")).statusCode).toBe(400);
  });

  it("applies limit and since (regression)", async () => {
    await seedBlob(LUNA, "#d30001");
    await seedBlob(LUNA, "#d30002");
    await seedBlob(LUNA, "#d30003");
    expect((await list("?limit=2")).json()).toHaveLength(2);
    expect((await list("")).json()).toHaveLength(3);
    expect((await list("?since=1")).json()).toHaveLength(0);
  });
});
