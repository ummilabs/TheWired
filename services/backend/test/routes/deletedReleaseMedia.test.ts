/**
 * The audio and covers of a private or space release once no release names them
 * any more: a deletion request (kind 5) took the event out, or a newer version
 * names other files. docs/MUSIC_VISIBILITY.md §Blob protection.
 *
 * Harness TRUNCATEs app.* between tests; relay.events and blob files persist,
 * so this file uses its own slug prefix and cleans up after itself.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { seedSpace, sha256Hex, upload } from "../helpers/media.js";
import {
  deleteRelayEventsBySlugPrefix,
  ensureRelayEventsTable,
  insertMusicEvent,
  insertRelayEvent,
} from "../helpers/relayEvents.js";
import { JAYDEE, LUNA, MARCUS, SAGE } from "../helpers/testUsers.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { blobOwners, blobs } from "../../src/db/schema/blobs.js";
import { musicUploads } from "../../src/db/schema/music.js";
import { nanoid } from "../../src/lib/id.js";
import { clearBlobAccessCache } from "../../src/services/blobAccess.js";
import { clearBlobReadAccessCaches } from "../../src/services/blobReadAccess.js";
import { recordBlobOwner } from "../../src/services/blobStore.js";
import { musicService } from "../../src/services/musicService.js";
import { recordProtectedMedia } from "../../src/services/protectedMedia.js";
import { processEvent, type IngestContext } from "../../src/workers/ingestHandlers.js";
import { recordNewReleases } from "../../src/workers/protectedMediaRecorder.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const BLOB_DIR = resolve(process.cwd(), config.blobDir);
const SLUG = "delrel";
const SPACE = "delrel-space";
const AUDIO_BYTES = Buffer.from("delrel audio");
const AUDIO = sha256Hex(AUDIO_BYTES);
const NEW_AUDIO = sha256Hex("delrel audio, second take");
const COVER = sha256Hex("delrel cover");

let server: FastifyInstance;
beforeAll(async () => {
  server = await buildTestServer();
  await ensureRelayEventsTable();
});
afterAll(async () => {
  await deleteRelayEventsBySlugPrefix(SLUG);
  for (const sha of [AUDIO, NEW_AUDIO, COVER]) {
    await rm(join(BLOB_DIR, sha), { force: true });
    await rm(join(BLOB_DIR, "hls", sha), { recursive: true, force: true });
  }
  await closeTestServer();
});
beforeEach(async () => {
  await deleteRelayEventsBySlugPrefix(SLUG);
  await seedSpace(SPACE, "platform", [LUNA.pubkey, MARCUS.pubkey]);
  await seedTrackFile(AUDIO);
  await seedCoverFile(COVER);
  expireCaches();
});

/** What a minute does to the gate's caches. */
function expireCaches() {
  clearBlobAccessCache();
  clearBlobReadAccessCaches();
}

/** As POST /music/upload leaves it: bytes, a neutral owner, the upload, an HLS ladder. */
async function seedTrackFile(sha: string, owner = LUNA.pubkey) {
  await mkdir(join(BLOB_DIR, "hls", sha, "128k"), { recursive: true });
  await writeFile(join(BLOB_DIR, sha), Buffer.alloc(64, 7));
  await writeFile(join(BLOB_DIR, "hls", sha, "128k", "seg_00000.m4s"), Buffer.alloc(8, 7));
  await db.insert(blobs).values({ sha256: sha, size: 64, type: "audio/mpeg", uploaded: 1 }).onConflictDoNothing();
  await db.insert(blobOwners).values({ sha256: sha, pubkey: owner, uploadState: "neutral" });
  await db.insert(musicUploads).values({
    id: nanoid(16), pubkey: owner, originalFilename: "a.mp3", storagePath: join(BLOB_DIR, sha),
    url: `${config.publicUrl}/${sha}`, sha256: sha, mimeType: "audio/mpeg", fileSize: 64,
  });
}

/** As POST /music/upload/cover leaves it. */
async function seedCoverFile(sha: string, owner = LUNA.pubkey) {
  await writeFile(join(BLOB_DIR, sha), Buffer.alloc(64, 3));
  await db.insert(blobs).values({ sha256: sha, size: 64, type: "image/png", uploaded: 1 }).onConflictDoNothing();
  await db.insert(blobOwners).values({ sha256: sha, pubkey: owner, uploadState: "neutral" });
}

