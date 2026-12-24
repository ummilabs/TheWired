import type { MuteEntry } from "@/store/slices/identitySlice";

/**
 * The entries of a NIP-51 mute list (kind 10000) as data. No IO: the store
 * uses it too.
 */

/** Tag name → entry type. A Map, because tag names are other clients' words
 *  and `"constructor" in {}` is true. */
const TYPE_OF_TAG: ReadonlyMap<string, MuteEntry["type"]> = new Map([
  ["p", "pubkey"],
  ["t", "tag"],
  ["word", "word"],
  ["e", "event"],
]);

/** An entry as it is kept and compared. NIP-51 words are lowercase; keys, ids
 *  and hashtags do not depend on case either. */
export function muteEntry(type: MuteEntry["type"], value: string): MuteEntry {
  return { type, value: value.trim().toLowerCase() };
}

/** The entry a list tag stands for; null for a tag this app does not know. */
export function muteOfTag(tag: readonly string[]): MuteEntry | null {
  const type = TYPE_OF_TAG.get(tag[0]);
  if (!type || typeof tag[1] !== "string") return null;
  const entry = muteEntry(type, tag[1]);
  return entry.value ? entry : null;
}

export function sameMute(a: MuteEntry, b: MuteEntry): boolean {
  return a.type === b.type && a.value === b.value;
}

/** The entries of a list's tags in list order, each once. */
export function muteEntries(tags: readonly (readonly string[])[]): MuteEntry[] {
  const out = new Map<string, MuteEntry>();
  for (const tag of tags) {
    const entry = muteOfTag(tag);
    if (entry && !out.has(`${entry.type}:${entry.value}`)) out.set(`${entry.type}:${entry.value}`, entry);
  }
  return [...out.values()];
}
