/**
 * What a share URL points at. Accepts the forms soot, desktop and other nostr
 * clients put in links: 64-hex ids, `note1…`, `nevent1…`, `naddr1…`, `npub1…`,
 * `nprofile1…`, each with or without a `nostr:` prefix.
 */
import { nip19 } from "nostr-tools";

export type ShareRef =
  | { type: "event"; id: string; relays: string[]; author?: string; kind?: number }
  | { type: "address"; kind: number; pubkey: string; d: string; relays: string[] }
  | { type: "profile"; pubkey: string; relays: string[] };

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_HINTS = 5;

/** Relay hints worth keeping: ws(s) URLs, at most five. */
function cleanRelays(relays: unknown): string[] {
  if (!Array.isArray(relays)) return [];
  return relays
    .filter((r): r is string => typeof r === "string" && /^wss?:\/\/[^\s]+$/i.test(r) && r.length <= 200)
    .slice(0, MAX_HINTS);
}

/**
 * Parse an entity. `hexAs` says what a bare 64-hex string names (an event id
 * on /note and /e, a pubkey on /profile).
 */
export function parseShareEntity(raw: string, hexAs: "event" | "profile" = "event"): ShareRef | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (s.toLowerCase().startsWith("nostr:")) s = s.slice(6);
  if (s.length === 0 || s.length > 2000) return null;
  if (HEX64.test(s.toLowerCase())) {
    const hex = s.toLowerCase();
    return hexAs === "profile"
      ? { type: "profile", pubkey: hex, relays: [] }
      : { type: "event", id: hex, relays: [] };
  }
  // bech32 is case-insensitive but must not mix cases; decode lowercase.
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null;
  s = s.toLowerCase();
  try {
    const decoded = nip19.decode(s);
    switch (decoded.type) {
      case "note":
        return { type: "event", id: decoded.data, relays: [] };
      case "nevent": {
        const d = decoded.data;
        if (!HEX64.test(d.id)) return null;
        return {
          type: "event",
          id: d.id,
          relays: cleanRelays(d.relays),
          ...(d.author && HEX64.test(d.author) ? { author: d.author } : {}),
          ...(Number.isInteger(d.kind) ? { kind: d.kind } : {}),
        };
      }
      case "naddr": {
        const d = decoded.data;
        if (!HEX64.test(d.pubkey) || !Number.isInteger(d.kind) || typeof d.identifier !== "string") return null;
        return { type: "address", kind: d.kind, pubkey: d.pubkey, d: d.identifier, relays: cleanRelays(d.relays) };
      }
      case "npub":
        return { type: "profile", pubkey: decoded.data, relays: [] };
      case "nprofile":
        if (!HEX64.test(decoded.data.pubkey)) return null;
        return { type: "profile", pubkey: decoded.data.pubkey, relays: cleanRelays(decoded.data.relays) };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** The relay hint put in entities this server writes. */
function hintRelays(relay: string | undefined): string[] {
  return relay && /^wss:\/\//.test(relay) ? [relay] : [];
}

/** `nevent` for an event (author, kind and our relay as hint). */
export function neventFor(id: string, author: string, kind: number, relay?: string): string {
  return nip19.neventEncode({ id, author, kind, relays: hintRelays(relay) });
}

/** `naddr` for an addressable event, or null when its `d` is longer than the
 *  255 bytes an naddr can hold. */
export function naddrFor(kind: number, pubkey: string, d: string, relay?: string): string | null {
  if (Buffer.byteLength(d) > 255) return null;
  return nip19.naddrEncode({ kind, pubkey, identifier: d, relays: hintRelays(relay) });
}

export function npubFor(pubkey: string): string {
  return nip19.npubEncode(pubkey);
}

/** `nevent1qqs8…3k7f`: the first and last characters, for a meta line. */
export function shortEntity(entity: string): string {
  return entity.length <= 18 ? entity : `${entity.slice(0, 11)}…${entity.slice(-4)}`;
}
