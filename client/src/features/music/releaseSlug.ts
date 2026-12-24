import type { MusicVisibility } from "@/types/music";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

export function randomSlug(length = 16): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => ALPHABET[b % ALPHABET.length]).join("");
}

/** A title as a `d` tag; empty when nothing of it can be used ("???", "夜"). */
export function titleSlug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The random slugs a form gave its unsent releases, by draft. */
export type DraftSlugs = Map<string, string>;

/**
 * The `d` of a new release. Every link, note and request about a release
 * repeats it, so only a public one is named after its title; any other gets a
 * random one that says nothing. An edit keeps the `d` the release has: another
 * one would be a second release.
 *
 * `drafts` belongs to the form and is emptied when the form starts over.
 * Sending a form again after an error then replaces what did arrive.
 */
export function newReleaseSlug(title: string, visibility: MusicVisibility, drafts: DraftSlugs, draft = ""): string {
  const fromTitle = visibility === "public" ? titleSlug(title) : "";
  if (fromTitle) return fromTitle;
  const slug = drafts.get(draft) ?? randomSlug();
  drafts.set(draft, slug);
  return slug;
}
