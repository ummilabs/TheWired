import * as nip19 from "nostr-tools/nip19";
import { PLATFORM_WEB_HOSTS, PUBLIC_WEB_ORIGIN } from "@/lib/publicLinks";

/**
 * Links to the platform's own web hosts — thewired.app, soot.win (where soot
 * shares), and the configured public origin — are content the app can show
 * itself: a shared post is drawn as an embedded card, the same as a `nostr:`
 * ref, and a profile, space, music or invite link opens in the app. Every
 * other page on those hosts, and every other host, stays a plain link.
 *
 * The paths are the ones the backend's share pages answer
 * (services/proxy/Caddyfile, routes/linkPreview.ts). Pure.
 */

export type EntityRef =
  | { type: "event"; id: string; relays?: string[]; author?: string; kind?: number }
  | { type: "address"; kind: number; pubkey: string; identifier: string; relays?: string[] }
  | { type: "profile"; pubkey: string; relays?: string[] };

export type PlatformLink =
  | Extract<EntityRef, { type: "event" | "address" }>
  | { type: "invite"; code: string; spaceId?: string }
  /** `path` is the in-app route that shows it. */
  | { type: "profile"; pubkey: string; path: string }
  | { type: "space"; spaceId: string; channelId?: string; path: string }
  | { type: "music"; path: string };

const HEX64 = /^[0-9a-f]{64}$/i;

/** Only the optional fields that are present, so results compare cleanly. */
function withOptional<T extends object>(base: T, extra: Record<string, unknown>): T {
  const out = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

/**
 * A NIP-19 entity (`note1`, `nevent1`, `naddr1`, `npub1`, `nprofile1`) or a
 * 64-char hex id, read as what it points at. Hex is an event id unless
 * `hex` says it is a pubkey. Bech32 is case-insensitive, so `NEVENT1…` (a QR
 * code's spelling) reads the same. Secrets (`nsec1`, `ncryptsec1`) and
 * anything malformed are null.
 */
export function decodeEntityRef(ref: string, hex: "event" | "profile" = "event"): EntityRef | null {
  if (HEX64.test(ref)) {
    const value = ref.toLowerCase();
    return hex === "profile" ? { type: "profile", pubkey: value } : { type: "event", id: value };
  }
  // One case throughout: a mixed-case string isn't valid bech32.
  if (ref !== ref.toLowerCase() && ref !== ref.toUpperCase()) return null;
  const entity = ref.toLowerCase();
  if (!/^(note|nevent|naddr|npub|nprofile)1[02-9ac-hj-np-z]+$/.test(entity)) return null;
  try {
    const decoded = nip19.decode(entity);
    switch (decoded.type) {
      case "note":
        return { type: "event", id: decoded.data };
      case "nevent": {
        const { id, relays, author, kind } = decoded.data;
        return withOptional({ type: "event" as const, id }, { relays, author, kind });
      }
      case "naddr": {
        const { kind, pubkey, identifier, relays } = decoded.data;
        return withOptional({ type: "address" as const, kind, pubkey, identifier }, { relays });
      }
      case "npub":
        return { type: "profile", pubkey: decoded.data };
      case "nprofile": {
        const { pubkey, relays } = decoded.data;
        return withOptional({ type: "profile" as const, pubkey }, { relays });
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** Is `url` on one of the platform's web hosts? */
function isPlatformUrl(url: URL): boolean {
  if (url.origin === PUBLIC_WEB_ORIGIN) return true;
  if (url.protocol !== "https:" || url.port !== "") return false;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  return PLATFORM_WEB_HOSTS.includes(host);
}

function segmentsOf(url: URL): string[] | null {
  try {
    return url.pathname
      .split("/")
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}

/** A space or channel id from a path: non-empty, bounded, no slashes. */
function isPathId(value: string | undefined): value is string {
  return !!value && value.length <= 128 && !/[/\s]/.test(value);
}

function postTarget(ref: EntityRef | null): PlatformLink | null {
  return ref && ref.type !== "profile" ? ref : null;
}

function profileTarget(ref: EntityRef | null): PlatformLink | null {
  return ref?.type === "profile" ? { type: "profile", pubkey: ref.pubkey, path: `/profile/${ref.pubkey}` } : null;
}

function spaceTarget(spaceId: string | undefined, channelId?: string): PlatformLink | null {
  if (!isPathId(spaceId)) return null;
  const base = `/space/${encodeURIComponent(spaceId)}`;
  if (!isPathId(channelId)) return { type: "space", spaceId, path: base };
  return { type: "space", spaceId, channelId, path: `${base}/channel/${encodeURIComponent(channelId)}` };
}

/**
 * What a link to the platform's own web hosts points at, or null for any other
 * URL (and for pages on those hosts the app doesn't show itself).
 */
export function parsePlatformLink(raw: string): PlatformLink | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!isPlatformUrl(url)) return null;
  const parts = segmentsOf(url);
  if (!parts || parts.length === 0) return null;
  const [head, ...rest] = parts;

  if (rest.length === 0) {
    // Bare entities: /nevent1…, /naddr1…, /note1…, /npub1…, /nprofile1…
    if (HEX64.test(head)) return null;
    const ref = decodeEntityRef(head);
    return postTarget(ref) ?? profileTarget(ref);
  }

  switch (head) {
    case "note":
    case "article":
      return rest.length === 1 ? postTarget(decodeEntityRef(rest[0])) : null;
    case "profile":
      return rest.length === 1 ? profileTarget(decodeEntityRef(rest[0], "profile")) : null;
    case "space":
      // /space/<id>, /space/<id>/channel/<cid>, /space/<id>/feed/<type>/<cid>
      if (rest.length === 1) return spaceTarget(rest[0]);
      if (rest.length === 3 && rest[1] === "channel") return spaceTarget(rest[0], rest[2]);
      if (rest.length === 4 && rest[1] === "feed") return spaceTarget(rest[0], rest[3]);
      return null;
    case "invite":
      if (rest.length > 2 || !/^[A-Za-z0-9_-]+$/.test(rest[0])) return null;
      if (rest.length === 2) {
        return /^[A-Za-z0-9_-]+$/.test(rest[1]) ? { type: "invite", code: rest[0], spaceId: rest[1] } : null;
      }
      return { type: "invite", code: rest[0] };
    case "music": {
      const [type, pubkey, slug] = rest;
      if (rest.length !== 3 || !["track", "album", "playlist"].includes(type) || !HEX64.test(pubkey)) return null;
      return {
        type: "music",
        path: `/music/${type}/${pubkey.toLowerCase()}/${encodeURIComponent(slug)}`,
      };
    }
    default:
      return null;
  }
}
