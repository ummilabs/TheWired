/**
 * What the collector writes. One transaction per batch, and every statement can
 * run twice: after a crash the collector reads the same events again.
 */
import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/connection.js";
import type { ActName } from "../../lib/nostrFeed/acts.js";
import { COLLECT, FEED, STORE } from "../../lib/nostrFeed/params.js";

export interface PostRow {
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
  tags: string[][];
  sig: string;
  text_key: string | null;
  link_key: string | null;
  sensitive: boolean;
  expires_at: number | null;
  /** Read back after a break, and not as it was written: unix seconds of when
   *  the break began. */
  late?: number;
}

export interface ActRow {
  post_id: string;
  pubkey: string;
  act: ActName;
  event_id: string;
  created_at: number;
}

export interface Batch {
  posts: PostRow[];
  acts: ActRow[];
  /** One row per event that its author deleted. Without `forget` it is also
   *  remembered, for a copy that comes later. */
  deleted: { event_id: string; pubkey: string; forget?: boolean }[];
  vanished: { pubkey: string; until: number }[];
}

export const emptyBatch = (): Batch => ({ posts: [], acts: [], deleted: [], vanished: [] });
export const batchSize = (b: Batch) => b.posts.length + b.acts.length + b.deleted.length + b.vanished.length;

const rows = (values: unknown[], columns: string): SQL =>
  sql`jsonb_to_recordset(${JSON.stringify(values)}::jsonb) AS x(${sql.raw(columns)})`;

/** The last one with the same key: one statement may not write a row twice. */
function unique<T>(values: T[], key: (value: T) => string): T[] {
  return [...new Map(values.map((v) => [key(v), v])).values()];
}

/** SQL: the author of row `x` took this event back, or left. */
const gone = (id: string) => sql.raw(`
  EXISTS (SELECT 1 FROM app.nostr_feed_deleted d WHERE d.event_id = x.${id} AND d.pubkey = x.pubkey)
  OR EXISTS (SELECT 1 FROM app.nostr_feed_vanished v WHERE v.pubkey = x.pubkey AND x.created_at <= v.until)`);

export async function saveBatch(batch: Batch): Promise<void> {
  const posts = unique(batch.posts, (p) => p.id);
  const acts = unique(batch.acts, (a) => `${a.post_id} ${a.pubkey} ${a.act}`);
  const deleted = unique(batch.deleted, (d) => `${d.event_id} ${d.pubkey}`);
  const vanished = unique([...batch.vanished].sort((a, b) => a.until - b.until), (v) => v.pubkey);

  await db.transaction(async (tx) => {
    if (deleted.length > 0) {
      await tx.execute(sql`
        INSERT INTO app.nostr_feed_deleted (event_id, pubkey)
        SELECT event_id, pubkey FROM ${rows(deleted.filter((d) => !d.forget), "event_id text, pubkey text")}
        ON CONFLICT DO NOTHING`);
      await tx.execute(sql`
        DELETE FROM app.nostr_feed_posts p USING ${rows(deleted, "event_id text, pubkey text")}
        WHERE p.id = x.event_id AND p.pubkey = x.pubkey`);
      await tx.execute(sql`
        DELETE FROM app.nostr_feed_acts a USING ${rows(deleted, "event_id text, pubkey text")}
        WHERE a.event_id = x.event_id AND a.pubkey = x.pubkey`);
    }
    if (vanished.length > 0) {
      await tx.execute(sql`
        INSERT INTO app.nostr_feed_vanished (pubkey, until)
        SELECT pubkey, until FROM ${rows(vanished, "pubkey text, until bigint")}
        ON CONFLICT (pubkey) DO UPDATE SET until = GREATEST(app.nostr_feed_vanished.until, EXCLUDED.until)`);
      for (const table of ["posts", "acts", "follows"]) {
        await tx.execute(sql`
          DELETE FROM ${sql.raw(`app.nostr_feed_${table}`)} t USING ${rows(vanished, "pubkey text, until bigint")}
          WHERE t.pubkey = x.pubkey AND t.created_at <= x.until`);
      }
    }
    if (posts.length > 0) {
      await tx.execute(sql`
        INSERT INTO app.nostr_feed_posts
          (id, pubkey, created_at, content, tags, sig, text_key, link_key, sensitive, expires_at, stored_at)
        SELECT id, pubkey, created_at, content, tags, sig, text_key, link_key, sensitive, expires_at,
               -- The date a late one names can be made up. It is believed as far
               -- back as the break goes, so it is never before what came in live.
               CASE WHEN late IS NULL THEN NOW() ELSE LEAST(NOW(), to_timestamp(GREATEST(created_at, late))) END
        FROM ${rows(
          posts,
          `id text, pubkey text, created_at bigint, content text, tags jsonb, sig text, text_key text,
           link_key text, sensitive boolean, expires_at bigint, late bigint`,
        )}
        WHERE NOT (${gone("id")})
        ON CONFLICT (id) DO NOTHING`);
    }
    if (acts.length > 0) {
      await tx.execute(sql`
        INSERT INTO app.nostr_feed_acts (post_id, pubkey, act, event_id, created_at)
        SELECT post_id, pubkey, act, event_id, created_at
        FROM ${rows(acts, "post_id text, pubkey text, act text, event_id text, created_at bigint")}
        WHERE NOT (${gone("event_id")})
        ON CONFLICT DO NOTHING`);
    }
  });
}

