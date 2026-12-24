/**
 * An upload that doesn't arrive whole leaves nothing behind, on the three
 * routes that take files. Bytes count toward the daily quota only when the
 * upload succeeds, so a file kept from one that broke off is disk space anyone
 * with a key could fill for free. And one that is refused half way gets its
 * answer. Over a real socket: `inject` can neither hang up nor be left hanging.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

/** The real limit is 100 MB. Set before the routes are loaded, which read it once. */
const MAX = await vi.hoisted(async () => {
  const { config } = await import("../../src/config.js");
  return ((config as { maxBlobSize: number }).maxBlobSize = 300_000);
});

import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA } from "../helpers/testUsers.js";
import { wavBytes } from "../helpers/audio.js";
import { blossomAuth, sha256Hex } from "../helpers/media.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { blobs } from "../../src/db/schema/blobs.js";
import { getRedis } from "../../src/lib/redis.js";
import { recordUploadBytes } from "../../src/lib/uploadGuard.js";

const BLOB_DIR = join(process.cwd(), config.blobDir);
const BOUNDARY = "----CutShort";

/** A WAV file of exactly `size` bytes. */
function wav(size: number): Buffer {
  const head = wavBytes("cut-short");
  return Buffer.concat([head, Buffer.alloc(size - head.length)]);
}

let server: FastifyInstance;
let port: number;
let before: string[];

beforeAll(async () => {
  server = await buildTestServer();
  await server.listen({ port: 0, host: "127.0.0.1" });
  port = (server.server.address() as AddressInfo).port;
});

afterAll(closeTestServer);

beforeEach(async () => {
  before = tempFiles();
  await (getRedis() as unknown as { flushall: () => Promise<unknown> }).flushall();
});

function tempFiles(): string[] {
  return existsSync(BLOB_DIR) ? readdirSync(BLOB_DIR).filter((f) => f.startsWith(".tmp_")) : [];
}

const added = () => tempFiles().filter((f) => !before.includes(f));

async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (done()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Still waiting for: ${what}`);
}

interface Route {
  method: string;
  path: string;
  headers: () => Record<string, string>;
  /** What goes around the file, on the multipart routes. */
  before?: string;
  after?: string;
}

const multipartRoute = (path: string, type: string): Route => ({
  method: "POST",
  path,
  headers: () => ({
    "x-auth-pubkey": LUNA.pubkey,
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
  }),
  before:
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="f"\r\n` +
    `Content-Type: ${type}\r\n\r\n`,
  after: `\r\n--${BOUNDARY}--\r\n`,
});

const PUT_UPLOAD: Route = {
  method: "PUT",
  path: "/upload",
  headers: () => ({ authorization: blossomAuth(LUNA, "upload"), "content-type": "video/mp4" }),
};
const MUSIC_UPLOAD = multipartRoute("/music/upload", "audio/wav");
const COVER_UPLOAD = multipartRoute("/music/upload/cover", "image/png");
const ROUTES = [PUT_UPLOAD, MUSIC_UPLOAD, COVER_UPLOAD].map((r) => [`${r.method} ${r.path}`, r] as const);

/** Start an upload of unknown length; the caller sends the body. */
function open(route: Route, headers: Record<string, string> = { "transfer-encoding": "chunked" }) {
  const req = request({
    host: "127.0.0.1",
    port,
    method: route.method,
    path: route.path,
    headers: { ...route.headers(), ...headers },
  });
  const answer = new Promise<{ status?: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    req.on("response", async (res) => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode, headers: res.headers, body });
    });
    req.on("error", reject);
  });
  answer.catch(() => {});
  return { req, answer };
}

/** Upload `file` whole, in pieces, and return the answer. */
async function send(route: Route, file: Buffer) {
  const { req, answer } = open(route);
  if (route.before) req.write(route.before);
  for (let i = 0; i < file.length; i += 50_000) req.write(file.subarray(i, i + 50_000));
  req.end(route.after);
  return answer;
}

describe.each(ROUTES)("%s", (_label, route) => {
  it("removes what it wrote when the client goes away", async () => {
    const { req } = open(route);
    if (route.before) req.write(route.before);
    req.write(Buffer.alloc(50_000, 1));
    await until("the upload to start", () => added().length === 1);
    req.destroy();
    await until("the temp file to go", () => added().length === 0);
  });

  it("answers 429 as soon as the day's quota runs out", async () => {
    await recordUploadBytes(LUNA.pubkey, config.uploadDailyBytes - 60_000);
    const { req, answer } = open(route);
    if (route.before) req.write(route.before);
    req.write(Buffer.alloc(200_000, 1));
    const res = await answer;
    expect(res.status).toBe(429);
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expect(added()).toEqual([]);
    req.destroy();
  });

  it("reads past the rest of a refused file, for a client that sends it all before it looks for an answer", async () => {
    await recordUploadBytes(LUNA.pubkey, config.uploadDailyBytes - 60_000);
    const { req, answer } = open(route);
    if (route.before) req.write(route.before);
    // More than the socket buffers of both ends hold together.
    req.write(Buffer.alloc(32 * 1024 * 1024, 1));
    let sent = false;
    req.end(route.after, () => (sent = true));
    await until("the client to get rid of its file", () => sent);
    expect((await answer).status).toBe(429);
  });
});

describe("a file over the size limit", () => {
  it("is refused by its declared length, before a byte of it is sent", async () => {
    const { req, answer } = open(PUT_UPLOAD, { "content-length": String(MAX + 1) });
    req.flushHeaders();
    const res = await answer;
    expect(res.status).toBe(413);
    expect(res.headers["x-reason"]).toBe("File too large");
    req.destroy();
  });

  it("is refused while it arrives when its length was not declared", async () => {
    const res = await send(PUT_UPLOAD, Buffer.alloc(MAX + 1, 1));
    expect(res.status).toBe(413);
    expect(added()).toEqual([]);
  });

  it("is refused as a track, not kept up to the limit", async () => {
    const res = await send(MUSIC_UPLOAD, wav(MAX + 1));
    expect(JSON.parse(res.body)).toMatchObject({ statusCode: 413, code: "FILE_TOO_LARGE" });
    expect(added()).toEqual([]);
    expect(await db.select().from(blobs)).toEqual([]);
  });

  it("is a file of one byte more than the limit: a track of exactly that size is taken whole", async () => {
    const track = wav(MAX);
    const res = await send(MUSIC_UPLOAD, track);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).data).toMatchObject({ sha256: sha256Hex(track), size: MAX });
    await unlink(join(BLOB_DIR, sha256Hex(track)));
  });
});
