/**
 * What `GET /feeds/nostr` answers from: the finished lists. Nothing is computed
 * for a reader, and what may be asked for (a list, a place in it) is small
 * enough that all of it is answered from memory: a list is read from the
 * database once in half a minute, however many people ask.
 */
import { sql } from "drizzle-orm";
import { db } from "../../db/connection.js";
import { NOTE } from "../../lib/nostrFeed/acts.js";
import type { FeedEvent } from "../../lib/nostrFeed/event.js";
import { SCHEDULE, type ListName } from "../../lib/nostrFeed/params.js";
import { createSingleFlight } from "../../lib/singleFlight.js";
import { suspensionService } from "../suspensionService.js";

export interface FeedItem {
  /** As its author signed it. The reader checks the signature. */
  event: FeedEvent;
  /** Says so itself (NIP-36), or was found to be. */
  sensitive: boolean;
}

interface LoadedList {
  id: string;
  builtAt: number;
  /** Null where a note is gone: places keep their number. */
  items: (FeedItem | null)[];
  loadedAt: number;
}

export interface FeedPage {
  builtAt: number;
  stale: boolean;
  items: FeedItem[];
  next: string | null;
}

export type FeedAnswer = FeedPage | "unavailable" | "gone";

const CACHE_MS = 30_000;
/** The newest of each list and a few that somebody is still paging. */
const MAX_CACHED = 12;
const cache = new Map<string, LoadedList>();
const reads = createSingleFlight<string>();
const latest = new Map<ListName, { id: string | null; at: number }>();
/** Counts how often all of this was forgotten. What a read that began before
 *  that brings is not kept, and nobody who asks later waits for it. */
let era = 0;

/** Tests, and after a note was taken down. */
export function forgetNostrFeed(): void {
  era += 1;
  cache.clear();
  latest.clear();
}

/** One note we hold, in a list or not. Not one that was taken down: the row
 *  stays, for a restore, but nobody is shown it. */
export async function getNostrFeedPost(id: string): Promise<FeedEvent | null> {
  const [row] = (await db.execute(sql`
    SELECT id, pubkey, created_at, content, tags, sig FROM app.nostr_feed_posts p WHERE id = ${id}
      AND NOT EXISTS (SELECT 1 FROM relay.tombstones t WHERE t.event_id = p.id AND t.restored_at IS NULL)`)) as unknown as
    (Omit<FeedEvent, "kind">)[];
  return row ? { ...row, created_at: Number(row.created_at), kind: NOTE } : null;
}

export interface NostrFeedStatus {
  mode: string;
  /** Written by the worker twice a minute; null = it never ran. */
  reportedAt: string | null;
  worker: unknown;
  lists: { name: string; builtAt: string; notes: number }[];
  modelToday: unknown;
}

/** For operators. */
export async function nostrFeedStatus(mode: string): Promise<NostrFeedStatus> {
  const [status] = (await db.execute(sql`SELECT updated_at, status FROM app.nostr_feed_status`)) as unknown as
    { updated_at: string | Date; status: unknown }[];
  const lists = (await db.execute(sql`
    SELECT DISTINCT ON (name) name, built_at, CARDINALITY(post_ids) AS notes FROM app.nostr_feed_lists
    ORDER BY name, built_at DESC`)) as unknown as { name: string; built_at: string | Date; notes: number }[];
  const [model] = (await db.execute(sql`
    SELECT requests, failures, posts, input_tokens::float8 AS "inputTokens", output_tokens::float8 AS "outputTokens",
           (micros / 1e6)::float8 AS usd
    FROM app.nostr_feed_model_days WHERE day = (NOW() AT TIME ZONE 'UTC')::date`)) as unknown as unknown[];
  return {
    mode,
    reportedAt: status ? new Date(status.updated_at).toISOString() : null,
    worker: status?.status ?? null,
    lists: lists.map((l) => ({ name: l.name, builtAt: new Date(l.built_at).toISOString(), notes: l.notes })),
    modelToday: model ?? null,
  };
}

