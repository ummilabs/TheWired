import { APP_RELAY } from "./constants";
import { EVENT_KINDS } from "../../types/nostr";
import type { MusicVisibility } from "../../types/music";
import { resolveRelaySet } from "@/features/spaces/relaySet";

/**
 * Publish-side guard for protected ("gated") events — the client half of
 * docs/MUSIC_VISIBILITY.md. An event is gated when it carries a valued
 * `["h", <spaceId>]` tag (space-scoped) or a valued `["visibility", …]` tag
 * (private/unlisted), or is about a release that does (`inheritedScopeTags`).
 * Such an event must never default to the user's public
 * write relays (relay.damus.io, nos.lol, …): the relays that enforce the gate
 * are the listed spaces' host relays (+ mirrors) and the app relay, so when a
 * caller passes no explicit targets those are what it goes to.
 *
 * Explicit `targetRelays` always win — callers that already resolved a space's
 * host (uploads, chat, share-to-space) are untouched.
 */

export type GatedSpaceLookup = ReadonlyArray<{
  id: string;
  hostRelay: string;
  relayUrls?: string[];
}>;

const isGate = (t: ReadonlyArray<string>) => (t[0] === "h" || t[0] === "visibility") && !!t[1];

/** Does this tag set mark the event as protected (space-scoped or private)? */
export function isGatedTags(tags: ReadonlyArray<ReadonlyArray<string>>): boolean {
  return tags.some(isGate);
}

/**
 * A repost (NIP-18) has the whole original inside, so it is for public notes.
 * One of a protected original has to carry the same `h` and `visibility` tags
 * itself. Throws on content that is no event: it cannot be judged.
 */
export function keepsGatesOfOriginal(repost: { tags: string[][]; content: string }): boolean {
  if (!repost.content) return true; // names the original, and no more
  const original = JSON.parse(repost.content) as { tags: string[][] };
  return original.tags
    .filter(isGate)
    .every(([name, value]) => repost.tags.some((t) => t[0] === name && t[1] === value));
}

/** Every valued `h` tag, deduped, in tag order. */
export function gatedSpaceIds(tags: ReadonlyArray<ReadonlyArray<string>>): string[] {
  const out: string[] = [];
  for (const t of tags) {
    if (t[0] === "h" && t[1] && !out.includes(t[1])) out.push(t[1]);
  }
  return out;
}

/**
 * Relays a gated event may go to when the caller named none: the app relay
 * plus the host relay set of every listed space the client knows. An event
 * whose spaces are all unknown (hosted elsewhere, or the user left them) still
 * goes to the app relay only — never to public relays.
 */
export function gatedTargetRelays(
  tags: ReadonlyArray<ReadonlyArray<string>>,
  spaces: GatedSpaceLookup,
): string[] {
  const out = new Set<string>([APP_RELAY]);
  for (const id of gatedSpaceIds(tags)) {
    const space = spaces.find((s) => s.id === id);
    if (!space) continue;
    for (const url of resolveRelaySet(space)) out.add(url);
  }
  return [...out];
}

/**
 * The relays a publish should use: the caller's explicit list if given; the
 * gated set for a protected event; `undefined` (default write relays) for a
 * public one.
 */
export function resolvePublishTargets(
  tags: ReadonlyArray<ReadonlyArray<string>>,
  targetRelays: string[] | undefined,
  spaces: GatedSpaceLookup,
): string[] | undefined {
  if (targetRelays) return targetRelays;
  if (!isGatedTags(tags)) return undefined;
  return gatedTargetRelays(tags, spaces);
}

/** The releases themselves: tracks, projects, folders. */
export const RELEASE_KINDS: ReadonlySet<number> = new Set<number>([
  EVENT_KINDS.MUSIC_TRACK,
  EVENT_KINDS.MUSIC_ALBUM,
  EVENT_KINDS.MUSIC_PLAYLIST,
]);

type Release = { visibility: MusicVisibility; spaceIds?: readonly string[]; accessUnknown?: boolean };
type Releases = Record<string, Release>;

/** The releases this device holds (the music slice), by address. */
export interface KnownReleases {
  tracks: Releases;
  albums: Releases;
  playlists: Releases;
}

/** The scope tags of a release; none when it is public, or not known. A track
 *  that is only known from Listen Together may not say which space it is for, or
 *  who it is for at all. It counts as private. */
export function scopeTagsOf(release: Release | undefined): string[][] {
  if (!release || (release.visibility === "public" && !release.accessUnknown)) return [];
  const spaces = release.visibility === "space" ? (release.spaceIds ?? []) : [];
  if (spaces.length > 0) return spaces.map((id) => ["h", id]);
  return [["visibility", release.visibility === "local" ? "local" : "private"]];
}

/** The same for the release at `address`. */
export function releaseScopeTags(address: string, known: KnownReleases): string[][] {
  return scopeTagsOf(known.tracks[address] ?? known.albums[address] ?? known.playlists[address]);
}

/**
 * The scope an event takes over from the releases its `a` tags name. A note, a
 * reaction or a deletion repeats the address of what it is about, so it goes no
 * further than the release itself. A proposal or listen request (31685) is for
 * the release's owner and is never broadcast, whatever this device knows of
 * the release.
 *
 * Not for events that list releases: a release's own `a` tags are its project
 * or its tracks, and the profile showcase (30078) leaves protected ones out.
 */
export function inheritedScopeTags(
  kind: number,
  tags: ReadonlyArray<ReadonlyArray<string>>,
  known: KnownReleases,
): string[][] {
  if (RELEASE_KINDS.has(kind) || kind === EVENT_KINDS.APP_SPECIFIC_DATA) return [];
  const scope = tags.flatMap((t) => (t[0] === "a" && t[1] ? releaseScopeTags(t[1], known) : []));
  return kind === EVENT_KINDS.MUSIC_PROPOSAL ? [["visibility", "private"], ...scope] : scope;
}

/**
 * Where a dev build sends a public music event when the caller named no
 * relays: the app relay only (the local stack). The default write relays
 * include public ones, so QA uploads, with blob URLs on the dev machine, used
 * to land there and surface in production clients' relay fallbacks. Release
 * builds keep the default write relays.
 */
export function devLocalTargets(kind: number, isDev: boolean): string[] | undefined {
  return isDev && RELEASE_KINDS.has(kind) ? [APP_RELAY] : undefined;
}
