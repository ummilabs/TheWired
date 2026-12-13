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
