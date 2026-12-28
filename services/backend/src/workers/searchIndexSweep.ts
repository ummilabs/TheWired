/**
 * Once a day, hold the whole `events` search index against the relay's table:
 * take out documents whose event was replaced, deleted, expired or is not
 * public, and add public posts that have none.
 *
 * The live path does this for each event as it arrives. This is for what it
 * cannot do: a write the engine lost, a deletion that came while the engine was
 * away, a post that expired without an event to say so, and every document
 * written when articles were still keyed by event id. The first pass after an
 * update moves those over; nobody has to start it.
 *
 * Everything is decided from the two stores as they are, so a pass can stop at
 * any point (a restart, a failed task) and the next one starts from the top
 * without knowing about it. New documents are written, and applied, before the
 * ones they replace go: stopped in between, an article has two documents, which
 * search answers as one, never none.
 *
 * Every pass looks at all documents, but not at all posts: at the newest ones,
 * and at a part of the older ones, each time the next part further back.
 *
 * Small batches, each finished before the next is sent: the engine has little
 * memory, and merges whatever it finds waiting into one large job.
 */
import { sql } from "drizzle-orm";
import type { EnqueuedTaskPromise } from "meilisearch";
import { db } from "../db/connection.js";
import { SEARCHABLE_KINDS, searchAddressOf } from "../lib/eventSearchDoc.js";
import { recordJobFailure } from "../lib/metrics/index.js";
import { getRedis } from "../lib/redis.js";
import { startLockedInterval } from "../lib/workerLock.js";
import { eventsIndex, indexStoredEvents, publicEventsById, syncAddressDocs } from "../services/eventSearchIndex.js";
import { nowSeconds } from "../services/publicEvents.js";

const INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Not while the backend is still catching up with the relay after a start. */
const INITIAL_DELAY_MS = 10 * 60 * 1000;
/** How soon another pass may take over after a crash (renewed while running). */
const LOCK_TTL_MS = 10 * 60 * 1000;

/** Documents looked at per step. */
const PAGE = 200;
/** How many of the newest posts a pass finds a missing document for, and how
 *  many of the older ones. An index that lost its data has the newest posts
 *  back after one pass, and all of them after some days. */
const FILL_WINDOW = 50_000;
/** The post the last pass got back to, `<created_at>:<id>`. Without it, the
 *  older posts are gone through from the top again. */
const POSITION_KEY = "search:events:filled_back_to";
/** Rest between two steps, so searches and other jobs get their turn. */
const PAUSE_MS = 250;
const TASK_TIMEOUT_MS = 120_000;

/** Wait until the engine has done the work. Taken is not done: a task can still
 *  fail, and what comes after it may rely on it. */
