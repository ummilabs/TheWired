/**
 * Storing a file and giving it up, its owners' states, the moderation denylist
 * and the full purge of a blob (docs/MEDIA_STORAGE.md §3, §6). The read side is
 * services/blobReadAccess.ts.
 */
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { rename, rm, unlink } from "node:fs/promises";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { blobDenylist, blobOwners, blobs, blobScopes } from "../db/schema/blobs.js";
import { musicUploads } from "../db/schema/music.js";
import { config } from "../config.js";
import { removeCoverVariants } from "../lib/coverVariants.js";
import type { SpooledUpload } from "../lib/spoolUpload.js";
import { clearBlobAccessCache } from "./blobAccess.js";
import { invalidateBlobScope } from "./blobReadAccess.js";

const BLOB_DIR = resolve(process.cwd(), config.blobDir);

export type OwnerUpload =
  | { state: "public" }
  | { state: "scoped"; spaceId: string }
  | { state: "neutral" };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The same bytes are one file for everybody who uploads them, so storing it
 * and giving it up take turns. Otherwise an upload can find the file in place
 * just before its last owner's deletion removes it. `work` makes all its
 * queries with `tx`: waiting calls that need a second connection each could
 * use up the pool.
 */
function withBlobLock<T>(sha256: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${sha256}, 0))`);
    return work(tx);
  });
}

/**
 * Put an uploaded file in its place, with its row and its owner. `created` is
 * false when the same bytes were here before. The temp file is gone in any case.
 */
export async function storeBlob(
  { tempPath, sha256, size }: SpooledUpload,
  type: string | null,
  pubkey: string,
  upload: OwnerUpload,
): Promise<{ blob: typeof blobs.$inferSelect; created: boolean }> {
  try {
    const stored = await withBlobLock(sha256, async (tx) => {
      const uploaded = Math.floor(Date.now() / 1000);
      const [created] = await tx.insert(blobs).values({ sha256, size, type, uploaded }).onConflictDoNothing().returning();
      const [blob] = created ? [created] : await tx.select().from(blobs).where(eq(blobs.sha256, sha256));
      await recordBlobOwner(sha256, pubkey, upload, tx);
      // Last, so that a failed query leaves no file behind. A row can outlive
      // its file (a failed write, a manual clean-up): these bytes restore it.
      const path = join(BLOB_DIR, sha256);
      if (!existsSync(path)) await rename(tempPath, path);
      return { blob, created: !!created };
    });
    invalidateBlobScope(sha256);
    return stored;
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

/**
 * Record `pubkey` as an owner of `sha256` (the `app.blobs` row must exist).
 * `public` always wins; `scoped` upgrades a `neutral` row and adds the space;
 * `neutral` (the music routes) never changes an existing row.
 */
export async function recordBlobOwner(
  sha256: string,
  pubkey: string,
  upload: OwnerUpload,
  conn: Pick<typeof db, "transaction"> = db,
): Promise<void> {
  await conn.transaction(async (tx) => {
    if (upload.state === "public") {
      await tx.execute(
        sql`INSERT INTO app.blob_owners (sha256, pubkey, upload_state) VALUES (${sha256}, ${pubkey}, 'public')
            ON CONFLICT (sha256, pubkey) DO UPDATE SET upload_state = 'public'`,
      );
    } else if (upload.state === "scoped") {
      await tx.execute(
        sql`INSERT INTO app.blob_owners AS o (sha256, pubkey, upload_state) VALUES (${sha256}, ${pubkey}, 'scoped')
            ON CONFLICT (sha256, pubkey) DO UPDATE SET upload_state = 'scoped' WHERE o.upload_state = 'neutral'`,
      );
      await tx
        .insert(blobScopes)
        .values({ sha256, spaceId: upload.spaceId, pubkey, createdAt: Math.floor(Date.now() / 1000) })
        .onConflictDoNothing();
    } else {
      await tx.execute(
        sql`INSERT INTO app.blob_owners (sha256, pubkey, upload_state) VALUES (${sha256}, ${pubkey}, 'neutral')
            ON CONFLICT (sha256, pubkey) DO NOTHING`,
      );
    }
  });
  invalidateBlobScope(sha256);
}

/**
 * `pubkey` gives up a stored file. Its ownership goes (blob_scopes rows
 * cascade) and so do its upload rows, which have no such key and would keep
 * counting it as an owner in the read gate (services/blobAccess.ts). The bytes
 * go with the last owner. False when it had no claim on the file: then nothing
 * is removed, whoever else has one.
 */
export async function releaseBlob(sha256: string, pubkey: string): Promise<boolean> {
  const released = await withBlobLock(sha256, async (tx) => {
    const owned = await tx
      .delete(blobOwners)
      .where(and(eq(blobOwners.sha256, sha256), eq(blobOwners.pubkey, pubkey)))
      .returning({ sha256: blobOwners.sha256 });
    const uploaded = await tx
      .delete(musicUploads)
      .where(and(eq(musicUploads.sha256, sha256), eq(musicUploads.pubkey, pubkey)))
      .returning({ id: musicUploads.id });
    if (owned.length + uploaded.length === 0) return false;

    const [owner] = await tx
      .select({ pubkey: blobOwners.pubkey })
      .from(blobOwners)
      .where(eq(blobOwners.sha256, sha256))
      .limit(1);
    if (!owner) {
      await tx.delete(blobs).where(eq(blobs.sha256, sha256));
      await unlink(join(BLOB_DIR, sha256)).catch(() => {});
      // The ladder made from an audio upload is the same recording: without
      // this it keeps playing, and with no owner left the read gate would take
      // it for public.
      await rm(join(BLOB_DIR, "hls", sha256), { recursive: true, force: true }).catch(() => {});
      await removeCoverVariants(BLOB_DIR, sha256);
    }
    return true;
  });
  if (released) {
    invalidateBlobScope(sha256);
    clearBlobAccessCache();
  }
  return released;
}

/** Has a moderator removed this sha? */
export async function isDenylisted(sha256: string): Promise<boolean> {
  const [row] = await db
    .select({ sha256: blobDenylist.sha256 })
    .from(blobDenylist)
    .where(eq(blobDenylist.sha256, sha256))
    .limit(1);
  return !!row;
}

/** Delete `shas` everywhere (file, HLS ladder, cover variants, blob/owner/scope
 *  rows) and denylist them, so the same bytes can't be uploaded again. */
export async function purgeAndDenylistBlobs(shas: string[], reason: string | null): Promise<void> {
  if (shas.length === 0) return;
  const now = Math.floor(Date.now() / 1000);
  await db
    .insert(blobDenylist)
    .values(shas.map((sha256) => ({ sha256, reason, createdAt: now })))
    .onConflictDoNothing();
  for (const sha256 of shas) {
    await unlink(join(BLOB_DIR, sha256)).catch(() => {});
    await rm(join(BLOB_DIR, "hls", sha256), { recursive: true, force: true }).catch(() => {});
    await removeCoverVariants(BLOB_DIR, sha256);
    invalidateBlobScope(sha256);
  }
  await db.delete(blobs).where(inArray(blobs.sha256, shas));
  clearBlobAccessCache();
}
