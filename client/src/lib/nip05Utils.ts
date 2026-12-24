/**
 * Sanitize a display name / username into a valid NIP-05 local part.
 *
 * Rules:
 *  - Lowercase everything
 *  - Whitespace → hyphens
 *  - Strip anything that isn't a-z, 0-9, hyphen, underscore, or dot
 *  - Collapse consecutive hyphens / underscores / dots
 *  - Trim leading/trailing special characters
 */
export function sanitizeNip05Username(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9._-]/g, "")
    .replace(/[-]{2,}/g, "-")
    .replace(/[.]{2,}/g, ".")
    .replace(/[_]{2,}/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "");
}

/**
 * Strip characters that are never valid in a NIP-05 identifier (user@domain).
 * Used for the raw input field so the user can type freely but spaces
 * and uppercase are normalized on the fly.
 */
export function sanitizeNip05Input(raw: string): string {
  return raw.replace(/\s/g, "").toLowerCase();
}

/**
 * The app's own NIP-05 domains. A name claimed here is one name on all of
 * them (`luna@thewired.app` and `luna@soot.win` are the same person), and the
 * profile's kind 0 says which one is shown. This static list is for display
 * rules; what the connected server actually serves comes from
 * `getNip05Domains()`.
 */
export const OWN_NIP05_DOMAINS: readonly string[] = ["thewired.app", "soot.win"];

/** What a server that does not list its domains serves. */
export const FALLBACK_NIP05_DOMAINS: readonly string[] = ["thewired.app"];

export function isOwnNip05Domain(domain: string): boolean {
  return OWN_NIP05_DOMAINS.includes(domain.toLowerCase());
}

/** `local@domain` → its parts (domain lowercased), or null when either is missing. */
export function splitNip05(value: string): { local: string; domain: string } | null {
  const at = value.lastIndexOf("@");
  if (at < 1 || at === value.length - 1) return null;
  return { local: value.slice(0, at), domain: value.slice(at + 1).toLowerCase() };
}

/**
 * The name behind an address on one of `domains` (lowercase), or null for an
 * address on any other domain. This is the name to check and to register.
 */
export function ownNip05Name(value: string, domains: readonly string[]): string | null {
  const parts = splitNip05(value.trim());
  if (!parts || !domains.includes(parts.domain)) return null;
  return parts.local.toLowerCase();
}

/**
 * The same name on another domain. An address keeps its local part; a bare
 * name (no "@" yet) becomes the local part; an empty field takes
 * `fallbackLocal`. Returns "" when there is no name to put in front.
 */
export function withNip05Domain(value: string, domain: string, fallbackLocal = ""): string {
  const trimmed = value.trim();
  const at = trimmed.lastIndexOf("@");
  const local = (at >= 0 ? trimmed.slice(0, at) : trimmed) || fallbackLocal;
  return local ? `${local}@${domain}` : "";
}

/** The rules the server checks by (`parseNip05` in its lib/nip05Check.ts). */
const MAX_ADDRESS = 320;
const LOCAL_PART = /^[a-z0-9._-]+$/i;
/** Nothing a URL parser would drop, decode or stop at. */
const DOMAIN_LETTERS = /^[\p{L}\p{M}\p{N}.-]+$/u;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** Longest address a row prints whole. Every one on our own domains is: a name
 *  there has up to 30 letters. */
const LONGEST_SHOWN = 43;
/** What a very long domain leaves for the name. */
const ROOM_FOR_NAME = 12;

export interface Nip05Text {
  /** The whole address. `_@domain` stands for the domain itself. */
  address: string;
  /** The address for a row in a list. A very long one is cut where a "…"
   *  stands: in the middle of the name, since names of one kind differ at
   *  their ends, and at the start of the domain, whose end says whose it is. */
  shown: string;
}

/**
 * The `nip05` of a profile as text, or null when no domain could confirm it.
 * It is whatever its sender typed, so it can turn the line around, imitate
 * another name with look-alike letters or push the domain out of sight. What
 * comes back is ASCII: a domain in another script in the form it has on the
 * network (`xn--…`), as the host after a link is printed.
 */
export function nip05Text(claim: string): Nip05Text | null {
  if (claim.length > MAX_ADDRESS) return null;
  const parts = claim.trim().split("@");
  if (parts.length === 1) parts.unshift("_");
  if (parts.length !== 2 || !LOCAL_PART.test(parts[0]) || !DOMAIN_LETTERS.test(parts[1])) return null;
  const local = parts[0].toLowerCase();
  const domain = asciiHost(parts[1]);
  if (!DOMAIN.test(domain)) return null;

  const named = local !== "_";
  const forName = named ? Math.min(local.length, ROOM_FOR_NAME) + 1 : 0; // with the "@"
  const forDomain = LONGEST_SHOWN - forName;
  const host = domain.length > forDomain ? `…${domain.slice(1 - forDomain)}` : domain;
  if (!named) return { address: domain, shown: host };
  return { address: `${local}@${domain}`, shown: `${cutMiddle(local, LONGEST_SHOWN - 1 - host.length)}@${host}` };
}

function cutMiddle(text: string, room: number): string {
  if (text.length <= room) return text;
  const half = Math.floor((room - 1) / 2);
  return `${text.slice(0, half)}…${text.slice(-half)}`;
}

function asciiHost(name: string): string {
  try {
    return new URL(`https://${name}`).hostname;
  } catch {
    return "";
  }
}
