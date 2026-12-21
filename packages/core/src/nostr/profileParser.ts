import type { NostrEvent, UnsignedEvent } from "@ishtarservices/shared-types";
import { parseUrl } from "../media/url";

/**
 * Parsed kind:0 profile content — the single hardened parser shared by
 * desktop (`Kind0Profile`) and mobile (`ProfileMetadata`); both names are
 * re-export aliases of this type.
 */
export interface ParsedProfile {
  name?: string;
  display_name?: string;
  about?: string;
  picture?: string;
  banner?: string;
  nip05?: string;
  /** Lightning address, `name@domain` form (NIP-57). Preferred over lud06. */
  lud16?: string;
  /** bech32-encoded LNURL-pay (`lnurl1…`), the older NIP-57 form. Some clients
   *  set this instead of lud16; we preserve and zap-resolve it. */
  lud06?: string;
  website?: string;
  /** created_at of the kind-0 this came from — newest wins (replaceable). */
  created_at: number;
}

/** Keys that, if preserved and later re-assigned via bracket notation or spread,
 *  could clobber an object's prototype. kind:0 content is attacker-controlled, and
 *  we preserve + republish unknown fields, so strip these at the boundary. */
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Parse kind:0 event content into a profile; null for anything malformed. */
export function parseProfile(event: NostrEvent): ParsedProfile | null {
  if (event.kind !== 0) return null;

  let data: unknown;
  try {
    data = JSON.parse(event.content);
  } catch {
    return null;
  }
  // Must be a plain JSON object — reject primitives and arrays (an array would
  // otherwise spread into bogus numeric-keyed fields).
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return null;
  }
  const obj = data as Record<string, unknown>;

  // Preserve any fields we don't model (custom keys, NIP-57 pointers, etc.) so a
  // read-modify-write republish never silently drops them — minus the dangerous
  // keys above. Building a fresh object key-by-key (vs `...obj`) keeps a literal
  // "__proto__" data property from being copied through.
  const preserved: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (!DANGEROUS_KEYS.has(key)) preserved[key] = obj[key];
  }

  const str = (v: unknown): string | undefined =>
    typeof v === "string" ? v : undefined;

  // These three land in href/src attributes on every client. The explicit keys
  // below override the raw copy in `preserved`, so a rejected value is absent
  // from the parsed profile (and from a later republish) rather than leaking.
  // `website` also takes a bare host ("soot.win"), read as https.
  return {
    ...preserved,
    name: str(obj.name),
    display_name: str(obj.display_name),
    about: str(obj.about),
    picture: httpUrl(obj.picture),
    banner: httpUrl(obj.banner),
    nip05: str(obj.nip05),
    lud16: str(obj.lud16),
    lud06: str(obj.lud06),
    website: websiteUrl(obj.website),
    created_at: event.created_at,
  };
}

/** A bare website's authority: a named host (dot-separated labels of letters,
 *  digits and inner hyphens; a letter or "xn--" top level) and an optional
 *  port. No IP literal, no "localhost", no `user@`. */
const BARE_AUTHORITY_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)(?::\d{1,5})?$/i;

/** Bidi controls, zero-width and invisible characters (soft hyphen, Arabic
 *  letter mark included): they can make a website read as one address while
 *  it opens another, and a website never needs them. */
