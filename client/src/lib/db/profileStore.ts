import type { Kind0Profile } from "../../types/profile";
import { getDB } from "./database";

/** An older row is never served (`getProfile`), so the upkeep removes it. */
export const PROFILE_TTL = 24 * 60 * 60 * 1000; // 24 hours

export async function putProfile(
  pubkey: string,
  profile: Kind0Profile,
): Promise<void> {
  const db = await getDB();
  // Freshness guard: skip the write if the stored version is newer. Read and
  // write are one transaction, because two relays often answer with two
  // versions at once: with two transactions the older one passed the check
  // too, and could be written last.
  const tx = db.transaction("profiles", "readwrite");
  const existing = await tx.store.get(pubkey);
  const isOlder = profile.created_at && existing?.created_at && profile.created_at < existing.created_at;
  await Promise.all([
    // `pubkey` after the profile: a profile keeps fields we don't know, and one
    // named `pubkey` would file it under somebody else's key.
    isOlder ? undefined : tx.store.put({ ...profile, pubkey, _cachedAt: Date.now() }),
    tx.done,
  ]);
}

export async function getProfile(
  pubkey: string,
): Promise<Kind0Profile | undefined> {
  const db = await getDB();
  const stored = await db.get("profiles", pubkey);
  if (!stored) return undefined;

  // Check TTL
  if (Date.now() - stored._cachedAt > PROFILE_TTL) {
    return undefined; // Stale
  }

  // Return everything except our internal bookkeeping keys, so fields we don't
  // model (lud06, custom keys) round-trip through IDB and survive a republish.
  const { _cachedAt, pubkey: _pk, ...profile } = stored;
  return profile;
}