/** SQLSTATE of a failed query, or the driver's own code. */
function errorCode(err: unknown): string {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (typeof e.code === "string") return e.code;
  }
  return "";
}

/** Did the database refuse the data itself? Then trying again changes nothing.
 *  Anything else (gone, full, restarting, a deadlock) passes. */
export const isBadData = (err: unknown): boolean => /^(?:22|23|54)[0-9A-Z]{3}$/.test(errorCode(err));

export async function readCursor(relay: string): Promise<number | null> {
  const found = (await db.execute(sql`SELECT since FROM app.nostr_feed_cursors WHERE relay = ${relay}`)) as unknown as
    { since: string }[];
  return found[0] ? Number(found[0].since) : null;
}

/** Up to when the one of these relays that was read furthest has been read. */
export async function newestCursor(relays: readonly string[]): Promise<number | null> {
  const [row] = (await db.execute(sql`
    SELECT MAX(since) AS since FROM app.nostr_feed_cursors
    WHERE relay IN (SELECT jsonb_array_elements_text(${JSON.stringify(relays)}::jsonb))`)) as unknown as { since: string | null }[];
  return row?.since == null ? null : Number(row.since);
}

/** Only ever forward. */
export async function saveCursor(relay: string, since: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO app.nostr_feed_cursors (relay, since) VALUES (${relay}, ${since})
    ON CONFLICT (relay) DO UPDATE SET since = GREATEST(app.nostr_feed_cursors.since, EXCLUDED.since)`);
}

/** Notes we do not have that several people did something with, those with the
 *  most people first. Each is tried a few times, ten minutes apart. */
export async function wantedPosts(minPeople: number, limit: number): Promise<string[]> {
  const found = (await db.execute(sql`
    SELECT a.post_id AS id FROM app.nostr_feed_acts a
    WHERE a.act <> 'report'
      AND NOT EXISTS (SELECT 1 FROM app.nostr_feed_posts p WHERE p.id = a.post_id)
      AND NOT EXISTS (SELECT 1 FROM app.nostr_feed_deleted d WHERE d.event_id = a.post_id)
      AND NOT EXISTS (
        SELECT 1 FROM app.nostr_feed_lookups l WHERE l.id = a.post_id
          AND (l.final OR l.tries >= ${COLLECT.lookups.tries} OR l.tried_at > NOW() - INTERVAL '10 minutes'))
    GROUP BY a.post_id HAVING COUNT(DISTINCT a.pubkey) >= ${minPeople}
    ORDER BY COUNT(DISTINCT a.pubkey) DESC, a.post_id LIMIT ${limit}`)) as unknown as { id: string }[];
  return found.map((r) => r.id);
}

/** What became of a lookup: `turnedDown` were found and are no posts for us. */
export async function recordLookups(asked: readonly string[], turnedDown: ReadonlySet<string>): Promise<void> {
  if (asked.length === 0) return;
  const values = [...new Set(asked)].map((id) => ({ id, final: turnedDown.has(id) }));
  await db.execute(sql`
    INSERT INTO app.nostr_feed_lookups (id, final)
    SELECT id, final FROM ${rows(values, "id text, final boolean")}
    WHERE NOT EXISTS (SELECT 1 FROM app.nostr_feed_posts p WHERE p.id = x.id)
    ON CONFLICT (id) DO UPDATE
      SET tries = app.nostr_feed_lookups.tries + 1, tried_at = NOW(),
          final = app.nostr_feed_lookups.final OR EXCLUDED.final`);
}

/** Authors we hold a note of and do not trust: their deletions count, too. */
export async function unknownAuthors(): Promise<string[]> {
  const found = (await db.execute(sql`
    SELECT DISTINCT pubkey FROM app.nostr_feed_posts p
    WHERE NOT EXISTS (SELECT 1 FROM app.nostr_feed_people w WHERE w.pubkey = p.pubkey)`)) as unknown as { pubkey: string }[];
  return found.map((r) => r.pubkey);
}

/**
 * Has what was collected used up its room? The size of the files is looked at
 * first, which costs nothing. They stay as big as they once were, with room in
 * them for new rows, so when they are big the rows are what counts.
 */
export async function isFull(wasFull = false, maxBytes: number = STORE.maxBytes): Promise<boolean> {
  const [files] = (await db.execute(sql`
    SELECT (pg_total_relation_size('app.nostr_feed_posts') + pg_total_relation_size('app.nostr_feed_acts')
            + pg_total_relation_size('app.nostr_feed_deleted'))::float8 AS bytes`)) as unknown as { bytes: number }[];
  if (files.bytes < maxBytes) return false;
  const [rows] = (await db.execute(sql`
    SELECT (SELECT COALESCE(SUM(pg_column_size(content) + pg_column_size(tags) + ${STORE.postRow}::int), 0) FROM app.nostr_feed_posts)::float8
         + (SELECT COUNT(*) FROM app.nostr_feed_acts)::float8 * ${STORE.actRow}::int
         + (SELECT COUNT(*) FROM app.nostr_feed_deleted)::float8 * ${STORE.deletedRow}::int AS bytes`)) as unknown as { bytes: number }[];
  return rows.bytes >= maxBytes * (wasFull ? STORE.resumeAt : 1);
}

/**
 * Delete what no list can need any more. Returns how many rows went. `off`:
 * nothing is collected any more, so who counted goes as well, in the end.
 */
export async function prune(now: number, { off = false } = {}): Promise<number> {
  const before = now - FEED.keepSec;
  const results = [
    await db.execute(sql`DELETE FROM app.nostr_feed_posts WHERE created_at < ${before} OR expires_at <= ${now}`),
    await db.execute(sql`DELETE FROM app.nostr_feed_acts WHERE created_at < ${before}`),
    await db.execute(sql`DELETE FROM app.nostr_feed_deleted WHERE deleted_at < to_timestamp(${before})`),
    await db.execute(sql`DELETE FROM app.nostr_feed_lookups WHERE tried_at < to_timestamp(${before})`),
    await db.execute(sql`DELETE FROM app.nostr_feed_builds WHERE built_at < to_timestamp(${now - 30 * 86_400})`),
    await db.execute(sql`DELETE FROM app.nostr_feed_model_days WHERE day < to_timestamp(${now - 90 * 86_400})::date`),
    // Lists nobody reads any more.
    await db.execute(sql`DELETE FROM app.nostr_feed_follows WHERE checked_at < to_timestamp(${now - 30 * 86_400})`),
    ...(off ? [await db.execute(sql`DELETE FROM app.nostr_feed_people WHERE ranked_at < to_timestamp(${now - 30 * 86_400})`)] : []),
  ];
  return results.reduce((sum, r) => sum + ((r as unknown as { count?: number }).count ?? 0), 0);
}
