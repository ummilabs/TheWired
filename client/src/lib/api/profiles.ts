import { httpUrl, websiteUrl } from "@ishtarservices/core";
import { api } from "./client";
import type { Kind0Profile } from "../../types/profile";

/** What the server knows about a profile's NIP-05 address: the domain names
 *  this person, it does not, or there is no answer (yet). */
export type Nip05State = "confirmed" | "mismatch" | "unknown";

/** Shape returned by the backend profile cache (app.cached_profiles). */
export interface CachedProfile {
  pubkey: string;
  name: string | null;
  displayName: string | null;
  picture: string | null;
  about: string | null;
  nip05: string | null;
  /** About `nip05`. Never put it on a Kind0Profile: what is stored there is
   *  published again with the person's next edit. */
  nip05State?: Nip05State | null;
  /** It is time to check `nip05` (again): see `requestNip05Checks`. */
  nip05Due?: boolean;
  banner: string | null;
  lud16: string | null;
  lud06: string | null;
  website: string | null;
  /** kind:0 created_at — the version. Null on legacy rows cached before versioning. */
  createdAt: number | null;
  fetchedAt: number;
}

export async function getProfile(pubkey: string) {
  return api<CachedProfile>(`/profiles/${encodeURIComponent(pubkey)}`, { auth: false });
}

export async function batchProfiles(pubkeys: string[], signal?: AbortSignal) {
  return api<CachedProfile[]>("/profiles/batch", { method: "POST", body: { pubkeys }, auth: false, signal });
}

/** Convert a backend CachedProfile into a client Kind0Profile + its version (created_at).
 *  The cache stores kind:0 fields raw, so the URL fields go through the same
 *  gates as core's parseProfile: they land in href/src attributes. */
export function cachedProfileToKind0(p: CachedProfile): { profile: Kind0Profile; createdAt: number } {
  const profile: Kind0Profile = {};
  const picture = httpUrl(p.picture);
  const banner = httpUrl(p.banner);
  const website = websiteUrl(p.website);
  if (p.name) profile.name = p.name;
  if (p.displayName) profile.display_name = p.displayName;
  if (picture) profile.picture = picture;
  if (p.about) profile.about = p.about;
  if (p.nip05) profile.nip05 = p.nip05;
  if (banner) profile.banner = banner;
  if (p.lud16) profile.lud16 = p.lud16;
  if (p.lud06) profile.lud06 = p.lud06;
  if (website) profile.website = website;
  const createdAt = p.createdAt ?? 0;
  if (createdAt > 0) profile.created_at = createdAt;
  return { profile, createdAt };
}
