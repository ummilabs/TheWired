import type { NostrEvent } from "../../types/nostr";

type Version = Pick<NostrEvent, "id" | "created_at">;

/** Replaceable (0, 3, 10000-19999) and addressable (30000-39999) kinds: a newer
 *  event at the same address takes the place of an older one (NIP-01). */
export function isReplaceable(kind: number): boolean {
  return kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000) || (kind >= 30000 && kind < 40000);
}

/** NIP-01 replaceable order: larger created_at wins, a tie goes to the lower id. */
export function isNewerEvent(a: Version, b: Version): boolean {
  return a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);
}
