import { decode } from "nostr-tools/nip19";
import { profileCache } from "@/lib/nostr/profileCache";

const PREVIEW_MAX = 120;

/** A display name from the profile cache, or the start of the key. */
export function displayNameOf(pubkey: string): string {
  const p = profileCache.getCached(pubkey);
  return p?.display_name || p?.name || `${pubkey.slice(0, 8)}…`;
}

/**
 * One line of a note for a notification: people it names written as @name,
 * notes it quotes as "a note", whitespace folded, cut at `max` characters.
 */
export function previewText(content: string, max = PREVIEW_MAX): string {
  const text = content
    .replace(/nostr:((?:npub|nprofile)1[a-z0-9]+)/gi, (_m, bech32: string) => {
      try {
        const decoded = decode(bech32);
        const pubkey =
          decoded.type === "npub" ? decoded.data : decoded.type === "nprofile" ? decoded.data.pubkey : null;
        if (pubkey) return `@${displayNameOf(pubkey)}`;
      } catch {
        // Not valid bech32: leave a short form.
      }
      return `@${bech32.slice(0, 10)}…`;
    })
    .replace(/nostr:(?:note|nevent|naddr)1[a-z0-9]+/gi, "a note")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