async function load(id: string): Promise<LoadedList | null> {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.loadedAt < CACHE_MS) return hit;
  const began = era;
  return reads.run(`${began} list ${id}`, async () => {
    const [list] = (await db.execute(sql`
      SELECT EXTRACT(EPOCH FROM built_at)::bigint AS built_at FROM app.nostr_feed_lists WHERE id = ${id}`)) as unknown as
      { built_at: string }[];
    if (!list) return null;
    const now = Math.floor(Date.now() / 1000);
    const rows = (await db.execute(sql`
      SELECT w.n, p.id, p.pubkey, p.created_at, p.content, p.tags, p.sig,
             (p.sensitive OR COALESCE((p.labels->>'sensitive')::boolean, FALSE)) AS sensitive
      FROM app.nostr_feed_lists l
      CROSS JOIN LATERAL UNNEST(l.post_ids) WITH ORDINALITY AS w(id, n)
      LEFT JOIN app.nostr_feed_posts p ON p.id = w.id
        AND (p.expires_at IS NULL OR p.expires_at > ${now})
        AND NOT EXISTS (SELECT 1 FROM relay.tombstones t WHERE t.event_id = p.id AND t.restored_at IS NULL)
      WHERE l.id = ${id} ORDER BY w.n`)) as unknown as
      (Omit<FeedEvent, "kind" | "created_at"> & { id: string | null; created_at: string; sensitive: boolean })[];
    const suspended = await suspensionService.suspendedSet();
    const loaded: LoadedList = {
      id,
      builtAt: Number(list.built_at),
      loadedAt: Date.now(),
      items: rows.map((r) => r.id === null || suspended.has(r.pubkey) ? null : {
        event: {
          id: r.id, pubkey: r.pubkey, created_at: Number(r.created_at), kind: NOTE, tags: r.tags, content: r.content, sig: r.sig,
        },
        sensitive: r.sensitive,
      }),
    };
    if (began !== era) return loaded;
    cache.delete(id);
    cache.set(id, loaded);
    while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
    return loaded;
  });
}

async function latestId(name: ListName): Promise<string | null> {
  const hit = latest.get(name);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.id;
  const began = era;
  return reads.run(`${began} latest ${name}`, async () => {
    const [row] = (await db.execute(sql`
      SELECT id FROM app.nostr_feed_lists WHERE name = ${name} ORDER BY built_at DESC LIMIT 1`)) as unknown as { id: string }[];
    if (began === era) latest.set(name, { id: row?.id ?? null, at: Date.now() });
    return row?.id ?? null;
  });
}

/** `next` of an earlier page. */
export const CURSOR = /^([A-Za-z0-9_-]{6,40})\.(\d{1,4})$/;

/**
 * A page of a list. With a cursor it is the same list as before, whatever was
 * built since, so nothing is shown twice or skipped. "gone": that list is not
 * kept any more, and the reader starts again.
 */
export async function readNostrFeed(name: ListName, limit: number, cursor?: string): Promise<FeedAnswer> {
  const [, cursorId, from] = cursor?.match(CURSOR) ?? [];
  const id = cursorId ?? (await latestId(name));
  const list = id ? await load(id) : null;
  if (!list) return cursorId ? "gone" : "unavailable";
  const age = Date.now() / 1000 - list.builtAt;
  if (!cursorId && age > SCHEDULE.goneSec) return "unavailable";

  const items: FeedItem[] = [];
  let at = Number(from ?? 0);
  for (; at < list.items.length && items.length < limit; at++) {
    const item = list.items[at];
    if (item) items.push(item);
  }
  return {
    builtAt: list.builtAt,
    stale: age > SCHEDULE.staleSec,
    items,
    next: at < list.items.length ? `${list.id}.${at}` : null,
  };
}
