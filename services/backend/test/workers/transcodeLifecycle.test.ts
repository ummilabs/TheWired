/**
 * An audio file's HLS ladder from upload to delete and back: one ladder serves
 * every upload of the same bytes, a file that is deleted and uploaded again is
 * transcoded again, and no ladder outlives its audio.
 *
 * BullMQ is a fake that keeps the two rules these depend on: `add` ignores an
 * id the queue still remembers, and a running job cannot be removed. ffmpeg is
 * a stand-in that writes a master playlist.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";

const bull = vi.hoisted(() => {
  type Job = { data: { sha256: string; storagePath: string; mimeType: string }; state: "waiting" | "active" | "completed" };
  const jobs = new Map<string, Job>();
  class Queue {
    async add(_name: string, data: Job["data"], opts: { jobId: string }) {
      if (!jobs.has(opts.jobId)) jobs.set(opts.jobId, { data, state: "waiting" });
      return jobs.get(opts.jobId);
    }
    async remove(id: string) {
      if (jobs.get(id)?.state === "active") return 0;
      jobs.delete(id);
      return 1;
    }
    async close() {}
  }
  return { jobs, Queue };
});
vi.mock("bullmq", () => ({ Queue: bull.Queue, Worker: class {} }));

const ffmpeg = vi.hoisted(() => ({ whileRunning: async () => {} }));
vi.mock(import("../../src/lib/transcode.js"), async (original) => ({
  ...(await original()),
  transcodeAudio: async ({ sha256, blobDir }) => {
    await ffmpeg.whileRunning();
    await mkdir(join(blobDir, "hls", sha256), { recursive: true });
    await writeFile(join(blobDir, "hls", sha256, "master.m3u8"), "#EXTM3U\n");
    return { hlsRelPath: `hls/${sha256}/master.m3u8`, loudnessI: -14, loudnessTp: -1, durationSec: null };
  },
}));

import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { wavBytes } from "../helpers/audio.js";
import { blossomAuth, sha256Hex } from "../helpers/media.js";
import { LUNA, MARCUS, type TestUser } from "../helpers/testUsers.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { musicUploads } from "../../src/db/schema/music.js";
import { purgeAndDenylistBlobs } from "../../src/services/blobStore.js";
import { runTranscodeJob } from "../../src/workers/transcodeWorker.js";

const BLOB_DIR = resolve(process.cwd(), config.blobDir);
const audio = wavBytes("transcode-lifecycle");
const sha = sha256Hex(audio);
const ladder = join(BLOB_DIR, "hls", sha);

let server: FastifyInstance;

async function uploadAs(user: TestUser) {
  const boundary = "----lifecycle";
  const res = await server.inject({
    method: "POST",
    url: "/music/upload",
    headers: { "x-auth-pubkey": user.pubkey, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      audio,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
  expect(res.statusCode, res.payload).toBe(200);
}

const deleteAs = async (user: TestUser) => {
  const res = await server.inject({
    method: "DELETE",
    url: `/${sha}`,
    headers: { authorization: blossomAuth(user, "delete", { sha256: sha }) },
  });
  expect(res.statusCode, res.headers["x-reason"] as string).toBe(204);
};

/** What the worker does with the queued job, if there is one. */
async function work() {
  const job = bull.jobs.get(sha);
  if (job?.state !== "waiting") return false;
  job.state = "active";
  await runTranscodeJob(job.data);
  job.state = "completed";
  return true;
}

const statuses = async () =>
  (await db.select().from(musicUploads).where(eq(musicUploads.sha256, sha))).map((r) => r.transcodeStatus);
const master = async () => (await server.inject({ url: `/hls/${sha}/master.m3u8` })).statusCode;

beforeAll(async () => {
  config.transcodeEnqueue = true;
  server = await buildTestServer();
});

beforeEach(async () => {
  bull.jobs.clear();
  ffmpeg.whileRunning = async () => {};
  await rm(join(BLOB_DIR, sha), { force: true });
  await rm(ladder, { recursive: true, force: true });
});

afterAll(async () => {
  config.transcodeEnqueue = false;
  await rm(join(BLOB_DIR, sha), { force: true });
  await rm(ladder, { recursive: true, force: true });
  await closeTestServer();
});

describe("the ladder of an uploaded audio file", () => {
  it("serves a later upload of the same bytes at once, without another transcode", async () => {
    await uploadAs(LUNA);
    expect(await work()).toBe(true);
    expect(await master()).toBe(200);

    await uploadAs(MARCUS);
    expect(await statuses()).toEqual(["ready", "ready"]);
    expect(await work()).toBe(false);
    expect(await master()).toBe(200);

    // The first uploader leaves; the second keeps a playable upload.
    await deleteAs(LUNA);
    expect(await statuses()).toEqual(["ready"]);
    expect(await master()).toBe(200);
  });

  it("is made again when the file is deleted and uploaded again", async () => {
    await uploadAs(LUNA);
    await work();
    await deleteAs(LUNA);
    expect(existsSync(ladder)).toBe(false);

    await uploadAs(LUNA);
    expect(await statuses()).toEqual(["pending"]);
    expect(await work()).toBe(true);
    expect(await statuses()).toEqual(["ready"]);
    expect(await master()).toBe(200);
  });

  it("does not stay behind when the file is deleted while it is being made", async () => {
    await uploadAs(LUNA);
    ffmpeg.whileRunning = () => deleteAs(LUNA);
    await work();
    expect(await statuses()).toEqual([]);
    expect(existsSync(ladder)).toBe(false);
  });

  it("does not stay behind when a moderator removes the file while it is being made", async () => {
    await uploadAs(LUNA);
    ffmpeg.whileRunning = () => purgeAndDenylistBlobs([sha], null);
    expect(await work()).toBe(true);
    expect(await statuses()).toEqual([]);
    expect(await master()).toBe(404);
    expect(existsSync(ladder)).toBe(false);
  });

  it("is shared by an upload that arrives while it is being made", async () => {
    await uploadAs(LUNA);
    ffmpeg.whileRunning = () => uploadAs(MARCUS);
    await work();
    expect(await statuses()).toEqual(["ready", "ready"]);
  });
});