const read = (path: string, viewer?: string) =>
  server.inject({ method: "GET", url: path, headers: viewer ? { "x-auth-pubkey": viewer } : {} });
const status = async (path: string, viewer?: string) => (await read(path, viewer)).statusCode;
const segment = `/hls/${AUDIO}/128k/seg_00000.m4s`;

const address = (slug: string) => `31683:${LUNA.pubkey}:${SLUG}-${slug}`;

/** A version of LUNA's track: private with SAGE as a collaborator, in SPACE, or
 *  public. As the relay stores it, one version per address. */
async function publish(slug: string, shape: "private" | "space" | "public", sha = AUDIO): Promise<string> {
  await take(slug);
  return insertMusicEvent({
    kind: 31683, pubkey: LUNA.pubkey, slug: `${SLUG}-${slug}`, imetaSha: sha,
    imageUrl: `${config.publicUrl}/${COVER}`,
    ...(shape === "private" ? { visibility: "private", pTags: [["p", SAGE.pubkey, "", "collaborator"]] } : {}),
    ...(shape === "space" ? { hTag: SPACE } : {}),
  });
}

/** The upload states came at this second. The files here are from second 1. */
const uploadStatesSince = (sec: number) =>
  db.execute(sql`INSERT INTO app.schema_migrations (filename, applied_at)
                 VALUES ('0035_media_storage.sql', to_timestamp(${sec}::bigint))`);

/** The desktop's private form: NIP-44 content, no file in the tags. */
async function publishEncrypted(slug: string, author = LUNA.pubkey) {
  await take(slug, author);
  await insertRelayEvent({
    id: sha256Hex(`${author} ${slug} encrypted`), pubkey: author, kind: 31683, created_at: 1,
    tags: [["d", `${SLUG}-${slug}`], ["title", "Private track"], ["visibility", "private"]],
    content: Buffer.concat([Buffer.from([2]), Buffer.alloc(200, 9)]).toString("base64"), sig: "0".repeat(128),
  });
}

/** Take the current version out of the relay's store. */
const take = (slug: string, author = LUNA.pubkey) =>
  db.execute(
    sql`DELETE FROM relay.events WHERE kind = 31683 AND pubkey = ${author} AND d_tag = ${`${SLUG}-${slug}`}`,
  );

/** A deletion request for LUNA's track, as our relay handles it: the row goes
 *  first, then the backend is sent the kind 5. */
async function deleteByRequest(slug: string, eventId: string) {
  await take(slug);
  await processEvent(
    finalizeEvent(
      { kind: 5, created_at: Math.floor(Date.now() / 1000), content: "", tags: [["e", eventId], ["a", address(slug)]] },
      LUNA.secretKey,
    ),
    own,
  );
  expireCaches();
}

/** The artist deletes the track on the server and still uses its audio elsewhere. */
async function deleteKeepingAudio(slug: string) {
  const res = await server.inject({
    method: "DELETE",
    url: `/music/track/${LUNA.pubkey}/${SLUG}-${slug}?keep=${AUDIO}`,
    headers: { "x-auth-pubkey": LUNA.pubkey },
  });
  expect(res.statusCode, res.payload).toBe(200);
  expireCaches();
}

