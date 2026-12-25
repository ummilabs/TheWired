import { existsSync } from "fs";
import { mkdir, unlink } from "fs/promises";
import { join, resolve } from "path";
import type { Readable } from "stream";
import { eq, desc, sql, and, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { db } from "../db/connection.js";
import { musicUploads } from "../db/schema/music.js";
import { blobOwners } from "../db/schema/blobs.js";
import { nanoid } from "../lib/id.js";
import { config } from "../config.js";
import { enqueueTranscode } from "../lib/queue.js";
import { buildMusicSearchDoc, chipGenre, chipHashtags } from "../lib/musicSearchDoc.js";
import { escapeMsFilter } from "../lib/meiliFilter.js";
import { MS_LISTED_FILTER, isIndexableMusic, isListedPublicMusic } from "../lib/musicListing.js";
import { suspensionService } from "./suspensionService.js";
import type { Listed } from "./trendingLists.js";
import { clearBlobAccessCache } from "./blobAccess.js";
import { invalidateBlobScope } from "./blobReadAccess.js";
import { noteProtectedFile } from "./protectedMedia.js";
import { proposalService } from "./proposalService.js";
import { revisionService } from "./revisionService.js";
import { savedVersionService } from "./savedVersionService.js";
import { dropClaim, isDenylisted, lockBlob, removeUnclaimed, storeBlob, type Tx } from "./blobStore.js";
import { fileTypeFromFile } from "file-type";
import { audioTypeFromSniff, canonicalAudioType } from "../lib/audioMime.js";
import { probeDurationSec } from "../lib/transcode.js";
import { MAX_COVER_BYTES, ensureCoverVariants } from "../lib/coverVariants.js";
import { spoolUpload, type SpooledUpload } from "../lib/spoolUpload.js";

const BLOB_DIR = resolve(process.cwd(), config.blobDir);
const MAX_AUDIO_SIZE = config.maxBlobSize;
const MAX_COVER_SIZE = MAX_COVER_BYTES;

const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

/** A client-side upload problem. Carries the HTTP status + code the global
 *  error handler answers with (a plain Error would surface as a 500). */
export class UploadRejectedError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "UploadRejectedError";
  }
}

const removedByModeration = () =>
  new UploadRejectedError("This file was removed by moderation", 451, "BLOB_DENYLISTED");

/** Per-request limits the route resolved from the caller's upload quota. */
export interface UploadLimits {
  /** Bytes the caller may still upload today; the stream is cut when exceeded. */
  quotaRemaining?: number;
  /** Seconds until the quota resets — the 429's Retry-After. */
  quotaRetryAfter?: number;
}

/** The daily byte quota (lib/uploadGuard.ts) ran out mid-stream. */
export class UploadQuotaError extends UploadRejectedError {
  constructor(readonly retryAfter: number) {
    super("Daily upload quota exceeded", 429, "UPLOAD_QUOTA_EXCEEDED");
    this.name = "UploadQuotaError";
  }
}

