import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { getMeilisearchClient } from "../lib/meilisearch.js";
import { buildMusicSearchDoc } from "../lib/musicSearchDoc.js";
import { isIndexableMusic } from "../lib/musicListing.js";
import { escapeMsFilter } from "../lib/meiliFilter.js";
import { SEARCHABLE_KINDS } from "../lib/eventSearchDoc.js";
import type { ReportCategory } from "../db/schema/reports.js";

/**
 * Platform suspensions (`suspend_pubkey`, App Store 1.2) as the backend sees
 * them. The relay refuses a suspended account's writes on its own
 * (`relay.suspended_pubkeys`, relay migration 006) and serves what it posted
 * before only to itself; this module hides the account from API responses:
 * search, people, music browse, discovery, trending, profiles and share pages.
 * Events stay in relay.events, so lifting a suspension restores everything by
 * re-indexing. Copies on other relays are left out by the apps
 * (services/hiddenContent.ts).
 *
 * A row with `mode = 'shadowed'` (relay migration 008, `shadow_pubkey`) is
 * the softer tier: the relay keeps accepting the account's writes and serves
 * them only to the author, and this module hides it exactly like a
 * suspension. Every "is suspended" read here therefore means "suspended OR
 * shadowed"; `modeOf` tells them apart where it matters (the admin detail).
 *
 * Reads go through a short in-process cache so the hot paths never add a
 * query. A read that fails (logged) leaves what was read last in force and is
 * tried again shortly: this list is also what refuses a suspended account's
 * API writes, uploads and voice calls, so a database hiccup must not let
 * everyone back in for half a minute. Only before the first read has
 * succeeded does it fail OPEN to "nobody is suspended" — a missing relay table
 * during a deploy must not take search down.
 */

/** Reasons a suspended account isn't told. "other" says nothing. */
const UNSAID_REASONS: ReadonlySet<ReportCategory> = new Set(["child_safety", "illegal", "other"]);

export type SuspensionMode = "suspended" | "shadowed";

const CACHE_TTL_MS = 30_000;
/** How soon to ask again after a read that failed. */
const RETRY_MS = 5_000;
const REINDEX_LIMIT = 5000;
/** Events in memory, and on the way to the search engine, at a time: one can
 *  have 128 KB, and the search engine takes 100 MB at once. */
const REINDEX_BATCH = 200;

let cache: { modes: Map<string, SuspensionMode>; set: Set<string>; at: number } | null = null;
let warned = false;

/** The list as the relay's table has it; null when it couldn't be read. */
async function load(): Promise<Map<string, SuspensionMode> | null> {
  try {
    const rows = (await db.execute(
      sql`SELECT pubkey, mode FROM relay.suspended_pubkeys WHERE lifted_at IS NULL`,
    )) as unknown as Array<{ pubkey: string; mode: string | null }>;
    warned = false;
    return new Map(rows.map((r) => [r.pubkey, r.mode === "shadowed" ? "shadowed" : "suspended"]));
  } catch (err) {
    if (!warned) {
      console.warn("[suspensions] could not read relay.suspended_pubkeys:", (err as Error).message);
      warned = true;
    }
    return null;
  }
}

async function modes(): Promise<Map<string, SuspensionMode>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.modes;
  const m = await load();
  if (m) {
    cache = { modes: m, set: new Set(m.keys()), at: Date.now() };
  } else {
    const soon = Date.now() - CACHE_TTL_MS + RETRY_MS;
    if (cache) cache.at = soon;
    else cache = { modes: new Map(), set: new Set(), at: soon };
  }
  return cache.modes;
}

