import type { MusicVisibility } from "@/types/music";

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

/** The releases at `refs` that `audience` may not be told about. One this
 *  device doesn't hold isn't among them: nothing here says it is protected. */
export function unnameable(audience: Audience, refs: readonly string[], known: Known): string[] {
  return refs.filter((ref) => known[ref] && !mayName(audience, known[ref]));
}

/** A track's own project, as far as the track may name it. */
export function projectRefFor(track: Audience, ref: string | undefined, albums: Known): string | undefined {
  return ref && unnameable(track, [ref], albums).length === 0 ? ref : undefined;
}

export function sameAudience(a: Audience, b: Audience): boolean {
  if (a.visibility !== b.visibility) return false;
  return a.visibility !== "space" || (a.spaceIds.length === b.spaceIds.length && a.spaceIds.every((id) => b.spaceIds.includes(id)));
}

/** Shown under the project picker of a track that may not name its project. */
export const PROJECT_NOT_NAMED =
  "This project is for fewer people than the track, so the track won't mention it. Give both the same visibility to keep them together.";
