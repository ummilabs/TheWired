import { publicWebUrl } from "@/lib/publicLinks";
import { addressWebLink } from "@/lib/share/webLinks";

const KIND_TO_TYPE: Record<string, string> = {
  "33123": "album",
  "31683": "track",
  "30119": "playlist",
};

/**
 * Build a shareable URL for a music addressable ID.
 * @param addressableId e.g. "33123:pubkey:slug" or "31683:pubkey:slug"
 */
export function buildMusicLink(addressableId: string): string {
  const [kind, pubkey, ...slugParts] = addressableId.split(":");
  const slug = slugParts.join(":");
  // The page takes a slug as one segment of its path: at most 100 characters,
  // no slash, not a dot segment (`musicPath` in the backend's
  // services/share/model.ts). Any other release is linked by its naddr.
  if (slug.length > 100 || /^\.{1,2}$|[/\\]/.test(slug)) {
    return addressWebLink({ kind: Number(kind), pubkey, identifier: slug });
  }
  const type = KIND_TO_TYPE[kind] ?? "track";
  return publicWebUrl(`/music/${type}/${pubkey}/${encodeURIComponent(slug).replace(/%3A/g, ":")}`);
}
