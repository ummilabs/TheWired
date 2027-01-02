import type { CustomEmoji } from "@/types/emoji";
import { api } from "./client";

const path = (spaceId: string) => `/spaces/${encodeURIComponent(spaceId)}/emoji`;

/** A space's own emoji, in the order they were added. */
export function fetchSpaceEmoji(spaceId: string) {
  return api<CustomEmoji[]>(path(spaceId));
}

/** Name an image that the caller has uploaded to our server (MANAGE_SPACE). */
export function addSpaceEmoji(spaceId: string, emoji: { shortcode: string; sha256: string }) {
  return api<CustomEmoji>(path(spaceId), { method: "POST", body: emoji });
}

export function removeSpaceEmoji(spaceId: string, shortcode: string) {
  return api<{ removed: boolean }>(`${path(spaceId)}/${encodeURIComponent(shortcode)}`, { method: "DELETE" });
}
