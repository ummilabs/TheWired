import { publicWebUrl } from "@/lib/publicLinks";
import { eventWebLink } from "@/lib/share/webLinks";

const KIND_TO_TYPE: Record<string, string> = {
  "33123": "album",
  "31683": "track",
  "30119": "playlist",
};

/**
 * Build a shareable URL for a music addressable ID.
 * @param addressableId e.g. "33123:pubkey:slug" or "31683:pubkey:slug"
 * @param eventId the release's event, for a slug too long for any other link
 */
export function buildMusicLink(addressableId: string, eventId = ""): string {
  const [kind, pubkey, ...slugParts] = addressableId.split(":");
  const slug = slugParts.join(":");
  // The page takes a slug as one segment of its path: 1 to 100 characters, no
  // slash, not a dot segment, nothing a URL can't hold (`musicPath` in the
  // backend's services/share/model.ts). Any other release is linked like an
  // article.
  if (!slug || slug.length > 100 || /^\.{1,2}$|[/\\\p{Cs}]/u.test(slug)) {
    return eventWebLink({ id: eventId, kind: Number(kind), pubkey, tags: [["d", slug]] }, []);
  }
  const type = KIND_TO_TYPE[kind] ?? "track";
  return publicWebUrl(`/music/${type}/${pubkey}/${encodeURIComponent(slug).replace(/%3A/g, ":")}`);
}
