import { hasFolderLabel, httpUrl } from "@ishtarservices/core";
import type { NostrEvent } from "@/types/nostr";
import type { MusicPlaylist } from "@/types/music";
import { visibilityOf } from "./visibilityOf";

/** Parse a kind:30119 music playlist event into display data */
export function parsePlaylistEvent(event: NostrEvent): MusicPlaylist {
  const dTag = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
  const title = event.tags.find((t) => t[0] === "title")?.[1] ?? "Untitled Playlist";
  const description = event.tags.find((t) => t[0] === "summary")?.[1] ?? (event.content || undefined);
  const imageUrl = httpUrl(event.tags.find((t) => t[0] === "image")?.[1]);

  // Ordered track refs from `a` tags pointing to kind:31683
  const trackRefs = event.tags
    .filter((t) => t[0] === "a" && t[1]?.startsWith("31683:"))
    .map((t) => t[1]);

  return {
    addressableId: `30119:${event.pubkey}:${dTag}`,
    eventId: event.id,
    pubkey: event.pubkey,
    title,
    description,
    imageUrl,
    trackRefs,
    createdAt: event.created_at,
    visibility: visibilityOf(event.tags),
    ...(event.tags.some((t) => t[0] === "h" && t[1])
      ? { spaceIds: [...new Set(event.tags.filter((t) => t[0] === "h" && t[1]).map((t) => t[1]))] }
      : {}),
    ...(event.tags.find((t) => t[0] === "channel")?.[1]
      ? { channelId: event.tags.find((t) => t[0] === "channel")![1] }
      : {}),
    ...(event.tags.some((t) => t[0] === "deleted" && t[1] === "true") ? { deleted: true } : {}),
    ...(hasFolderLabel(event.tags) ? { fromFolder: true } : {}),
  };
}
