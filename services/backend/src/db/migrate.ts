import { readdir, readFile } from "fs/promises";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import postgres from "postgres";
import { config } from "../config.js";
import { onnotice } from "./pgNotice.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "migrations");

/** Session advisory lock held for the whole run ("wired" in ASCII). Scoped to
 *  the database by Postgres. */
export const MIGRATION_LOCK_KEY = 0x7769726564;

const LOCK_POLL_MS = 500;
/** A slow migration in another process is normal; waiting forever is not. */
const LOCK_WAIT_MS = 10 * 60_000;

/**
 * A file with this line runs outside a transaction, for statements Postgres
 * refuses inside one (CREATE INDEX CONCURRENTLY, VACUUM). Such a file must be
 * ONE statement (several sent together are one implicit transaction). It can
 * stop half way: a concurrent index build that does leaves an INVALID index,
 * which IF NOT EXISTS then skips, so drop that index before starting again.
 */
export const NO_TRANSACTION_MARKER = /^--\s*migrate:no-transaction\s*$/m;

export interface MigrationOptions {
  /** Where the .sql files are (tests). */
  dir?: string;
  lockWaitMs?: number;
}

/**
 * Apply the pending files, in name order.
 *
 * One process at a time: a second backend starting meanwhile waits, then finds
 * them applied. Each file and its row in app.schema_migrations commit together,
 * so a file that fails leaves nothing behind and is tried again next time.
 */
export async function runMigrations(opts: MigrationOptions = {}) {
  const dir = opts.dir ?? MIGRATIONS_DIR;
  // One connection, never recycled: the lock belongs to the session.
  const sql = postgres(config.databaseUrl, { onnotice, max: 1, max_lifetime: null, connect_timeout: 10 });

  try {
    const lockPid = await takeMigrationLock(sql, opts.lockWaitMs ?? LOCK_WAIT_MS);

    // Ensure the app schema exists before anything else
    await sql`CREATE SCHEMA IF NOT EXISTS app`;

    // Create the tracking table inline (not as a migration file)
    await sql`
      CREATE TABLE IF NOT EXISTS app.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;

    // Get already-applied migrations (read under the lock)
    const applied = await sql<{ filename: string }[]>`
      SELECT filename FROM app.schema_migrations ORDER BY filename
    `;
    const appliedSet = new Set(applied.map((r) => r.filename));

    // Get all migration files
    const files = await readdir(dir);
    const sqlFiles = files.filter((f) => f.endsWith(".sql")).sort();

    let newCount = 0;

    for (const file of sqlFiles) {
      if (appliedSet.has(file)) {
        continue;
      }

      // The driver reconnects by itself after a dropped connection, and the
      // new session does not hold the lock.
      const [{ pid }] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      if (pid !== lockPid) throw new Error(`[migrations] lost the database connection before ${file}`);

      const content = await readFile(join(dir, file), "utf-8");
      try {
        if (NO_TRANSACTION_MARKER.test(content)) {
          await sql.unsafe(content);
          await sql`INSERT INTO app.schema_migrations (filename) VALUES (${file})`;
        } else {
          await sql.begin(async (tx) => {
            await tx.unsafe(content);
            await tx`INSERT INTO app.schema_migrations (filename) VALUES (${file})`;
          });
        }
      } catch (err) {
        throw Object.assign(new Error(`[migrations] ${file} failed: ${(err as Error).message}`), { cause: err });
      }
      console.log(`[migrations] Applied ${file}`);
      newCount++;
    }

    if (newCount === 0) {
      console.log(`[migrations] Up to date (${appliedSet.size} migrations already applied)`);
    } else {
      console.log(`[migrations] Applied ${newCount} new migration(s), ${appliedSet.size + newCount} total`);
    }
  } finally {
    // Ends the session, which releases the lock.
    await sql.end();
  }
}

/**
 * Take the lock and return the session's pid. Polls instead of waiting inside
 * pg_advisory_lock(): a blocked statement holds a snapshot, and CREATE INDEX
 * CONCURRENTLY in the process that has the lock waits for every older snapshot
 * to go, so the two would wait for each other.
 */
async function takeMigrationLock(sql: postgres.Sql, waitMs: number): Promise<number> {
  const deadline = Date.now() + waitMs;
  let announced = false;
  for (;;) {
    const [row] = await sql<{ locked: boolean; pid: number }[]>`
      SELECT pg_try_advisory_lock(${MIGRATION_LOCK_KEY}::bigint) AS locked, pg_backend_pid() AS pid
    `;
    if (row.locked) return row.pid;
    if (Date.now() >= deadline) {
      throw new Error("[migrations] another process has held the migration lock for too long");
    }
    if (!announced) {
      announced = true;
      console.log("[migrations] another process is migrating, waiting for it");
    }
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
}