async function applied(task: EnqueuedTaskPromise): Promise<void> {
  const done = await task.waitTask({ timeout: TASK_TIMEOUT_MS });
  if (done.status !== "succeeded") {
    throw new Error(`search task ${done.status}: ${done.error?.message ?? "no reason given"}`);
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

/** A place in the list of posts, newest first. */
interface Position {
  created_at: number;
  id: string;
}

/** The next posts that look public, newest first: from the top, or after one. */
async function searchablePosts(after: Position | null, limit: number): Promise<Position[]> {
  const kinds = sql.join(SEARCHABLE_KINDS.map((k) => sql`${k}`), sql`, `);
  const rows = (await db.execute(
    sql`SELECT id, created_at FROM relay.events
        WHERE kind IN (${kinds}) AND h_tag IS NULL AND visibility IS NULL
          AND (expires_at IS NULL OR expires_at > ${nowSeconds()})
          ${after ? sql`AND (created_at, id) < (${after.created_at}::bigint, ${after.id}::text)` : sql``}
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit}`,
  )) as unknown as { id: string; created_at: string }[];
  return rows.map((r) => ({ id: r.id, created_at: Number(r.created_at) }));
}

async function lastPosition(): Promise<Position | null> {
  const saved = await getRedis().get(POSITION_KEY).catch(() => null);
  const parts = saved?.match(/^(\d+):([0-9a-f]{64})$/);
  return parts ? { created_at: Number(parts[1]), id: parts[2] } : null;
}

/** Not saved is no harm: the next pass repeats a part. */
async function savePosition(position: Position | null): Promise<void> {
  const redis = getRedis();
  const saving = position
    ? redis.set(POSITION_KEY, `${position.created_at}:${position.id}`)
    : redis.del(POSITION_KEY);
  await saving.catch(() => undefined);
}

/** What a document says about itself. `event_id` is missing on the ones
 *  written before articles were keyed by address. */
interface HeldDoc {
  id: string;
  kind: number;
  event_id?: string;
  address?: string;
}

/** Bring one page of documents in line. Events that turn out to have a good
 *  document leave `missing`. Returns how many documents went. */
async function reviewPage(docs: HeldDoc[], missing: Set<string>): Promise<number> {
  const events = await publicEventsById(docs.map((doc) => doc.event_id ?? doc.id));
  const rewrite: string[] = [];
  const stale: string[] = [];
  const drop: string[] = [];
  for (const doc of docs) {
    const event = events.get(doc.event_id ?? doc.id);
    if (doc.event_id === undefined && doc.kind !== 1) {
      // The old shape. A note's is still right as it is.
      if (event) rewrite.push(event.id);
      if (!event || searchAddressOf(event) !== null) drop.push(doc.id);
    } else if (event) {
      missing.delete(event.id);
    } else if (doc.address) {
      stale.push(doc.address);
    } else {
      drop.push(doc.id);
    }
  }
  await indexStoredEvents(rewrite, applied);
  for (const id of rewrite) missing.delete(id);
  const { removed } = await syncAddressDocs(stale, applied);
  if (drop.length > 0) await applied(eventsIndex().deleteDocuments(drop));
  return drop.length + removed;
}

export interface SweepResult {
  checked: number;
  removed: number;
  added: number;
}

/**
 * One pass. Null when there was nothing to compare with: a table without a
 * single public post is an empty or a wrong database, and says nothing about
 * the documents.
 */
export async function sweepSearchIndex({
  signal,
  pauseMs = PAUSE_MS,
  fillWindow = FILL_WINDOW,
}: { signal?: AbortSignal; pauseMs?: number; fillWindow?: number } = {}): Promise<SweepResult | null> {
  const rest = () => new Promise((resolve) => setTimeout(resolve, pauseMs));
  const newest = await searchablePosts(null, fillWindow);
  if (newest.length === 0) return null;
  const older = await searchablePosts((await lastPosition()) ?? newest[newest.length - 1], fillWindow);
  const missing = new Set([...newest, ...older].map((post) => post.id));

  const result: SweepResult = { checked: 0, removed: 0, added: 0 };
  for (let offset = 0; !signal?.aborted; ) {
    const page = await eventsIndex().getDocuments<HeldDoc>({
      offset,
      limit: PAGE,
      fields: ["id", "kind", "event_id", "address"],
    });
    if (page.results.length === 0) break;
    const removed = await reviewPage(page.results, missing);
    result.checked += page.results.length;
    result.removed += removed;
    // The engine lists by position: what went makes room for what follows.
    offset += page.results.length - removed;
    await rest();
  }

  for (const batch of chunks([...missing], PAGE)) {
    if (signal?.aborted) break;
    result.added += await indexStoredEvents(batch, applied);
    await rest();
  }
  // Only what a whole pass has been through is behind us. At the end of the
  // table, the next pass starts over.
  if (!signal?.aborted) await savePosition(older.length === fillWindow ? older[fillWindow - 1] : null);
  return result;
}

export function startSearchIndexSweep(): { stop: () => void } {
  const stopping = new AbortController();
  const job = startLockedInterval({
    name: "searchIndexSweep",
    intervalMs: INTERVAL_MS,
    initialDelayMs: INITIAL_DELAY_MS,
    lockTtlMs: LOCK_TTL_MS,
    task: async () => {
      try {
        await sweepSearchIndex({ signal: stopping.signal });
      } catch (err) {
        // The next pass starts over, so nothing is half done.
        console.error("[search] sweep stopped:", (err as Error).message);
        recordJobFailure("searchIndexSweep");
      }
    },
  });
  return {
    stop: () => {
      stopping.abort();
      job.stop();
    },
  };
}
