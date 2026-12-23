/**
 * NIP-05 names: the domains they are served on, and which names nobody may
 * claim. Pure helpers, so config and the routes share one definition.
 *
 * One name, every domain: `app.nip05_identities` has no domain column. A name
 * is unique across all served domains and belongs to one pubkey, and
 * `/.well-known/nostr.json` gives the same answer on each host. Which address
 * a person shows is their kind 0 `nip05`, so nothing about that choice is
 * stored here.
 */

/** Served when NIP05_DOMAINS is unset. The first entry is the primary domain:
 *  the one the legacy single `nip05` response field names. */
export const DEFAULT_NIP05_DOMAINS = ["thewired.app", "soot.win"] as const;

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * NIP05_DOMAINS (comma list of hostnames) → the served domains, lowercase,
 * in the order given, without duplicates. Entries that are not bare hostnames
 * (a scheme, a path, a port) are dropped; an empty result falls back to the
 * defaults, so a typo cannot leave the API naming no domain at all.
 */
export function parseNip05Domains(raw: string | undefined): string[] {
  const listed = (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => HOSTNAME.test(s));
  const domains = [...new Set(listed)];
  return domains.length > 0 ? domains : [...DEFAULT_NIP05_DOMAINS];
}

/** `name@domain` for every served domain, in served order. */
export function nip05Addresses(username: string, domains: readonly string[]): string[] {
  return domains.map((domain) => `${username}@${domain}`);
}

export const USERNAME_REGEX = /^[a-z0-9_.-]{1,30}$/;

/** Held back on their own: words a person could pass off as an official
 *  account. `security@` or `billing@` on a served domain reads as us. */
const SERVICE_NAMES = [
  "admin", "administrator", "root", "system", "relay", "api", "www", "mail", "support", "help",
  "info", "noreply", "postmaster", "webmaster", "hostmaster", "abuse", "security", "legal",
  "privacy", "press", "news", "billing", "contact", "official", "verified", "team", "staff",
  "mod", "mods", "moderator", "bot", "nostr", "navi", "ummilabs",
];

/** The products' own names. */
const BRANDS = ["soot", "thewired", "wired"];

/** Words that read as "the official account" when joined to a brand. */
const BRAND_AFFIXES = [
  "app", "win", "get", "the", "real", "dev", "labs", "official", "verified", "team", "staff",
  "hq", "support", "help", "admin", "mod", "mods", "moderator", "security", "news", "bot",
];

/** Lookalike digits → the letters they stand in for, separators removed:
 *  `s00t`, `5oot`, `so.ot`, `soot_win` and `get-soot` all flatten onto a brand
 *  form. `1` stands in for both `i` and `l`, so all three compare as one
 *  (`adm1n`, `he1p`, `re1ay`). Both sides of a comparison go through this. */
function flatten(username: string): string {
  return username
    .replace(/[._-]/g, "")
    .replace(/0/g, "o")
    .replace(/[1l]/g, "i")
    .replace(/3/g, "e")
    .replace(/4/g, "a")
    .replace(/5/g, "s")
    .replace(/7/g, "t");
}

const RESERVED = new Set(
  [
    ...SERVICE_NAMES,
    ...BRANDS,
    ...BRANDS.flatMap((brand) => BRAND_AFFIXES.flatMap((affix) => [brand + affix, affix + brand])),
    // A served domain's sibling, spelled out.
    "getsootapp",
  ].map(flatten),
);

/**
 * True for a name that cannot be claimed through the API: `_` and any other
 * name with no letter or digit (`_@domain` is NIP-05's root identifier), the
 * service words, and a product name, alone, with lookalike digits or
 * separators, or joined to an "official" word. Expects a lowercase name.
 * Checked on /check and /register only, so names already held stay held.
 */
export function isReservedUsername(username: string): boolean {
  if (!/[a-z0-9]/.test(username)) return true;
  return RESERVED.has(flatten(username));
}
