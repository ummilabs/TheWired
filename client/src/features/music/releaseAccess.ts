import type { MusicAnnotation, MusicMember } from "@/types/music";

/** The people on a release, as its p-tags name them. */
export interface ReleasePeople {
  pubkey: string;
  artistPubkeys: readonly string[];
  collaborators: readonly string[];
  members?: readonly MusicMember[];
  legacyGrants?: readonly string[];
}

/**
 * Everyone a release that isn't public is open to besides its author: artists,
 * project members, and p-tags from before roles existed. A `featured` tag is a
 * credit, not a grant (docs/MUSIC_VISIBILITY.md § p-tag roles).
 */
export function grantedPubkeys(item: ReleasePeople): string[] {
  return [
    ...new Set([
      ...item.artistPubkeys,
      ...item.collaborators,
      ...(item.members ?? []).map((m) => m.pubkey),
      ...(item.legacyGrants ?? []),
    ]),
  ];
}

/** Is `pubkey` the author of this release, or named on it with access? */
export function isGranted(item: ReleasePeople, pubkey: string): boolean {
  return item.pubkey === pubkey || grantedPubkeys(item).includes(pubkey);
}

/** A private note is for its author and the people it names. */
export function isNoteVisibleTo(note: MusicAnnotation, viewer: string | null | undefined): boolean {
  if (!note.isPrivate) return true;
  return !!viewer && (note.authorPubkey === viewer || !!note.viewers?.includes(viewer));
}