describe("a private or space release that is deleted", () => {
  it.each([
    ["private", SAGE.pubkey],
    ["space", MARCUS.pubkey],
  ] as const)("a %s track leaves its audio and cover to their owner", async (shape, listener) => {
    const id = await publish(shape, shape);
    for (const path of [`/${AUDIO}`, segment, `/${COVER}`]) {
      expect(await status(path), `${path} while it is up`).toBe(404);
      expect(await status(path, listener), `${path} for its audience`).toBe(200);
    }
    await recordNewReleases();

    await deleteByRequest(shape, id);

    for (const path of [`/${AUDIO}`, segment, `/${COVER}`]) {
      expect(await status(path), `${path} once deleted`).toBe(404);
      expect(await status(path, listener), `${path} for its former audience`).toBe(404);
      const forOwner = await read(path, LUNA.pubkey);
      expect(forOwner.statusCode, `${path} for its owner`).toBe(200);
      expect(forOwner.headers["cache-control"]).toBe("private, max-age=86400");
    }
  });

  it.each([
    ["space", "after its files were noted", true],
    ["space", "within its first minute", false],
    ["private", "within its first minute", false],
  ] as const)("a file that the artist of a %s track keeps when they delete it %s is theirs alone", async (shape, _when, noted) => {
    const listener = shape === "space" ? MARCUS.pubkey : SAGE.pubkey;
    await publish("kept", shape);
    expect(await status(`/${AUDIO}`, listener)).toBe(200);
    if (noted) await recordNewReleases();

    await deleteKeepingAudio("kept");

    for (const path of [`/${AUDIO}`, segment]) {
      expect(await status(path), `${path} for anybody`).toBe(404);
      expect(await status(path, listener), `${path} for its former audience`).toBe(404);
      expect(await status(path, LUNA.pubkey), `${path} for its owner`).toBe(200);
    }
    // What is not kept goes with the release.
    expect(await status(`/${COVER}`, LUNA.pubkey)).toBe(404);
    expect(await db.select().from(blobs).where(eq(blobs.sha256, COVER))).toEqual([]);
  });

  it("a track its owner has also put up openly leaves its audio to the owner", async () => {
    await db.update(blobOwners).set({ uploadState: "public" }).where(eq(blobOwners.sha256, AUDIO));
    await publish("both", "private");
    await recordNewReleases();
    await take("both");
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(404);
    expect(await status(segment)).toBe(404);
    expect(await status(`/${AUDIO}`, LUNA.pubkey)).toBe(200);
  });

  it("a cover from before the upload states is left to its owner, whose row says `public` all the same", async () => {
    await uploadStatesSince(100);
    await db.update(blobOwners).set({ uploadState: "public" }).where(eq(blobOwners.sha256, COVER));
    await publish("early", "private");
    await recordNewReleases();
    await take("early");
    expireCaches();
    expect(await status(`/${COVER}`)).toBe(404);
    expect(await status(`/${COVER}`, LUNA.pubkey)).toBe(200);

    // Uploading it again says what it is now.
    await recordBlobOwner(COVER, LUNA.pubkey, { state: "public" });
    expect(await status(`/${COVER}`)).toBe(200);
  });

  it("nobody gets a token for its audio through a release of their own", async () => {
    await publish("source", "private");
    await recordNewReleases();
    await take("source");
    await insertMusicEvent({
      kind: 31683, pubkey: JAYDEE.pubkey, slug: `${SLUG}-other`, imetaSha: AUDIO,
      imageUrl: `${config.publicUrl}/${COVER}`, visibility: "private",
    });
    expireCaches();
    const res = await read(`/music/access/${JAYDEE.pubkey}/${SLUG}-other`, JAYDEE.pubkey);
    expect(res.statusCode).toBe(404);
    expect(res.payload).not.toContain("tk=");
  });

  it("the audio of an earlier version stays closed when a new take replaces it", async () => {
    await seedTrackFile(NEW_AUDIO);
    await publish("retake", "private");
    await recordNewReleases();
    await publish("retake", "private", NEW_AUDIO);
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(404);
    expect(await status(`/${AUDIO}`, LUNA.pubkey)).toBe(200);
    expect(await status(`/${NEW_AUDIO}`, SAGE.pubkey)).toBe(200);
  });

  it("the audio goes with its ownership to another key, and stays closed there", async () => {
    await publish("moving", "private");
    await recordNewReleases();
    await take("moving");
    await musicService.transferBlobs(LUNA.pubkey, MARCUS.pubkey, [AUDIO]);
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(404);
    expect(await status(`/${AUDIO}`, LUNA.pubkey)).toBe(404);
    expect(await status(`/${AUDIO}`, MARCUS.pubkey)).toBe(200);
  });

  it("the first pass after a start notes the releases that were already there", async () => {
    await publish("older", "space");
    await db.execute(
      sql`UPDATE relay.events SET first_seen = now() - interval '1 year' WHERE d_tag = ${`${SLUG}-older`}`,
    );
    await recordProtectedMedia();
    await take("older");
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(404);
  });

  it("one release with an endless name does not keep the others from being noted", async () => {
    await insertMusicEvent({
      kind: 31683, pubkey: LUNA.pubkey, slug: `${SLUG}-${randomBytes(1950).toString("base64url")}`,
      imetaSha: NEW_AUDIO, visibility: "private",
    });
    await seedTrackFile(NEW_AUDIO);
    await publish("short", "private");
    await recordNewReleases();
    await deleteRelayEventsBySlugPrefix(SLUG);
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(404);
    expect(await status(`/${NEW_AUDIO}`)).toBe(404);
  });
});

