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
import { invalidateBlobStatus } from "./blobAccess.js";
import { invalidateBlobScope } from "./blobReadAccess.js";
import { isHeld, setAside } from "./heldFiles.js";
import { forgetGoneReleases } from "./protectedMedia.js";

const BLOB_DIR = resolve(process.cwd(), config.blobDir);

export type OwnerUpload =
  | { state: "public" }
  | { state: "scoped"; spaceId: string }
  | { state: "neutral" };

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The same bytes are one file for everybody who uploads them, so storing it
 * and giving it up take turns: whoever has the lock has it until `tx` ends.
 * Otherwise an upload can find the file in place just before its last owner's
 * deletion removes it. Everything after it is queried with `tx`: waiting calls
 * that need a second connection each could use up the pool.
 */
export async function lockBlob(sha256: string, tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${sha256}, 0))`);
}

/**
 * Put an uploaded file in its place, with its row and its owner. `created` is
 * false when the same bytes were here before. Null, and nothing is stored, for
 * a file a moderator has removed: asked while the file is locked, because an
 * answer from before can be out of date by then. The temp file is gone in any case.
 */
export async function storeBlob(
  { tempPath, sha256, size }: SpooledUpload,
  type: string | null,
  pubkey: string,
  upload: OwnerUpload,
): Promise<{ blob: typeof blobs.$inferSelect; created: boolean } | null> {
  try {
    const stored = await db.transaction(async (tx) => {
      await lockBlob(sha256, tx);
      if (await isDenylisted(sha256, tx)) return null;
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
    invalidateBlobStatus(sha256);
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
    await forgetGoneReleases(sha256, pubkey, tx);
  });
  invalidateBlobScope(sha256);
  invalidateBlobStatus(sha256);
}

/** `pubkey` gives up a stored file: its claim goes, and the bytes with the last
 *  one. False when it had no claim: then nothing is removed. */
export async function releaseBlob(sha256: string, pubkey: string): Promise<boolean> {
  const released = await db.transaction((tx) => dropClaim(sha256, pubkey, tx));
  if (released) await removeUnclaimed(sha256);
  return released;
}

/**
 * The first half of releaseBlob, for a caller with more to do in the same
 * transaction; removeUnclaimed follows once that is committed. The ownership
 * goes (blob_scopes rows cascade) and so do the upload rows, which have no such
 * key and would keep counting `pubkey` as an owner in the read gate
 * (services/blobAccess.ts). With the last owner the file's own row goes.
 *
 * Several files in one transaction go in sorted order, or two such
 * transactions could each hold what the other waits for.
 */
export async function dropClaim(sha256: string, pubkey: string, tx: Tx): Promise<boolean> {
  await lockBlob(sha256, tx);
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
  if (!owner) await tx.delete(blobs).where(eq(blobs.sha256, sha256));
  return true;
}

/**
 * Remove the bytes of a file whose row is gone, with its cover sizes and the
 * stream made from it. One that is kept as evidence is set aside instead. Does nothing while the row is there, so it is safe to
 * call for any file, and again after a deletion that broke off.
 */
export async function removeUnclaimed(sha256: string): Promise<void> {
  invalidateBlobScope(sha256);
  invalidateBlobStatus(sha256);
  await db.transaction(async (tx) => {
    await lockBlob(sha256, tx);
    const [blob] = await tx.select({ sha256: blobs.sha256 }).from(blobs).where(eq(blobs.sha256, sha256));
    if (blob) return;
    if (await isHeld(sha256, tx)) await setAside(sha256);
    else await unlink(join(BLOB_DIR, sha256)).catch(() => {});
    await rm(join(BLOB_DIR, "hls", sha256), { recursive: true, force: true }).catch(() => {});
    await removeCoverVariants(BLOB_DIR, sha256);
  });
}

/** Has a moderator removed this sha? */
export async function isDenylisted(sha256: string, conn: Pick<typeof db, "select"> = db): Promise<boolean> {
  const [row] = await conn
    .select({ sha256: blobDenylist.sha256 })
    .from(blobDenylist)
    .where(eq(blobDenylist.sha256, sha256))
    .limit(1);
  return !!row;
}

/** Delete `shas` everywhere (file, HLS ladder, cover variants, blob, owner,
 *  scope and upload rows) and denylist them, so the same bytes can't be uploaded
 *  again. An upload of them that is under way is over first, and goes too, or
 *  finds them denylisted. */
export async function purgeAndDenylistBlobs(shas: string[], reason: string | null): Promise<void> {
  if (shas.length === 0) return;
  const createdAt = Math.floor(Date.now() / 1000);
  await db.transaction(async (tx) => {
    for (const sha256 of [...shas].sort()) await lockBlob(sha256, tx); // sorted: see dropClaim
    await tx
      .insert(blobDenylist)
      .values(shas.map((sha256) => ({ sha256, reason, createdAt })))
      .onConflictDoNothing();
    await tx.delete(blobs).where(inArray(blobs.sha256, shas));
  });
  for (const sha256 of shas) await removeUnclaimed(sha256);
}
