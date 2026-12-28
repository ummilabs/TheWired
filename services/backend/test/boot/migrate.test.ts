/**
 * The migration runner: one process at a time, each file all or nothing.
 * Runs against files of its own in a temporary folder.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { MIGRATION_LOCK_KEY, NO_TRANSACTION_MARKER, runMigrations } from "../../src/db/migrate.js";
import { onnotice } from "../../src/db/pgNotice.js";

let dir: string;
let sql: postgres.Sql;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  dir = await mkdtemp(join(tmpdir(), "wired-migrations-"));
  sql = postgres(process.env.DATABASE_URL!, { onnotice, max: 2 });
});
afterEach(async () => {
  await sql`DROP TABLE IF EXISTS app.zz_migrate_test`;
  await sql`DELETE FROM app.schema_migrations WHERE filename LIKE 'zz_%'`;
  await sql.end();
  await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const file = (name: string, body: string) => writeFile(join(dir, name), body);
const applied = async () =>
  (await sql`SELECT filename FROM app.schema_migrations WHERE filename LIKE 'zz_%' ORDER BY filename`).map((r) => r.filename);
const tableExists = async () => (await sql`SELECT to_regclass('app.zz_migrate_test') AS t`)[0].t !== null;

describe("runMigrations", () => {
  it("applies a file once when two processes start together", async () => {
    // Fails if it runs twice, and leaves time for the other to be in the way.
    await file("zz_1.sql", "CREATE TABLE app.zz_migrate_test (n int); SELECT pg_sleep(0.3); INSERT INTO app.zz_migrate_test VALUES (1);");
    await Promise.all([runMigrations({ dir }), runMigrations({ dir })]);
    expect(await sql`SELECT n FROM app.zz_migrate_test`).toHaveLength(1);
    expect(await applied()).toEqual(["zz_1.sql"]);
  });

  it("leaves nothing of a file that fails, names it, and applies it once it is fixed", async () => {
    await file("zz_1.sql", "CREATE TABLE app.zz_migrate_test (n int); SELECT 1/0;");
    await file("zz_2.sql", "INSERT INTO app.zz_migrate_test VALUES (2);");
    await expect(runMigrations({ dir })).rejects.toThrow(/zz_1\.sql failed: division by zero/);
    expect(await tableExists()).toBe(false);
    expect(await applied()).toEqual([]);

    await file("zz_1.sql", "CREATE TABLE app.zz_migrate_test (n int);");
    await runMigrations({ dir });
    expect(await applied()).toEqual(["zz_1.sql", "zz_2.sql"]);
  });

  it("runs a marked file outside a transaction", async () => {
    await file("zz_1.sql", "CREATE TABLE app.zz_migrate_test (n int);");
    const index = "CREATE INDEX CONCURRENTLY zz_migrate_idx ON app.zz_migrate_test (n);";
    await file("zz_2.sql", index);
    await expect(runMigrations({ dir })).rejects.toThrow(/zz_2\.sql failed.*transaction block/);
    await file("zz_2.sql", `-- migrate:no-transaction\n${index}`);
    await runMigrations({ dir });
    expect(await applied()).toEqual(["zz_1.sql", "zz_2.sql"]);
  });

  it("a process waiting for the lock does not block a concurrent index build in the one that has it", async () => {
    await file("zz_1.sql", "CREATE TABLE app.zz_migrate_test (n int); SELECT pg_sleep(0.3);");
    await file("zz_2.sql", "-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY zz_migrate_idx ON app.zz_migrate_test (n);");
    await Promise.all([runMigrations({ dir }), runMigrations({ dir })]);
    expect(await applied()).toEqual(["zz_1.sql", "zz_2.sql"]);
  });

  it("gives up when the lock stays taken, and releases its own", async () => {
    const holder = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      await holder`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY}::bigint)`;
      await expect(runMigrations({ dir, lockWaitMs: 0 })).rejects.toThrow(/migration lock/);
    } finally {
      await holder.end();
    }
    await runMigrations({ dir, lockWaitMs: 2000 });
    await runMigrations({ dir, lockWaitMs: 2000 });
  });
});

const migrations = resolve(__dirname, "../../src/db/migrations");

describe("the migration files", () => {
  it("mark every file that cannot run in a transaction, and only single statements", async () => {
    let marked = 0;
    for (const name of (await readdir(migrations)).filter((f) => f.endsWith(".sql"))) {
      const text = await readFile(join(migrations, name), "utf-8");
      const statements = text.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
      const cannot = statements.some((s) => /\bCONCURRENTLY\b|^VACUUM\b/i.test(s));
      expect([name, NO_TRANSACTION_MARKER.test(text)]).toEqual([name, cannot]);
      if (cannot) {
        marked++;
        expect([name, statements.length]).toEqual([name, 1]);
      }
      // A file's own COMMIT would end the runner's transaction half way.
      expect([name, statements.filter((s) => /^(BEGIN|COMMIT|ROLLBACK)$/i.test(s))]).toEqual([name, []]);
    }
    expect(marked).toBeGreaterThan(0);
  });
});

describe("the key from an upload to its stored file", () => {
  const FILE = "0047_music_uploads_blob_fk.sql";
  const stored = "a".repeat(64);
  const gone = "b".repeat(64);

  const upload = (id: string, sha256: string) => sql`
    INSERT INTO app.music_uploads (id, pubkey, original_filename, storage_path, url, sha256, mime_type, file_size)
    VALUES (${id}, 'pk', 'a.mp3', '/x', 'http://x', ${sha256}, 'audio/mpeg', 1)`;
  const uploads = async () => (await sql`SELECT id FROM app.music_uploads ORDER BY id`).map((r) => r.id);

  /** A database that has run every file but this one. */
  async function beforeTheFile() {
    await sql`ALTER TABLE app.music_uploads DROP CONSTRAINT music_uploads_sha256_fkey`;
    for (const name of (await readdir(migrations)).filter((f) => f.endsWith(".sql") && f !== FILE)) {
      await sql`INSERT INTO app.schema_migrations (filename) VALUES (${name})`;
    }
  }

  it("is added to a database that still has upload rows without a file, which go", async () => {
    await beforeTheFile();
    await sql`INSERT INTO app.blobs (sha256, size, uploaded) VALUES (${stored}, 1, 1)`;
    await upload("kept", stored);
    await upload("kept-too", stored);
    await upload("file-gone", gone);
    await upload("no-hash", "");

    await runMigrations();
    expect(await uploads()).toEqual(["kept", "kept-too"]);
    await expect(upload("late", gone)).rejects.toThrow(/music_uploads_sha256_fkey/);
  });

  it("takes everyone's upload rows along with the file, and no others", async () => {
    const other = "c".repeat(64);
    await sql`INSERT INTO app.blobs (sha256, size, uploaded) VALUES (${stored}, 1, 1), (${other}, 1, 1)`;
    await upload("one", stored);
    await upload("two", stored);
    await upload("other", other);
    await sql`DELETE FROM app.blobs WHERE sha256 = ${stored}`;
    expect(await uploads()).toEqual(["other"]);
  });
});