describe("what stays open", () => {
  it("the audio of a public track, and of one that was never published", async () => {
    await seedTrackFile(NEW_AUDIO);
    await publish("open", "public");
    await recordNewReleases();
    await take("open");
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(200);
    expect(await status(`/${NEW_AUDIO}`)).toBe(200);
  });

  it("a file that the artist of a public track keeps when they delete it", async () => {
    await publish("kept-open", "public");
    await deleteKeepingAudio("kept-open");
    expect(await status(`/${AUDIO}`)).toBe(200);
    expect(await status(segment)).toBe(200);
  });

  it("a track that is private no longer, for as long as it is up", async () => {
    await publish("opened", "private");
    await recordNewReleases();
    await publish("opened", "public");
    await recordNewReleases();
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(200);
  });

  it("a file its owner uploads again once the release is gone, but not while it is up", async () => {
    await publish("again", "private");
    await recordNewReleases();
    await recordBlobOwner(AUDIO, LUNA.pubkey, { state: "neutral" });
    await take("again");
    clearBlobReadAccessCaches();
    clearBlobAccessCache();
    expect(await status(`/${AUDIO}`)).toBe(404);

    // The gate has just been asked: the upload counts at once all the same.
    await recordBlobOwner(AUDIO, LUNA.pubkey, { state: "neutral" });
    expect(await status(`/${AUDIO}`)).toBe(200);
  });

  it("bytes that someone else put up for everyone", async () => {
    await publish("shared", "private");
    await recordNewReleases();
    const res = await upload(server, JAYDEE, AUDIO_BYTES, { mime: "audio/mpeg" });
    expect(res.statusCode).toBeLessThan(300);
    await take("shared");
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(200);
  });

  it("a picture its owner put up for everyone, once the upload states tell it from a cover", async () => {
    await uploadStatesSince(100);
    await db.update(blobOwners).set({ uploadState: "public" }).where(eq(blobOwners.sha256, COVER));
    await db.update(blobs).set({ uploaded: 200 }).where(eq(blobs.sha256, COVER));
    await publish("picture", "private");
    await recordNewReleases();
    await take("picture");
    expireCaches();
    expect(await status(`/${COVER}`)).toBe(200);
  });

  it("an old picture of someone else's that a private release used", async () => {
    await uploadStatesSince(100);
    await db.insert(blobOwners).values({ sha256: COVER, pubkey: JAYDEE.pubkey, uploadState: "public" });
    await publish("borrowed", "private");
    await recordNewReleases();
    await take("borrowed");
    expireCaches();
    expect(await status(`/${COVER}`)).toBe(200);
  });

  it("a track that became an encrypted one, which its listeners play by the plain URL", async () => {
    await publish("sealed", "space");
    await recordNewReleases();
    await publishEncrypted("sealed");
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(200);
    expect(await status(segment)).toBe(200);

    await take("sealed");
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(404);
  });

  it("the same bytes in someone else's encrypted track, but not for an owner's other tracks", async () => {
    await publish("mine", "private");
    await recordNewReleases();
    await take("mine");
    await publishEncrypted("unrelated");
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(404);

    await db.insert(blobOwners).values({ sha256: AUDIO, pubkey: JAYDEE.pubkey, uploadState: "neutral" });
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(404);
    await publishEncrypted("theirs", JAYDEE.pubkey);
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(200);
  });

  it("a track that moved to another key and left a stub", async () => {
    await publish("stub", "private");
    await recordNewReleases();
    await take("stub");
    await insertRelayEvent({
      id: sha256Hex("delrel stub"), pubkey: LUNA.pubkey, kind: 31683, created_at: 2,
      tags: [["d", `${SLUG}-stub`], ["title", "T"], ["moved", `31683:${MARCUS.pubkey}:${SLUG}-stub`]],
      content: "", sig: "0".repeat(128),
    });
    expireCaches();
    expect(await status(`/${AUDIO}`)).toBe(200);
  });
});
