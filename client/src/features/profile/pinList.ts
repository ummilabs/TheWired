import { EVENT_KINDS } from "@/types/nostr";

/**
 * The NIP-51 pin list (kind:10001) as data. No IO, and nothing that writes:
 * the login path loads it at startup.
 *
 * Items are `e` tags, appended as they're pinned (NIP-51 keeps list order
 * chronological), so the last tag is the newest pin. Other clients write
 * the same list (the mobile app, Amethyst, Coracle, noStrudel, Snort…) and
 * some add relay hints, `a` tags or an encrypted private half in `content`:
 * a rewrite (pinListWrite) keeps everything it doesn't touch, verbatim.
 */

export const PIN_LIST_KIND = EVENT_KINDS.PINNED_NOTES;

/** Pins shown on a profile before "Show all". */
export const PINNED_PREVIEW = 3;

const HEX64 = /^[0-9a-f]{64}$/;

/** A list tag → the pinned event id; null for anything that isn't a note pin. */
export function pinnedIdFromTag(tag: readonly string[]): string | null {
  if (tag[0] !== "e" || typeof tag[1] !== "string") return null;
  const id = tag[1].toLowerCase();
  return HEX64.test(id) ? id : null;
}

/** Pinned ids in list order (oldest pin first), deduped. */
export function pinnedIdsFromTags(tags: readonly (readonly string[])[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    const id = pinnedIdFromTag(tag);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}
