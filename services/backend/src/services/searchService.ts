import { getMeilisearchClient } from "../lib/meilisearch.js";
import { escapeMsFilter, hasSearchWords } from "../lib/meiliFilter.js";
import { MS_LISTED_FILTER } from "../lib/musicListing.js";
import { newestPerAddress } from "../lib/musicSearchDoc.js";
import { eventsIndex, publicEventsById } from "./eventSearchIndex.js";
import type { PublicEvent } from "./publicEvents.js";
import { suspensionService } from "./suspensionService.js";
import { nip05CheckService } from "./nip05CheckService.js";
import type { Nip05State } from "../db/schema/nip05.js";

/** Most hits one post search looks at, and how many at a time after the first page. */
const MAX_HITS = 500;
const HITS_PER_PAGE = 200;

/** Sort fields a people query may order by. Allowlisted — never pass user input through. */
const PEOPLE_SORT_FIELDS = new Set(["note_count"]);

export interface PersonHit {
  pubkey: string;
  name?: string;
  display_name?: string;
  nip05?: string;
  about?: string;
  picture?: string;
  /** There is an address in the profile. Whether it is theirs: `nip05_state`. */
  has_nip05?: boolean;
  nip05_state?: Nip05State | null;
  note_count?: number;
}

/**
 * Validate a `field:direction` sort against the allowlist. Unknown fields are
 * dropped rather than rejected — Meilisearch 400s on a non-sortable attribute,
 * and a stale client shouldn't be able to break the browse list.
 */
function normalizePeopleSort(sort: string | undefined): string | undefined {
  if (!sort) return undefined;
  const [field, direction = "desc"] = sort.split(":");
  if (!PEOPLE_SORT_FIELDS.has(field)) return undefined;
  return `${field}:${direction === "asc" ? "asc" : "desc"}`;
}

export const searchService = {
  /**
   * Public posts whose text matches, best match first. The index only says
   * which events to look at: each one is read from the relay's table through
   * the public gate, so a replaced, deleted, expired, private or suspended
   * author's post is left out however long its document lingers, and one event
   * is one answer. Such documents take up hits, so twice as many are asked for
   * as are wanted, then further pages, up to a limit that keeps a search cheap.
   */
  async search(query: string, opts: { kinds?: readonly number[]; limit?: number }): Promise<PublicEvent[]> {
    if (!hasSearchWords(query)) return [];
    const limit = opts.limit ?? 20;
    const found = new Map<string, PublicEvent>();
    let looked = 0;
    while (found.size < limit && looked < MAX_HITS) {
      const size = Math.min(looked === 0 ? limit * 2 : HITS_PER_PAGE, MAX_HITS - looked);
      const { hits } = await eventsIndex().search(query, {
        offset: looked,
        limit: size,
        filter: opts.kinds ? `kind IN [${opts.kinds.join(", ")}]` : undefined,
        attributesToRetrieve: ["id", "event_id"],
      });
      const ids = [...new Set(hits.map((hit) => hit.event_id ?? hit.id))];
      const events = await publicEventsById(ids);
      for (const id of ids) {
        const event = events.get(id);
        if (event) found.set(id, event);
      }
      if (hits.length < size) break;
      looked += size;
    }
    return [...found.values()].slice(0, limit);
  },

  /**
   * People search AND people browse.
   *
   * The `q`-less form is the harder, more important one: it backs a default
   * "people worth following" list, so it must produce a *deliberate* ordering
   * rather than whatever the engine happens to return. With no query,
   * `note_count:desc` is applied by default; with a query, relevance leads and
   * an explicit `sort` still wins if given.
   */
  async searchPeople(opts: {
    q?: string;
    hasNip05?: boolean;
    sort?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ people: PersonHit[]; total: number }> {
    const client = getMeilisearchClient();
    const index = client.index("profiles");
    const limit = opts.limit ?? 30;
    const offset = opts.offset ?? 0;
    const query = opts.q?.trim() ?? "";

    const filters: string[] = [];
    if (opts.hasNip05 !== undefined) filters.push(`has_nip05 = ${opts.hasNip05}`);

    // Browsing (no q) always needs an ordering; searching keeps relevance first
    // unless the caller asked for something else.
    const sort = normalizePeopleSort(opts.sort) ?? (query === "" ? "note_count:desc" : undefined);

    const results = await index.search(query, {
      limit,
      offset,
      filter: filters.length > 0 ? filters.join(" AND ") : undefined,
      sort: sort ? [sort] : undefined,
    });

    const people = await suspensionService.withoutSuspended(results.hits as PersonHit[], (h) => h.pubkey);
    const states = await nip05CheckService.statesFor(people);
    return {
      people: people.map((p) => ({ ...p, nip05_state: states.get(p.pubkey)?.state ?? null })),
      // Hidden suspended accounts must not count toward the total either.
      total: Math.max(0, (results.estimatedTotalHits ?? results.hits.length) - (results.hits.length - people.length)),
    };
  },

  async searchMusic(
    query: string,
    opts?: { type?: "track" | "album"; limit?: number; genre?: string; hashtag?: string },
  ) {
    const client = getMeilisearchClient();
    const limit = opts?.limit ?? 20;
    const filters: string[] = [];
    if (opts?.genre) filters.push(`genre = "${escapeMsFilter(opts.genre)}"`);
    if (opts?.hashtag) filters.push(`hashtags = "${escapeMsFilter(opts.hashtag)}"`);
    const albumFilter = filters.length > 0 ? filters.join(" AND ") : undefined;
    // Tracks additionally drop `["catalog","none"]` clips: they are indexed
    // (insights) but never surfaced by search. Albums never carry the tag.
    const trackFilter = [MS_LISTED_FILTER, ...filters].join(" AND ");

    // One hit per release, even while the index still holds older versions.
    const visible = (hits: Record<string, unknown>[]) =>
      suspensionService.withoutSuspended(newestPerAddress(hits), (h) => h.pubkey as string | undefined);
    if (opts?.type === "track") {
      const results = await client.index("tracks").search(query, { limit, filter: trackFilter });
      return visible(results.hits);
    }
    if (opts?.type === "album") {
      const results = await client.index("albums").search(query, { limit, filter: albumFilter });
      return visible(results.hits);
    }

    // Search both
    const [tracks, albums] = await Promise.all([
      client.index("tracks").search(query, { limit: Math.ceil(limit / 2), filter: trackFilter }),
      client.index("albums").search(query, { limit: Math.floor(limit / 2), filter: albumFilter }),
    ]);
    return { tracks: await visible(tracks.hits), albums: await visible(albums.hits) };
  },
};
