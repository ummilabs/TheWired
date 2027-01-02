import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { blobs, heldFiles } from "../db/schema/blobs.js";
import { config } from "../config.js";

/**
 * Files kept as evidence when the post they came with is taken down
 * (app.held_files, migration 0074). They are served to nobody: serving a file
 * needs its app.blobs row, which goes with the takedown, and nothing serves the
 * `held` folder. `removeUnclaimed` (services/blobStore.ts) is the one place
 * that deletes a file's bytes, and it moves them here when there is a row.
 */
const BLOB_DIR = resolve(process.cwd(), config.blobDir);
const HELD_DIR = join(BLOB_DIR, "held");

export interface HoldReason {
  eventId: string;
  pubkey: string;
  reportId?: string;
  by: string;
}

/** Write down that these files are to be kept. Before anything deletes them. */
export async function holdFiles(shas: string[], why: HoldReason): Promise<void> {
  if (shas.length === 0) return;
  const known = await db.select().from(blobs).where(inArray(blobs.sha256, shas));
  await db
    .insert(heldFiles)
    .values(
      shas.map((sha256) => {
        const blob = known.find((b) => b.sha256 === sha256);
        return {
          sha256,
          eventId: why.eventId,
          pubkey: why.pubkey,
          reportId: why.reportId ?? null,
          type: blob?.type ?? null,
          size: blob?.size ?? null,
          uploadedAt: blob?.uploaded ?? null,
          heldBy: why.by,
        };
      }),
    )
    .onConflictDoNothing();
}

export async function isHeld(sha256: string, conn: Pick<typeof db, "select"> = db): Promise<boolean> {
  const [row] = await conn.select({ sha256: heldFiles.sha256 }).from(heldFiles).where(eq(heldFiles.sha256, sha256)).limit(1);
  return !!row;
}

/** Out of the folder files are served from. One that can't be moved stays
 *  where it is, unserved like the rest: never deleted instead. */
export async function setAside(sha256: string): Promise<void> {
  const from = join(BLOB_DIR, sha256);
  if (!existsSync(from)) return;
  try {
    await mkdir(HELD_DIR, { recursive: true, mode: 0o700 });
    await rename(from, join(HELD_DIR, sha256));
  } catch (err) {
    console.error(`[held] could not set ${sha256} aside, it stays in the blob folder:`, (err as Error).message);
  }
}

/** Where its bytes are, null when this server hasn't got them. */
function pathOf(sha256: string): string | null {
  return [join(HELD_DIR, sha256), join(BLOB_DIR, sha256)].find((p) => existsSync(p)) ?? null;
}

export async function listHeld(): Promise<Array<typeof heldFiles.$inferSelect & { path: string | null }>> {
  const rows = await db.select().from(heldFiles).orderBy(sql`held_at DESC, sha256`);
  return rows.map((row) => ({ ...row, path: pathOf(row.sha256) }));
}

/** Delete a held file for good. False when nothing by that name is held. */
export async function dropHeld(sha256: string): Promise<boolean> {
  const rows = await db.delete(heldFiles).where(eq(heldFiles.sha256, sha256)).returning({ sha256: heldFiles.sha256 });
  if (rows.length === 0) return false;
  await rm(join(HELD_DIR, sha256), { force: true });
  return true;
}
