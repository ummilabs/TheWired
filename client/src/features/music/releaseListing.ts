import { isEncryptedSpaceId } from "@/features/spaces/e2ee/spaceIdFormat";
import type { MusicVisibility } from "@/types/music";
import type { Space } from "@/types/space";

/** Who a release is for. */
export interface Audience {
  visibility: MusicVisibility;
  spaceIds: readonly string[];
}

type Known = Readonly<Record<string, Audience>>;

/** The `h`/visibility rule for a release on a space's shelf: never private or
 *  unlisted; space-exclusive only where the space is listed. */
export function isReleaseAllowedInSpace(item: Audience, spaceId: string | undefined): boolean {
  if (item.visibility === "private" || item.visibility === "local") return false;
  if (item.visibility === "space") return !spaceId || item.spaceIds.includes(spaceId);
  return true;
}

/**
 * Would a release by `pubkey` be taken by this space and show up in it? The
 * space's relay takes one from members, and a feed-mode space shows only its
 * chosen sources. A roster that hasn't loaded yet rules nobody out: the relay
 * has the last word.
 */
export function canReleaseInto(space: Space, pubkey: string | null): boolean {
  if (!pubkey || isEncryptedSpaceId(space.id)) return false;
  if (space.memberPubkeys.length > 0 && !space.memberPubkeys.includes(pubkey)) return false;
  return space.mode !== "read" || space.feedPubkeys.includes(pubkey);
}

/**
 * May an event for `audience` name `release` in an `a` tag? The address goes
 * wherever the event goes: something public names only public releases, and
 * something for spaces only what each of those spaces may see. What is private
 * can name anything.
 */
export function mayName(audience: Audience, release: Audience): boolean {
  if (audience.visibility === "public") return release.visibility === "public";
  if (audience.visibility === "space") return audience.spaceIds.every((id) => isReleaseAllowedInSpace(release, id));
  return true;
}

/**
 * The releases at `refs` that `audience` may not be told about. `before` is who
 * the event that names them has been for. Of a release this device doesn't hold
 * that is all there is to go by: those people may know of it, and nobody else.
 */
export function unnameable(
  audience: Audience,
  refs: readonly string[],
  known: Known,
  before: Audience = audience,
): string[] {
  return refs.filter((ref) => !mayName(audience, known[ref] ?? before));
}

/** A track's own project, as far as the track may name it. `before` is who the
 *  track has been for. */
export function projectRefFor(
  track: Audience,
  ref: string | undefined,
  albums: Known,
  before?: Audience,
): string | undefined {
  return ref && unnameable(track, [ref], albums, before).length === 0 ? ref : undefined;
}

export function sameAudience(a: Audience, b: Audience): boolean {
  if (a.visibility !== b.visibility) return false;
  return a.visibility !== "space" || (a.spaceIds.length === b.spaceIds.length && a.spaceIds.every((id) => b.spaceIds.includes(id)));
}

/** Shown under the project picker of a track that may not name its project. */
export const PROJECT_NOT_NAMED =
  "This project is for fewer people than the track, or this device can't tell, so the track won't mention it. Give both the same visibility to keep them together.";