/** The sha a stored file's URL ends in: `/<sha>`, or the older `/<sha>.<ext>`. */
const SHA_IN_URL = /\/([0-9a-f]{64})(?:\.[A-Za-z0-9]+)?(?:[?#].*)?$/;

/**
 * The files these events name, by sha, each with the image URLs that name it.
 * Audio is named by the `x` hash of its imeta tag or only by the hash in its
 * URL, as in a duplicated track.
 */
function storedFilesOf(events: { tags: string[][] }[]): Map<string, Set<string>> {
  const files = new Map<string, Set<string>>();
  const add = (sha: string | undefined, imageUrl?: string) => {
    if (!sha || !/^[0-9a-f]{64}$/.test(sha)) return;
    const urls = files.get(sha) ?? new Set();
    if (imageUrl) urls.add(imageUrl);
    files.set(sha, urls);
  };
  for (const [name, ...values] of events.flatMap((e) => e.tags)) {
    if (name === "imeta") {
      for (const field of values) {
        if (field.startsWith("x ")) add(field.slice(2));
        else if (field.startsWith("url ")) add(SHA_IN_URL.exec(field)?.[1]);
      }
    } else if ((name === "image" || name === "thumb") && values[0]) {
      add(SHA_IN_URL.exec(values[0])?.[1], values[0]);
    }
  }
  return files;
}

/** Which of these files does `pubkey` own or have an upload row for? Sorted. */
async function claimedFiles(pubkey: string, shas: string[], tx: Tx): Promise<string[]> {
  if (shas.length === 0) return [];
  const owned = await tx
    .select({ sha256: blobOwners.sha256 })
    .from(blobOwners)
    .where(and(eq(blobOwners.pubkey, pubkey), inArray(blobOwners.sha256, shas)));
  const uploaded = await tx
    .select({ sha256: musicUploads.sha256 })
    .from(musicUploads)
    .where(and(eq(musicUploads.pubkey, pubkey), inArray(musicUploads.sha256, shas)));
  return [...new Set([...owned, ...uploaded].map((r) => r.sha256))].sort();
}

/**
 * Does something else use a file of a release that its author deletes? The same
 * bytes are stored once, so a cover can also be their avatar, a picture in one
 * of their notes or a space's image, and another release can share the
 * recording. So any event of this account, or a space, that names the sha keeps
 * it, and so does anybody's event that shows one of these image URLs, like a
 * collaborator's track with the project cover.
 *
 * Not every use is on this server: the picture can be in the chat of a space
 * with its own relay, or in the draft of an article. But then it was uploaded
 * for that as well, and its owner row says so: the music routes write `neutral`
 * and nothing else. Rows from before the states were kept all say `public`,
 * though, so for the audio of a track from that time it means nothing.
 */
async function isStillUsed(pubkey: string, sha256: string, imageUrls: Set<string>, tx: Tx): Promise<boolean> {
  const mention = `%${sha256}%`;
  const uses = (await tx.execute(
    sql`SELECT 1 FROM app.blob_owners o
        WHERE o.sha256 = ${sha256} AND o.pubkey = ${pubkey} AND o.upload_state <> 'neutral'
          AND NOT EXISTS (
            SELECT 1 FROM app.music_uploads u, app.schema_migrations m
            WHERE u.sha256 = o.sha256 AND u.pubkey = o.pubkey
              AND m.filename = '0035_media_storage.sql' AND u.created_at < m.applied_at)
        UNION ALL
        SELECT 1 FROM relay.events
        WHERE pubkey = ${pubkey} AND (tags::text LIKE ${mention} OR content LIKE ${mention})
        UNION ALL
        SELECT 1 FROM app.spaces WHERE picture LIKE ${mention}
        UNION ALL
        SELECT 1 FROM app.onboarding_config WHERE welcome_image LIKE ${mention}
        LIMIT 1`,
  )) as unknown[];
  if (uses.length > 0) return true;
  for (const url of imageUrls) {
    const shown = (await tx.execute(
      sql`SELECT 1 FROM relay.events WHERE tags @> ${JSON.stringify([["image", url]])}::jsonb LIMIT 1`,
    )) as unknown[];
    if (shown.length > 0) return true;
  }
  return false;
}

async function ensureDir(dir: string) {
  await mkdir(dir, { recursive: true });
}

/** Take an upload's bytes into a temp file (we can't name it by its hash until
 *  we know it), within both the size limit and what is left of the quota. */
async function receive(
  body: Readable,
  limits: UploadLimits,
  maxBytes: number,
  tooLarge: string,
): Promise<SpooledUpload> {
  const limit = Math.min(maxBytes, limits.quotaRemaining ?? maxBytes);
  const upload = await spoolUpload(body, BLOB_DIR, limit);
  if (upload) return upload;
  throw limit === maxBytes
    ? new UploadRejectedError(tooLarge, 413, "FILE_TOO_LARGE")
    : new UploadQuotaError(limits.quotaRetryAfter ?? 60);
}

/** Whole seconds — `music_uploads.duration` is BIGINT, so a fractional value
 *  (a browser's 213.4 s) must be rounded before the insert, not after. */
function wholeSeconds(sec: number | null | undefined): number | undefined {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return undefined;
  return Math.max(1, Math.round(sec));
}

/**
 * Listed public releases straight from relay.events, newest first: the
 * fallback when the search engine is unreachable, so browse degrades to plain
 * recency instead of a 500. Same bar as the index's listed docs
 * (isListedPublicMusic): no visibility/h, not catalog:none, not a moved stub.
 * Genre/tag match case-insensitively, like the engine's filters.
 */
async function recentListedFromPostgres(
  kind: 31683 | 33123,
  params: { genre?: string; tag?: string; limit: number; offset: number },
): Promise<{ hits: { id: string; addressableId: string }[]; total: number }> {
  const where = [
    sql`kind = ${kind}`,
    sql`visibility IS NULL`,
    sql`h_tag IS NULL`,
    sql`NOT (tags @> '[["catalog","none"]]'::jsonb)`,
    sql`NOT jsonb_path_exists(tags, '$[*] ? (@[0] == "moved")')`,
  ];
  if (params.genre) {
    where.push(sql`EXISTS (SELECT 1 FROM jsonb_array_elements(tags) g
                           WHERE g->>0 = 'genre' AND lower(g->>1) = lower(${params.genre}))`);
  }
  if (params.tag) {
    where.push(sql`EXISTS (SELECT 1 FROM jsonb_array_elements(tags) t
                           WHERE t->>0 = 't' AND lower(t->>1) = lower(${params.tag}))`);
  }
  const rows = (await db.execute(
    sql`SELECT id, pubkey, d_tag, COUNT(*) OVER()::int AS total
        FROM relay.events
        WHERE ${sql.join(where, sql` AND `)}
        ORDER BY created_at DESC
        LIMIT ${params.limit} OFFSET ${params.offset}`,
  )) as unknown as { id: string; pubkey: string; d_tag: string | null; total: number }[];
  return {
    hits: rows.map((r) => ({ id: r.id, addressableId: `${kind}:${r.pubkey}:${r.d_tag ?? ""}` })),
    total: rows[0]?.total ?? 0,
  };
}

/** Plays of one track that count per listener and UTC day. */
export const MAX_DAILY_PLAYS_PER_TRACK = 10;
/** Plays of any track that count per listener and UTC day: about 24 hours of
 *  three-minute songs, so nobody who really listens reaches it. */
export const MAX_DAILY_PLAYS = 500;

/**
 * Does this play still count today? One hash per listener holds the plays
 * reported for each track and the total, and is gone at midnight UTC. A play
 * over a track's own ceiling is not charged to the total, so a song on repeat
 * does not use up the plays of the rest of the day.
 */
async function countsToday(redis: Redis, addressableId: string, pubkey: string): Promise<boolean> {
  const key = `plays_today:${pubkey}`;
  const midnight = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400;
  const charge = async (field: string): Promise<number> => {
    const [count] = await Promise.all([redis.hincrby(key, field, 1), redis.expireat(key, midnight)]);
    return count;
  };
  if ((await charge(addressableId)) > MAX_DAILY_PLAYS_PER_TRACK) return false;
  return (await charge("total")) <= MAX_DAILY_PLAYS;
}

type MusicIndex = "tracks" | "albums";

/**
 * Delete the docs in a music index that no longer stand for an indexable
 * event. Every candidate (a doc the rebuild didn't just write) is re-checked
 * against Postgres before it goes, so a release ingested while the rebuild was
 * scanning (indexed by ingest, missed by the scan) is never pruned.
 */
async function pruneMusicDocs(
  index: MusicIndex,
  keep: Set<string>,
  suspended: Set<string>,
): Promise<number> {
  const { getMeilisearchClient } = await import("../lib/meilisearch.js");
  const msIndex = getMeilisearchClient().index(index);
  const PAGE = 1000;

  const candidates: string[] = [];
  try {
    for (let offset = 0; ; offset += PAGE) {
      const page = await msIndex.getDocuments<{ id: string }>({ fields: ["id"], limit: PAGE, offset });
      for (const doc of page.results) if (!keep.has(doc.id)) candidates.push(doc.id);
      if (page.results.length < PAGE) break;
    }
  } catch (err) {
    // A fresh engine with no releases of this kind has no index yet: nothing to prune.
    if ((err as { cause?: { code?: string } }).cause?.code === "index_not_found") return 0;
    throw err;
  }

  const stale: string[] = [];
  for (let i = 0; i < candidates.length; i += PAGE) {
    const chunk = candidates.slice(i, i + PAGE);
    const live = (await db.execute(
      sql`SELECT id, pubkey, tags FROM relay.events
          WHERE id IN (${sql.join(chunk.map((id) => sql`${id}`), sql`, `)})`,
    )) as unknown as { id: string; pubkey: string; tags: string[][] }[];
    const backed = new Set(
      live.filter((r) => !suspended.has(r.pubkey) && isIndexableMusic(r.tags)).map((r) => r.id),
    );
    stale.push(...chunk.filter((id) => !backed.has(id)));
  }

  if (stale.length > 0) await msIndex.deleteDocuments(stale);
  return stale.length;
}

export const musicService = {
  async uploadAudio(
    file: { filename: string; mimetype: string; file: Readable },
    pubkey: string,
    clientDuration?: number,
    limits: UploadLimits = {},
  ) {
    // The declared type is only a cheap pre-check (a non-audio Content-Type
    // is refused before the body is read). The STORED type comes from the
    // bytes below; the declared one is otherwise ignored.
    if (!canonicalAudioType(file.mimetype)) {
      // Drain the part so the multipart parser can finish the request cleanly.
      file.file.resume();
      throw new UploadRejectedError(
        `Unsupported audio type: ${file.mimetype || "(none)"}`,
        400,
        "INVALID_AUDIO_TYPE",
      );
    }

    await ensureDir(BLOB_DIR);

    const upload = await receive(file.file, limits, MAX_AUDIO_SIZE, "File too large (max 100MB)");
    const { tempPath, sha256, size } = upload;
    const storagePath = join(BLOB_DIR, sha256);

    // The bytes decide the type. ffprobe/ffmpeg run on this file, and
    // libavformat would happily read a playlist or concat script as "audio"
    // that opens further files and URLs — so nothing that is not a known
    // audio container gets stored, probed or queued.
    const sniffed = await fileTypeFromFile(tempPath).catch(() => undefined);
    const mimeType = audioTypeFromSniff(sniffed?.mime);
    if (!mimeType) {
      await unlink(tempPath).catch(() => {});
      throw new UploadRejectedError(
        "File is not a supported audio container",
        415,
        "INVALID_AUDIO_CONTAINER",
      );
    }

    // Music owners are `neutral`: the music gate decides access, and an
    // existing public/scoped row is kept.
    if (!(await storeBlob(upload, mimeType, pubkey, { state: "neutral" }))) throw removedByModeration();
    const url = `${config.publicUrl}/${sha256}`;

    // Duration: ffprobe ground truth when it can read the file (mobile clients
    // send none — expo's native multipart carries no probed length), else the
    // client's claim. Stored and returned in whole seconds (BIGINT column).
    const duration = wholeSeconds((await probeDurationSec(storagePath, mimeType)) ?? clientDuration);

    // The same bytes may have been transcoded for an earlier upload. That
    // ladder serves this one too, so there is nothing left to queue.
    const [transcoded] = await db
      .select({
        transcodeStatus: musicUploads.transcodeStatus,
        hlsMasterPath: musicUploads.hlsMasterPath,
        loudnessI: musicUploads.loudnessI,
        loudnessTp: musicUploads.loudnessTp,
        transcodedAt: musicUploads.transcodedAt,
      })
      .from(musicUploads)
      .where(and(eq(musicUploads.sha256, sha256), eq(musicUploads.transcodeStatus, "ready")))
      .limit(1);
    const ladder =
      transcoded?.hlsMasterPath && existsSync(join(BLOB_DIR, transcoded.hlsMasterPath)) ? transcoded : undefined;

    // Insert into music_uploads for music-specific metadata
    const id = nanoid(16);
    const entry = {
      id,
      pubkey,
      originalFilename: file.filename,
      storagePath,
      url,
      sha256,
      mimeType,
      fileSize: size,
      duration: duration ?? null,
      ...ladder,
    };
    await db.insert(musicUploads).values(entry).catch(async (err) => {
      // The entry needs the file's row, and a removal can have taken that since.
      throw (await isDenylisted(sha256)) ? removedByModeration() : err;
    });

    if (config.transcodeEnqueue && !ladder) {
      try {
        await enqueueTranscode({ sha256, mimeType, storagePath });
      } catch (err) {
        console.warn("[transcode] enqueue failed:", (err as Error).message);
      }
    }

    return {
      url,
      sha256,
      size,
      mimeType,
      duration,
    };
  },

  async uploadCover(
    file: { filename: string; mimetype: string; file: Readable },
    pubkey: string,
    limits: UploadLimits = {},
  ) {
    if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      file.file.resume();
      throw new UploadRejectedError(
        `Unsupported image type: ${file.mimetype || "(none)"}`,
        400,
        "INVALID_IMAGE_TYPE",
      );
    }

    await ensureDir(BLOB_DIR);

    const upload = await receive(file.file, limits, MAX_COVER_SIZE, "Image too large (max 10MB)");
    const { tempPath, sha256, size } = upload;
    const storagePath = join(BLOB_DIR, sha256);

    // Stored (and served) as the image the bytes are, not the one declared.
    const sniffed = await fileTypeFromFile(tempPath).catch(() => undefined);
    const imageType = sniffed && ALLOWED_IMAGE_TYPES.has(sniffed.mime) ? sniffed.mime : null;
    if (!imageType) {
      await unlink(tempPath).catch(() => {});
      throw new UploadRejectedError("File is not a supported image", 415, "INVALID_IMAGE_CONTAINER");
    }

    // A `neutral` owner, as above.
    if (!(await storeBlob(upload, imageType, pubkey, { state: "neutral" }))) throw removedByModeration();
    const url = `${config.publicUrl}/${sha256}`;

    // Resized copies for `GET /<sha>?w=`; the original stays as uploaded. A
    // cover that gets none (a type we don't resize, a render that is refused
    // or fails) is still uploaded — sized requests fall back to the original.
    await ensureCoverVariants(sha256, storagePath, BLOB_DIR);

    return { url, sha256, size };
  },

  /**
   * Move the signer's ownership of `shas` to `to` (key rotation). Per sha:
   * the signer's blob_owners row becomes `to`'s (merged with a row `to`
   * already has: public > scoped > neutral), its blob_scopes and protected_media
   * rows move with it, and music_uploads rows the signer holds for that sha are
   * re-attributed.
   * Shas the signer does not own are skipped, so a replay changes nothing.
   */
  async transferBlobs(signer: string, to: string, shas: string[]): Promise<{ moved: string[]; skipped: string[] }> {
    const moved: string[] = [];
    await db.transaction(async (tx) => {
      const owned = await tx
        .select({ sha256: blobOwners.sha256, uploadState: blobOwners.uploadState })
        .from(blobOwners)
        .where(and(eq(blobOwners.pubkey, signer), inArray(blobOwners.sha256, shas)));
      const ownedState = new Map(owned.map((r) => [r.sha256, r.uploadState]));
      for (const sha of shas) {
        const state = ownedState.get(sha);
        if (!state) continue;
        await tx.execute(
          sql`INSERT INTO app.blob_owners AS o (sha256, pubkey, upload_state) VALUES (${sha}, ${to}, ${state})
              ON CONFLICT (sha256, pubkey) DO UPDATE SET upload_state = CASE
                WHEN 'public' IN (o.upload_state, EXCLUDED.upload_state) THEN 'public'
                WHEN 'scoped' IN (o.upload_state, EXCLUDED.upload_state) THEN 'scoped'
                ELSE 'neutral' END`,
        );
        await tx.execute(
          sql`INSERT INTO app.blob_scopes (sha256, space_id, pubkey, created_at)
              SELECT sha256, space_id, ${to}, created_at FROM app.blob_scopes
              WHERE sha256 = ${sha} AND pubkey = ${signer}
              ON CONFLICT DO NOTHING`,
        );
        await tx.execute(
          sql`INSERT INTO app.protected_media (sha256, pubkey, kind, d_tag)
              SELECT sha256, ${to}, kind, d_tag FROM app.protected_media
              WHERE sha256 = ${sha} AND pubkey = ${signer}
              ON CONFLICT DO NOTHING`,
        );
        await tx.delete(blobOwners).where(and(eq(blobOwners.sha256, sha), eq(blobOwners.pubkey, signer)));
        await tx
          .update(musicUploads)
          .set({ pubkey: to })
          .where(and(eq(musicUploads.sha256, sha), eq(musicUploads.pubkey, signer)));
        moved.push(sha);
      }
    });
    if (moved.length > 0) clearBlobAccessCache();
    for (const sha of moved) invalidateBlobScope(sha);
    return { moved, skipped: shas.filter((s) => !moved.includes(s)) };
  },

  /**
   * Full reindex: scan relay.events (Postgres) for all music events, upsert
   * them into the Meilisearch tracks/albums indexes, prune docs Postgres no
   * longer backs, and rebuild the Redis counts. The recovery path when
   * Meilisearch is out of sync with the relay DB, and it runs on every boot,
   * so it must never blank anything mid-rebuild: docs are upserted by event id
   * (no delete-all first) and the counts are swapped in one MULTI. The counts
   * come from Postgres alone, so they are rebuilt even when the engine is
   * unreachable; its error is rethrown afterwards.
   */
  async rebuildCounts() {
    const { getMeilisearchClient } = await import("../lib/meilisearch.js");
    const { getRedis } = await import("../lib/redis.js");
    const ms = getMeilisearchClient();
    const redis = getRedis();

    const genreCounts = new Map<string, number>();
    const tagCounts = new Map<string, number>();
    const eventIds: string[] = [];
    const BATCH = 200;
    const suspended = await suspensionService.suspendedSet();

    // Doc ids this rebuild wrote; anything else in an index is a prune candidate.
    const indexed: Record<MusicIndex, Set<string>> = { tracks: new Set(), albums: new Set() };
    let engineError: unknown = null;
    const upsert = async (index: MusicIndex, docs: ReturnType<typeof buildMusicSearchDoc>[]) => {
      for (const doc of docs) indexed[index].add(doc.id);
      if (docs.length === 0 || engineError) return;
      try {
        await ms.index(index).addDocuments(docs);
      } catch (err) {
        engineError = err;
      }
    };

    // --- Reindex tracks (kind:31683) from relay.events ---
    let lastId = "";
    while (true) {
      const rows = (await db.execute(
        sql`SELECT id, pubkey, kind, tags, content, created_at, sig
            FROM relay.events
            WHERE kind = 31683 AND id > ${lastId}
            ORDER BY id
            LIMIT ${BATCH}`,
      )) as unknown as { id: string; pubkey: string; kind: number; tags: string[][]; content: string; created_at: number; sig: string }[];

      if (rows.length === 0) break;

      const msDocs = [];
      for (const row of rows) {
        if (suspended.has(row.pubkey)) continue; // hidden while suspended
        const tags = row.tags;
        const genre = chipGenre(tags);
        const hashtags = chipHashtags(tags);

        // Index every public track (the doc carries `unlisted` so browse/search
        // can filter it while insights still enumerate it)...
        if (isIndexableMusic(tags)) {
          msDocs.push(
            buildMusicSearchDoc(
              { id: row.id, pubkey: row.pubkey, created_at: Number(row.created_at), tags },
              31683,
            ),
          );
        }
        // ...but only count LISTED tracks, so chip counts match what browse returns.
        if (isListedPublicMusic(tags)) {
          eventIds.push(row.id);
          if (genre) genreCounts.set(genre, (genreCounts.get(genre) ?? 0) + 1);
          for (const tag of hashtags) {
            tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
          }
        }
      }

      await upsert("tracks", msDocs);

      lastId = rows[rows.length - 1].id;
      if (rows.length < BATCH) break;
    }

    // --- Reindex albums (kind:33123) from relay.events ---
    lastId = "";
    while (true) {
      const rows = (await db.execute(
        sql`SELECT id, pubkey, kind, tags, content, created_at, sig
            FROM relay.events
            WHERE kind = 33123 AND id > ${lastId}
            ORDER BY id
            LIMIT ${BATCH}`,
      )) as unknown as { id: string; pubkey: string; kind: number; tags: string[][]; content: string; created_at: number; sig: string }[];

      if (rows.length === 0) break;

      const msDocs = [];
      for (const row of rows) {
        if (suspended.has(row.pubkey)) continue; // hidden while suspended
        const tags = row.tags;
        const genre = chipGenre(tags);
        const hashtags = chipHashtags(tags);

        // Only index and count public albums
        if (isIndexableMusic(tags)) {
          msDocs.push(
            buildMusicSearchDoc(
              { id: row.id, pubkey: row.pubkey, created_at: Number(row.created_at), tags },
              33123,
            ),
          );

          eventIds.push(row.id);
          if (genre) genreCounts.set(genre, (genreCounts.get(genre) ?? 0) + 1);
          for (const tag of hashtags) {
            tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
          }
        }
      }

      await upsert("albums", msDocs);

      lastId = rows[rows.length - 1].id;
      if (rows.length < BATCH) break;
    }

    // Swap the fresh counts in atomically: genre/tag chips never read empty.
    const tx = redis.multi();
    tx.del("music:genre_counts", "music:tag_counts", "music:counted_events");
    for (const [genre, count] of genreCounts) {
      tx.zadd("music:genre_counts", count, genre);
    }
    for (const [tag, count] of tagCounts) {
      tx.zadd("music:tag_counts", count, tag);
    }
    if (eventIds.length > 0) {
      tx.sadd("music:counted_events", ...eventIds);
    }
    await tx.exec();

    // Prune only after every upsert landed: a partial rebuild must not delete
    // docs it merely failed to rewrite.
    let pruned = 0;
    if (!engineError) {
      try {
        pruned += await pruneMusicDocs("tracks", indexed.tracks, suspended);
        pruned += await pruneMusicDocs("albums", indexed.albums, suspended);
      } catch (err) {
        engineError = err;
      }
    }
    if (engineError) throw engineError;

    return {
      genres: genreCounts.size,
      tags: tagCounts.size,
      tracksAndAlbums: eventIds.length,
      pruned,
    };
  },

  async getGenreCounts() {
    const { getRedis } = await import("../lib/redis.js");
    const redis = getRedis();
    const raw = await redis.zrevrange("music:genre_counts", 0, -1, "WITHSCORES");
    const genres: { genre: string; count: number }[] = [];
    for (let i = 0; i < raw.length; i += 2) {
      genres.push({ genre: raw[i], count: parseInt(raw[i + 1], 10) });
    }
    return genres;
  },

  async getPopularTags(limit = 20) {
    const { getRedis } = await import("../lib/redis.js");
    const redis = getRedis();
    const raw = await redis.zrevrange("music:tag_counts", 0, limit - 1, "WITHSCORES");
    const tags: { tag: string; count: number }[] = [];
    for (let i = 0; i < raw.length; i += 2) {
      tags.push({ tag: raw[i], count: parseInt(raw[i + 1], 10) });
    }
    return tags;
  },

  async browse(params: {
    genre?: string;
    tag?: string;
    sort?: "trending" | "recent" | "plays";
    limit?: number;
    offset?: number;
  }) {
    const { getMeilisearchClient } = await import("../lib/meilisearch.js");
    const { getRedis } = await import("../lib/redis.js");
    const ms = getMeilisearchClient();
    const redis = getRedis();
    const limit = params.limit ?? 20;
    const offset = params.offset ?? 0;

    let eventIds: string[] = [];
    let trending: Listed[] = [];
    let total = 0;

    if (params.sort === "plays") {
      // Sort by play count: get all matching event IDs from Meilisearch, then rank by Redis play_count
      const filters: string[] = [MS_LISTED_FILTER];
      if (params.genre) filters.push(`genre = "${escapeMsFilter(params.genre)}"`);
      if (params.tag) filters.push(`hashtags = "${escapeMsFilter(params.tag)}"`);

      // Extract both eventId and addressableId from hits
      let candidates: { eventId: string; addressableId: string }[];
      try {
        const results = await ms.index("tracks").search("", {
          filter: filters.join(" AND "),
          limit: 500, // fetch a large pool to sort by plays
        });
        candidates = results.hits.map((h: Record<string, unknown>) => ({
          eventId: h.id as string,
          addressableId: h.addressable_id as string,
        }));
        total = results.estimatedTotalHits ?? 0;
      } catch {
        // Engine down: rank the newest listed releases instead of failing.
        const pool = await recentListedFromPostgres(31683, { ...params, limit: 500, offset: 0 });
        candidates = pool.hits.map((h) => ({ eventId: h.id, addressableId: h.addressableId }));
        total = pool.total;
      }

      if (candidates.length > 0) {
        // Batch-fetch play counts from Redis keyed by addressableId
        const pipeline = redis.pipeline();
        for (const c of candidates) pipeline.get(`play_count:${c.addressableId}`);
        const counts = await pipeline.exec();

        const scored = candidates.map((c, i) => ({
          eventId: c.eventId,
          plays: parseInt((counts?.[i]?.[1] as string) ?? "0", 10),
        }));
        scored.sort((a, b) => b.plays - a.plays);
        eventIds = scored.slice(offset, offset + limit).map((s) => s.eventId);
      }
    } else if (params.sort === "trending") {
      const { TRENDING_TRACKS, readTrendingList, trendingTracksOf } = await import("./trendingLists.js");
      const list = params.genre ? trendingTracksOf(params.genre) : TRENDING_TRACKS;
      trending = await readTrendingList(list, offset, limit);
      eventIds = trending.map((t) => t.eventId);
      total = eventIds.length;
    } else {
      // Meilisearch filtered search — "recent" sort. `["catalog","none"]`
      // tracks are in the index (insights need them) but never in browse.
      const filters: string[] = [MS_LISTED_FILTER];
      if (params.genre) filters.push(`genre = "${escapeMsFilter(params.genre)}"`);
      if (params.tag) filters.push(`hashtags = "${escapeMsFilter(params.tag)}"`);

      try {
        const results = await ms.index("tracks").search("", {
          filter: filters.join(" AND "),
          sort: ["created_at:desc"],
          limit,
          offset,
        });
        eventIds = results.hits.map((h: Record<string, unknown>) => h.id as string);
        total = results.estimatedTotalHits ?? 0;
      } catch {
        // Engine down: recency needs no search engine, so serve it from Postgres.
        const recent = await recentListedFromPostgres(31683, { ...params, limit, offset });
        eventIds = recent.hits.map((h) => h.id);
        total = recent.total;
      }
    }

    if (eventIds.length === 0) {
      return { tracks: [], total: 0, engaged: 0 };
    }

    // Fetch full events from the relay DB so the client can render them
    const idPlaceholders = sql.join(eventIds.map((id) => sql`${id}`), sql`, `);
    const rows = (await db.execute(
      sql`SELECT id, pubkey, kind, tags, content, created_at, sig
          FROM relay.events
          WHERE id IN (${idPlaceholders})`,
    )) as unknown as {
      id: string;
      pubkey: string;
      kind: number;
      tags: string[][];
      content: string;
      created_at: number;
      sig: string;
    }[];

    // Normalize PG bigint → JS number for created_at, preserve order from Meilisearch/Redis
    const normalized = await suspensionService.withoutSuspended(
      rows.map((r) => ({ ...r, created_at: Number(r.created_at) })),
      (r) => r.pubkey,
    );
    const byId = new Map(normalized.map((r) => [r.id, r]));
    const events = eventIds.map((id) => byId.get(id)).filter(Boolean);

    // How many of a trending list are in it for more than being new; they come first.
    const engaged = trending.filter((t) => t.engaged && byId.has(t.eventId)).length;
    return { tracks: events, total, engaged };
  },

  async browseAlbums(params: {
    genre?: string;
    tag?: string;
    sort?: "trending" | "recent" | "plays";
    limit?: number;
    offset?: number;
  }) {
    const { getMeilisearchClient } = await import("../lib/meilisearch.js");
    const ms = getMeilisearchClient();
    const limit = params.limit ?? 20;
    const offset = params.offset ?? 0;

    let eventIds: string[] = [];
    let trending: Listed[] = [];
    let total = 0;

    if (params.sort === "trending") {
      const { TRENDING_ALBUMS, readTrendingList } = await import("./trendingLists.js");
      trending = await readTrendingList(TRENDING_ALBUMS, offset, limit);
      eventIds = trending.map((a) => a.eventId);
      total = eventIds.length;
    } else {
      const filters: string[] = [];
      if (params.genre) filters.push(`genre = "${escapeMsFilter(params.genre)}"`);
      if (params.tag) filters.push(`hashtags = "${escapeMsFilter(params.tag)}"`);

      try {
        const results = await ms.index("albums").search("", {
          filter: filters.length > 0 ? filters.join(" AND ") : undefined,
          sort: ["created_at:desc"],
          limit,
          offset,
        });
        eventIds = results.hits.map((h: Record<string, unknown>) => h.id as string);
        total = results.estimatedTotalHits ?? 0;
      } catch {
        // Engine down: same Postgres recency fallback as track browse.
        const recent = await recentListedFromPostgres(33123, { ...params, limit, offset });
        eventIds = recent.hits.map((h) => h.id);
        total = recent.total;
      }
    }

    if (eventIds.length === 0) {
      return { albums: [], total: 0, engaged: 0 };
    }

    const idPlaceholders = sql.join(eventIds.map((id) => sql`${id}`), sql`, `);
    const rows = (await db.execute(
      sql`SELECT id, pubkey, kind, tags, content, created_at, sig
          FROM relay.events
          WHERE id IN (${idPlaceholders})`,
    )) as unknown as {
      id: string;
      pubkey: string;
      kind: number;
      tags: string[][];
      content: string;
      created_at: number;
      sig: string;
    }[];

    const normalized = await suspensionService.withoutSuspended(
      rows.map((r) => ({ ...r, created_at: Number(r.created_at) })),
      (r) => r.pubkey,
    );
    const byId = new Map(normalized.map((r) => [r.id, r]));
    const events = eventIds.map((id) => byId.get(id)).filter(Boolean);

    const engaged = trending.filter((a) => a.engaged && byId.has(a.eventId)).length;
    return { albums: events, total, engaged };
  },

  /**
   * Count one play of a track the listener may hear (the route checks that).
   * False when it doesn't count: a second report within 30 seconds, or a
   * listener over a daily ceiling. The number feeds the trending list and the
   * artist's insights, so one account must not be able to run it up.
   */
  async recordPlay(addressableId: string, pubkey: string) {
    const { getRedis } = await import("../lib/redis.js");
    const redis = getRedis();

    // Dedup: 30s cooldown per pubkey per addressable event
    const dedupKey = `played:${pubkey}:${addressableId}`;
    const wasSet = await redis.set(dedupKey, "1", "EX", 30, "NX");
    if (!wasSet) return false;
    if (!(await countsToday(redis, addressableId, pubkey))) return false;

    const today = new Date().toISOString().split("T")[0];

    // Redis writes (fast path for trending)
    const redisPipeline = redis.pipeline();
    redisPipeline.incr(`play_count:${addressableId}`);
    redisPipeline.zadd(`listening_history:${pubkey}`, Math.floor(Date.now() / 1000), addressableId);
    redisPipeline.zremrangebyrank(`listening_history:${pubkey}`, 0, -501);
    await redisPipeline.exec();

    // PostgreSQL writes (durable persistence) — fire-and-forget
    db.execute(
      sql`INSERT INTO app.music_play_daily (addressable_id, date, play_count)
          VALUES (${addressableId}, ${today}::date, 1)
          ON CONFLICT (addressable_id, date)
          DO UPDATE SET play_count = app.music_play_daily.play_count + 1`,
    ).catch((err) => console.error("[music] Failed to persist daily play:", (err as Error).message));

    db.execute(
      sql`INSERT INTO app.music_play_listeners (addressable_id, pubkey)
          VALUES (${addressableId}, ${pubkey})
          ON CONFLICT (addressable_id, pubkey)
          DO UPDATE SET last_played_at = NOW(), play_count = app.music_play_listeners.play_count + 1`,
    ).catch((err) => console.error("[music] Failed to persist listener:", (err as Error).message));

    return true;
  },

  async getInsights(addressableId: string) {
    try {
    // Total plays from PostgreSQL
    const totalRows = (await db.execute(
      sql`SELECT COALESCE(SUM(play_count), 0)::int AS total
          FROM app.music_play_daily
          WHERE addressable_id = ${addressableId}`,
    )) as unknown as { total: number }[];
    const totalPlays = totalRows[0]?.total ?? 0;

    // Unique listeners from PostgreSQL
    const listenerRows = (await db.execute(
      sql`SELECT COUNT(*)::int AS count
          FROM app.music_play_listeners
          WHERE addressable_id = ${addressableId}`,
    )) as unknown as { count: number }[];
    const uniqueListeners = listenerRows[0]?.count ?? 0;

    // Daily plays for last 30 days from PostgreSQL
    const dailyRows = (await db.execute(
      sql`SELECT date::text, play_count
          FROM app.music_play_daily
          WHERE addressable_id = ${addressableId}
            AND date >= CURRENT_DATE - 30
          ORDER BY date`,
    )) as unknown as { date: string; play_count: number }[];

    // Fill in missing days with 0
    const dailyMap = new Map(dailyRows.map((r) => [r.date, r.play_count]));
    const dailyPlays: { date: string; count: number }[] = [];
    const now = new Date();
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split("T")[0];
      dailyPlays.push({ date: dateStr, count: dailyMap.get(dateStr) ?? 0 });
    }

    // Trend: compare last 7 days to previous 7 days
    const last7 = dailyPlays.slice(-7).reduce((s, d) => s + d.count, 0);
    const prev7 = dailyPlays.slice(-14, -7).reduce((s, d) => s + d.count, 0);
    const trend = last7 > prev7 * 1.1 ? "up" as const : last7 < prev7 * 0.9 ? "down" as const : "stable" as const;

    return { totalPlays, uniqueListeners, dailyPlays, trend };
    } catch (err) {
      console.error("[insights] getInsights failed:", (err as Error).message);
      throw err;
    }
  },

  async getArtistSummary(pubkey: string) {
    try {
      const { getMeilisearchClient } = await import("../lib/meilisearch.js");
      const ms = getMeilisearchClient();

      // Find all tracks by this pubkey from Meilisearch (for title/addressableId mapping)
      const results = await ms.index("tracks").search("", {
        filter: `pubkey = "${escapeMsFilter(pubkey)}"`,
        limit: 500,
      });
      if (results.hits.length === 0) {
        return { totalPlays: 0, totalListeners: 0, trackBreakdown: [], trackCount: 0 };
      }

      const trackMap = new Map<string, string>();
      for (const hit of results.hits) {
        trackMap.set(hit.addressable_id as string, hit.title as string);
      }
      const addrIds = [...trackMap.keys()];

      // Batch query: total plays per track from PostgreSQL
      const addrArray = sql`ARRAY[${sql.join(addrIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
      const playRows = (await db.execute(
        sql`SELECT addressable_id, COALESCE(SUM(play_count), 0)::int AS total
            FROM app.music_play_daily
            WHERE addressable_id = ANY(${addrArray})
            GROUP BY addressable_id`,
      )) as unknown as { addressable_id: string; total: number }[];
      const playsMap = new Map(playRows.map((r) => [r.addressable_id, r.total]));

      // Batch query: unique listeners per track from PostgreSQL
      const listenerRows = (await db.execute(
        sql`SELECT addressable_id, COUNT(*)::int AS count
            FROM app.music_play_listeners
            WHERE addressable_id = ANY(${addrArray})
            GROUP BY addressable_id`,
      )) as unknown as { addressable_id: string; count: number }[];
      const listenersMap = new Map(listenerRows.map((r) => [r.addressable_id, r.count]));

      let totalPlays = 0;
      let totalListeners = 0;
      const trackBreakdown: { addressableId: string; title: string; plays: number }[] = [];

      for (const [addrId, title] of trackMap) {
        const plays = playsMap.get(addrId) ?? 0;
        totalPlays += plays;
        totalListeners += listenersMap.get(addrId) ?? 0;
        trackBreakdown.push({ addressableId: addrId, title, plays });
      }

      trackBreakdown.sort((a, b) => b.plays - a.plays);

      return { totalPlays, totalListeners, trackBreakdown, trackCount: trackMap.size };
    } catch (err) {
      console.error("[insights] getArtistSummary failed:", (err as Error).message);
      throw err;
    }
  },

  /**
   * Drop what is stored under a release's address once the release is gone:
   * its plays and listeners, its old versions, the versions fans saved, and
   * the open requests to hear it. An address can be used again, and a new
   * release must inherit none of it.
   */
  async forgetRelease(addressableId: string): Promise<void> {
    const { getRedis } = await import("../lib/redis.js");
    const results = await Promise.allSettled([
      // `unique_listeners` is no longer written; older tracks still have one.
      getRedis().del(`play_count:${addressableId}`, `unique_listeners:${addressableId}`),
      db.execute(sql`DELETE FROM app.music_play_daily WHERE addressable_id = ${addressableId}`),
      db.execute(sql`DELETE FROM app.music_play_listeners WHERE addressable_id = ${addressableId}`),
      revisionService.deleteRevisions(addressableId),
      savedVersionService.releaseDeleted(addressableId),
      proposalService.releaseDeleted(addressableId),
    ]);
    for (const result of results) {
      if (result.status === "fulfilled") continue;
      console.error("[music] Failed to clear a deleted release's data:", (result.reason as Error).message);
    }
  },

  /**
   * Delete a release and everything the backend keeps for it, with its files.
   *
   * `own` is for the author who deletes it: a file that something else still
   * uses stays. `own.keep` names files they use where the server cannot see it
   * (a draft on their computer, an encrypted private release), and `own.files`
   * more files of this release, for one the server cannot read or never had.
   * What stays of a private or space release is closed to everyone else.
   *
   * An account's deletion takes a version dated up to `own.upTo`, and keeps the
   * files here: it goes through them all in a step of its own.
   *
   * Without `own` the files go whatever else names them: a moderator takes a
   * release down because of what is in them.
   *
   * Null when there was nothing to delete.
   */
  async deleteMusic(
    kind: number,
    pubkey: string,
    slug: string,
    own?: { keep?: string[] | "all"; files?: string[]; upTo?: number },
  ): Promise<{ wasPublic: boolean } | null> {
    const { getMeilisearchClient } = await import("../lib/meilisearch.js");
    const { getRedis } = await import("../lib/redis.js");

    const addressableId = `${kind}:${pubkey}:${slug}`;
    // The event is the only record of which files the release has, so it goes
    // together with the claims on them: a deletion that breaks off has done
    // nothing, and can be made again.
    const { deleted, versions, dropped } = await db.transaction(async (tx) => {
      const deleted = (await tx.execute(
        sql`DELETE FROM relay.events
            WHERE kind = ${kind} AND pubkey = ${pubkey} AND d_tag = ${slug}
              AND created_at <= COALESCE(${own?.upTo ?? null}::bigint, created_at)
            RETURNING id, tags, visibility IS NOT NULL OR h_tag IS NOT NULL AS protected`,
      )) as unknown as { id: string; tags: string[][]; protected: boolean }[];
      const versions = await revisionService.deleteRevisions(addressableId, own?.upTo, tx);

      const files = storedFilesOf(deleted);
      const closed = storedFilesOf(deleted.filter((e) => e.protected));
      for (const sha of own?.files ?? []) {
        files.set(sha, (files.get(sha) ?? new Set()).add(`${config.publicUrl}/${sha}`));
      }
      const dropped: string[] = [];
      for (const sha256 of await claimedFiles(pubkey, [...files.keys()], tx)) {
        await lockBlob(sha256, tx); // an upload that makes use of it now waits
        const stays =
          own &&
          (own.keep === "all" ||
            own.keep?.includes(sha256) ||
            (await isStillUsed(pubkey, sha256, files.get(sha256)!, tx)));
        if (!stays) {
          if (await dropClaim(sha256, pubkey, tx)) dropped.push(sha256);
        } else if (closed.has(sha256)) {
          await noteProtectedFile(sha256, { kind, pubkey, slug }, tx);
        }
      }
      return { deleted, versions, dropped };
    });
    // A newer version is at the address now, with everything kept for it.
    if (own?.upTo !== undefined && deleted.length === 0) return null;
    // Those the author names also when their claim is gone already: a first try
    // can have come as far as that.
    for (const sha256 of new Set([...dropped, ...(own?.files ?? [])])) await removeUnclaimed(sha256);
    await musicService.forgetRelease(addressableId);

    // Clean up Meilisearch and Redis for each deleted event
    const ms = getMeilisearchClient();
    const redis = getRedis();
    const indexName = kind === 31683 ? "tracks" : "albums";
    const docIds = deleted.map((r) => r.id);

    try {
      if (docIds.length > 0) await ms.index(indexName).deleteDocuments(docIds);
    } catch { /* doc may not exist */ }

    // Decrement genre/tag counts. A failure must not stop the clean-up below.
    try {
      for (const row of deleted) {
        const tags = row.tags;
        const genre = chipGenre(tags);
        const hashtags = chipHashtags(tags);
        // Only undo counts this event added (an unlisted or private one never did).
        if (!(await redis.srem("music:counted_events", row.id))) continue;
        if (genre) await redis.zincrby("music:genre_counts", -1, genre);
        for (const t of hashtags) await redis.zincrby("music:tag_counts", -1, t);
      }
      await redis.zremrangebyscore("music:genre_counts", "-inf", "0");
      await redis.zremrangebyscore("music:tag_counts", "-inf", "0");
    } catch (err) {
      console.error("[music] Failed to undo genre and tag counts:", (err as Error).message);
    }

    if (deleted.length + versions + dropped.length === 0) return null;
    // Only public versions are kept as revisions. A copy of one can still be on
    // other relays, also when the release has been private since.
    return { wasPublic: versions > 0 };
  },

  async listUploads(
    pubkey: string,
    opts?: { limit?: number; offset?: number },
  ) {
    const limit = opts?.limit ?? 50;
    const offset = opts?.offset ?? 0;

    const rows = await db
      .select()
      .from(musicUploads)
      .where(eq(musicUploads.pubkey, pubkey))
      .orderBy(desc(musicUploads.createdAt))
      .limit(limit)
      .offset(offset);

    return rows;
  },
};