const INVISIBLE_RE = /[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const MAX_URL_LEN = 2048;

/**
 * A profile's `website`, as an href whose text says where it goes.
 *
 * An absolute `http://`/`https://` URL is kept exactly as published (see
 * `httpUrl`), unless it has a `user@` part ("https://soot.win@evil.example"
 * reads as soot.win and opens evil.example) or anything but exactly "//"
 * before the host ("http:soot.win" resolves against the page it is shown
 * on; "https:///soot.win@evil.example" hides its user@ behind a slash).
 *
 * A website typed without a scheme — a bare host ("soot.win",
 * "www.example.com/tapes") or a protocol-relative "//soot.win", as many
 * profiles carry it — comes back with `https://` in front, so every client
 * gets an absolute href and a republish keeps the website instead of
 * deleting it. Its host part must be a named host (see BARE_AUTHORITY_RE).
 * An http-only site typed bare is read as https: the value never said which.
 *
 * Backslashes, bidi controls and zero-width characters drop the value in
 * either form, as does anything `httpUrl` drops.
 */
export function websiteUrl(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s) return undefined;
  // A backslash reads as "/" to the URL parser but not to a person.
  if (s.includes("\\") || INVISIBLE_RE.test(s)) return undefined;

  if (/^https?:/i.test(s)) {
    // Exactly two slashes, then the host: WHATWG skips extra slashes, so
    // "https:///soot.win@evil.example" would hide its user@ part from the
    // authority check below.
    if (!/^https?:\/\/[^/]/i.test(s)) return undefined;
    const absolute = httpUrl(s);
    if (absolute === undefined) return undefined;
    const authority = absolute.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0];
    if (authority.includes("@")) return undefined;
    // And as the parser reads it, for any runtime that agrees with WHATWG.
    try {
      const u = parseUrl(absolute);
      if (u.username || u.password) return undefined;
    } catch {
      return undefined;
    }
    return absolute;
  }

  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(s)) return undefined;
  const rest = s.startsWith("//") ? s.slice(2) : s;
  // Checked before parsing: WHATWG quietly accepts "@soot.win" and "///soot.win".
  const authority = rest.split(/[/?#]/, 1)[0];
  if (!BARE_AUTHORITY_RE.test(authority)) return undefined;
  const candidate = `https://${rest}`;
  // The cap holds for what is stored: a republish writes the candidate, and
  // the next read must accept it again or the website is lost.
  if (candidate.length > MAX_URL_LEN) return undefined;
  try {
    if (parseUrl(candidate).protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return candidate;
}

/**
 * Accept only an absolute `http:`/`https:` URL (trimmed, no control chars);
 * anything else — `javascript:`, `data:`, protocol-relative `//host`, a bare
 * domain, a relative path — is dropped. Returns the author's string (not the
 * WHATWG-normalized form) so a valid URL is preserved exactly as published.
 * Used for picture and banner; `website` goes through `websiteUrl`.
 */
export function httpUrl(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s || s.length > MAX_URL_LEN) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(s)) return undefined;
  try {
    const u = parseUrl(s);
    return u.protocol === "http:" || u.protocol === "https:" ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Build an unsigned kind:0 metadata event.
 *
 *  Read-modify-write: `profile` (the edited fields) is merged OVER `base` (the
 *  last-known kind:0 content), so fields the editing UI doesn't model — lud06,
 *  NIP-57 pointers, custom keys — survive a republish instead of being wiped.
 *  An edited field set to "" removes that key (an intentional clear).
 *
 *  Throws if the resulting content would be empty — publishing an empty kind:0
 *  permanently wipes the user's profile on all relays.
 *
 *  Generic over the input shapes so desktop's `Kind0Profile`, mobile's
 *  `ProfileMetadata`, and bare edit-form partials all type-check without an
 *  index signature — and the edited form and the stored base may differ. */
export function buildProfileEvent<P extends object, B extends object = P>(
  pubkey: string,
  profile: P,
  base?: B,
): UnsignedEvent {
  const merged = { ...(base ?? {}), ...profile } as Record<string, unknown>;
  const content: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) {
    // created_at is an event-level field, never profile content. The rest are
    // prototype-pollution keys: never assign them via bracket notation (it would
    // set `content`'s prototype) nor republish them out of preserved fields.
    if (
      key === "created_at" ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype"
    )
      continue;
    if (value === undefined || value === null || value === "") continue;
    content[key] = value;
  }

  if (Object.keys(content).length === 0) {
    throw new Error(
      "Refusing to build kind:0 with empty profile — this would wipe the user's metadata on all relays",
    );
  }

  return {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: 0,
    tags: [],
    content: JSON.stringify(content),
  };
}

/** Preferred display name: display_name → name → shortened pubkey. */
export function profileDisplayName(
  profile: Pick<ParsedProfile, "display_name" | "name"> | undefined,
  pubkey: string,
): string {
  const name = profile?.display_name?.trim() || profile?.name?.trim();
  if (name) return name;
  return `${pubkey.slice(0, 8)}…`;
}
