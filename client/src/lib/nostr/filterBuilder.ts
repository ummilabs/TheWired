import type { NostrFilter } from "../../types/nostr";
import { EVENT_KINDS } from "../../types/nostr";
import type { ChannelRoute } from "../../types/space";

/** Build a Nostr filter for a channel within a group */
export function buildChannelFilter(
  route: ChannelRoute,
  groupId: string,
  opts?: {
    since?: number;
    until?: number;
    limit?: number;
    adminPubkeys?: string[];
  },
): NostrFilter {
  const filter: NostrFilter = {
    kinds: route.kinds,
    limit: opts?.limit ?? route.pageSize,
  };

  if (route.usesHTag) {
    filter["#h"] = [groupId];
  }

  if (route.adminOnly && opts?.adminPubkeys) {
    filter.authors = opts.adminPubkeys;
  }

  if (opts?.since) filter.since = opts.since;
  if (opts?.until) filter.until = opts.until;

  return filter;
}

/** Reactions fetched alongside a chat page. Several per message on a busy
 *  room, so the budget is a multiple of the message page size. */
export const CHAT_REACTION_PAGE_LIMIT = 300;

/**
 * Chat routes carry kind:7 so the `#h` subscription delivers everyone's
 * reactions — but a reaction must not eat into the message page: with one
 * `limit: 50` filter, three reactions per message would leave ~12 messages on
 * the first page. Split the reactions out into their own filter (same `#h`,
 * `since`/`until`, own limit). Filters without kind:7 pass through untouched.
 */
export function splitChatFilters(
  filter: NostrFilter,
  reactionLimit: number = CHAT_REACTION_PAGE_LIMIT,
): NostrFilter[] {
  const kinds = filter.kinds ?? [];
  if (!kinds.includes(EVENT_KINDS.REACTION) || kinds.length === 1) return [filter];
  const messages: NostrFilter = {
    ...filter,
    kinds: kinds.filter((k) => k !== EVENT_KINDS.REACTION),
  };
  const reactions: NostrFilter = { ...filter, kinds: [EVENT_KINDS.REACTION], limit: reactionLimit };
  return [messages, reactions];
}

/** Build a filter for fetching user metadata */
export function buildProfileFilter(pubkeys: string[]): NostrFilter {
  return { kinds: [0], authors: pubkeys };
}

/** Build a filter for user's relay list (kind:10002) */
export function buildRelayListFilter(pubkey: string): NostrFilter {
  return { kinds: [10002], authors: [pubkey] };
}

/** Build filters for user's follow list + mute list */
export function buildUserListsFilter(pubkey: string): NostrFilter {
  return { kinds: [3, 10000], authors: [pubkey] };
}

/** Build a filter for a user's text notes (kind:1) */
export function buildNotesFilter(
  pubkey: string,
  limit = 50,
): NostrFilter {
  return { kinds: [1], authors: [pubkey], limit };
}

/** Build a filter for a user's profile feed (notes + reposts) */
export function buildProfileFeedFilter(
  pubkey: string,
  limit = 50,
): NostrFilter {
  return { kinds: [1, 6], authors: [pubkey], limit };
}

/** Build a filter for a user's long-form articles (kind:30023) */
export function buildProfileArticlesFilter(
  pubkey: string,
  limit = 20,
): NostrFilter {
  return { kinds: [30023], authors: [pubkey], limit };
}

/** Build a filter for followers (kind:3 events that tag this pubkey) */
export function buildFollowersFilter(pubkey: string): NostrFilter {
  return { kinds: [3], "#p": [pubkey], limit: 500 };
}

/** Build a filter for a space feed channel (author-scoped) */
export function buildSpaceFeedFilter(
  memberPubkeys: string[],
  kinds: number[],
  limit: number,
): NostrFilter {
  return { authors: memberPubkeys, kinds, limit };
}

/**
 * Split an author list into multiple filters of at most `chunkSize` authors
 * each, copying the base filter fields into every chunk. Relays apply `limit`
 * per filter, so the first page may be slightly larger than one pageSize —
 * acceptable in exchange for not silently dropping authors past the cap.
 */
export function chunkAuthorsFilter(
  authors: string[],
  base: Omit<NostrFilter, "authors">,
  chunkSize = 500,
): NostrFilter[] {
  const filters: NostrFilter[] = [];
  for (let i = 0; i < authors.length; i += chunkSize) {
    filters.push({ ...base, authors: authors.slice(i, i + chunkSize) });
  }
  return filters;
}

/** Authors one REQ may carry. Our relay takes 2,000 values in a filter, but it
 *  also closes the socket on a frame over 128 KiB, and an author costs 67 bytes. */
export const MAX_AUTHORS_PER_REQ = 1_800;

/** Split a filter by its authors into as many REQs as a relay will accept, each
 *  a list of filters with at most `perFilter` authors. */
export function authorRequests(filter: NostrFilter, perFilter = MAX_AUTHORS_PER_REQ): NostrFilter[][] {
  const { authors = [], ...base } = filter;
  const filters = chunkAuthorsFilter(authors, base, perFilter);
  const perReq = Math.floor(MAX_AUTHORS_PER_REQ / perFilter);
  const requests: NostrFilter[][] = [];
  for (let i = 0; i < filters.length; i += perReq) requests.push(filters.slice(i, i + perReq));
  return requests;
}

/** Build a filter for fetching annotations on a track/album */
export function buildAnnotationFilter(
  targetRef: string,
  opts?: { limit?: number },
): NostrFilter {
  return {
    kinds: [EVENT_KINDS.MUSIC_TRACK_NOTES],
    "#a": [targetRef],
    limit: opts?.limit ?? 100,
  };
}

/** Build a filter for fetching a user's own annotations */
export function buildUserAnnotationsFilter(
  pubkey: string,
  limit = 200,
): NostrFilter {
  return {
    kinds: [EVENT_KINDS.MUSIC_TRACK_NOTES],
    authors: [pubkey],
    limit,
  };
}
