import { store } from "@/store";
import type { MusicVisibility } from "@/types/music";
import { releasedAt } from "./releasedAt";

const unpublished = (visibility: MusicVisibility | undefined) => visibility === "private" || visibility === "local";

/**
 * The `published_at` a track or project version carries: when the release
 * was first published, the same on every later version (so readers can tell
 * an edit from a release). Decided here for every builder, so no edit path
 * can forget it:
 * - `explicit`, when the caller knows it (never later than now);
 * - else the version this one replaces, as this device holds it: its own
 *   `published_at`, or for one published before the tag was written, its
 *   `created_at`;
 * - a private or local release being made public is published now;
 * - a release this device has not seen is new: now.
 */
export function publishedAtFor(
  kind: 31683 | 33123,
  pubkey: string,
  slug: string,
  visibility: MusicVisibility | undefined,
  now: number,
  explicit?: number,
): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) return Math.min(Math.floor(explicit), now);
  const address = `${kind}:${pubkey}:${slug}`;
  const { music } = store.getState();
  const previous = kind === 31683 ? music.tracks[address] : music.albums[address];
  if (!previous || (unpublished(previous.visibility) && !unpublished(visibility))) return now;
  return Math.min(releasedAt(previous), now);
}