export const suspensionService = {
  /** Pubkeys hidden from the API right now — suspended or shadowed (cached ≤ 30 s). */
  async suspendedSet(): Promise<Set<string>> {
    await modes();
    return cache!.set;
  },

  /** Suspended or shadowed. */
  async isSuspended(pubkey: string): Promise<boolean> {
    return (await this.suspendedSet()).has(pubkey);
  },

  /** The active tier for `pubkey`, or null when it is neither. */
  async modeOf(pubkey: string): Promise<SuspensionMode | null> {
    return (await modes()).get(pubkey) ?? null;
  },

  /**
   * What a suspended account may know about it, null for anyone else. Never
   * that an account is shadowed: it gets the answer everybody gets. The reason
   * is the one the report gave, not the admin's note, and it is left out where
   * saying it could warn someone the police should hear of first.
   */
  async ownStanding(pubkey: string): Promise<{ since: string; reason?: ReportCategory } | null> {
    const [row] = (await db.execute(
      sql`SELECT s.suspended_at, r.category
          FROM relay.suspended_pubkeys s LEFT JOIN app.reports r ON r.id = s.report_id
          WHERE s.pubkey = ${pubkey} AND s.lifted_at IS NULL AND s.mode IS DISTINCT FROM 'shadowed'`,
    )) as unknown as Array<{ suspended_at: Date | string; category: ReportCategory | null }>;
    if (!row) return null;
    const reason = row.category && !UNSAID_REASONS.has(row.category) ? row.category : undefined;
    return { since: new Date(row.suspended_at).toISOString(), ...(reason ? { reason } : {}) };
  },

  /** Drop items authored by a suspended account. No query when nobody is. */
  async withoutSuspended<T>(items: T[], pubkeyOf: (item: T) => string | undefined | null): Promise<T[]> {
    if (items.length === 0) return items;
    const set = await this.suspendedSet();
    if (set.size === 0) return items;
    return items.filter((item) => {
      const pk = pubkeyOf(item);
      return !pk || !set.has(pk);
    });
  },

  /** Read the list anew at the next question (after a suspend / lift in this
   *  process). What was read last stays in force if that read fails. */
  invalidate(): void {
    if (cache) cache.at = 0;
  },

  /** Remove every search document authored by `pubkey` (suspension). */
  async purgeSearchDocs(pubkey: string): Promise<void> {
    const ms = getMeilisearchClient();
    const filter = `pubkey = "${escapeMsFilter(pubkey)}"`;
    for (const index of ["events", "tracks", "albums"]) {
      try {
        await ms.index(index).deleteDocuments({ filter });
      } catch (err) {
        console.error(`[suspensions] purge ${index} failed:`, (err as Error).message);
      }
    }
    try {
      await ms.index("profiles").deleteDocument(pubkey);
    } catch (err) {
      console.error("[suspensions] purge profile failed:", (err as Error).message);
    }
  },

  /** Part of `reindexSearchDocs`: these events, as far as they are public. */
  async reindexEvents(events: Array<{ id: string; kind: number }>): Promise<void> {
    const isPost = (e: { kind: number }) => SEARCHABLE_KINDS.includes(e.kind);
    // Loaded here because it goes by this module for who is suspended.
    const { indexStoredEvents } = await import("./eventSearchIndex.js");
    await indexStoredEvents(events.filter(isPost).map((e) => e.id));

    const music = events.filter((e) => !isPost(e));
    if (music.length === 0) return;
    const rows = (await db.execute(
      sql`SELECT id, pubkey, created_at, kind, tags, content
          FROM relay.events
          WHERE id IN (${sql.join(music.map((e) => sql`${e.id}`), sql`, `)})`,
    )) as unknown as Array<{
      id: string;
      pubkey: string;
      created_at: number;
      kind: number;
      tags: string[][];
      content: string;
    }>;
    const docs = (kind: 31683 | 33123) =>
      rows
        .filter((r) => r.kind === kind && isIndexableMusic(r.tags))
        .map((r) => buildMusicSearchDoc({ ...r, created_at: Number(r.created_at) }, kind));
    const [tracks, albums] = [docs(31683), docs(33123)];
    const ms = getMeilisearchClient();
    if (tracks.length) await ms.index("tracks").addDocuments(tracks);
    if (albums.length) await ms.index("albums").addDocuments(albums);
  },

  /** Put `pubkey`'s public content back in search: a suspension was lifted, or
   *  a purge took all of its documents. Throws when the search engine fails, so
   *  that a purge knows it is not through. */
  async reindexSearchDocs(pubkey: string): Promise<void> {
    const kinds = sql.join(SEARCHABLE_KINDS.map((k) => sql`${k}`), sql`, `);
    const found = (await db.execute(
      sql`SELECT id, kind
          FROM relay.events
          WHERE pubkey = ${pubkey} AND (kind IN (${kinds}) OR kind IN (31683, 33123))
          ORDER BY created_at DESC
          LIMIT ${REINDEX_LIMIT}`,
    )) as unknown as Array<{ id: string; kind: number }>;
    for (let i = 0; i < found.length; i += REINDEX_BATCH) {
      await this.reindexEvents(found.slice(i, i + REINDEX_BATCH));
    }

    const [profile] = (await db.execute(
      sql`SELECT name, display_name, about, nip05, picture FROM app.cached_profiles WHERE pubkey = ${pubkey}`,
    )) as unknown as Array<{
      name: string | null;
      display_name: string | null;
      about: string | null;
      nip05: string | null;
      picture: string | null;
    }>;
    if (profile) {
      await getMeilisearchClient().index("profiles").updateDocuments([
        {
          pubkey,
          name: profile.name,
          display_name: profile.display_name,
          about: profile.about,
          nip05: profile.nip05,
          picture: profile.picture,
          has_nip05: !!profile.nip05,
        },
      ]);
    }
  },
};
