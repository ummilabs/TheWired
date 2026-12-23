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
 *  account. `security@` or `billing@` on a served domain reads as us, and a
 *  name is shaped like a lightning address, hence the money words. To give
 *  one to an account, add its row to app.nip05_identities by hand. */
const SERVICE_NAMES = [
  "admin", "administrator", "root", "system", "relay", "api", "www", "mail", "support", "help",
  "info", "noreply", "postmaster", "webmaster", "hostmaster", "abuse", "security", "legal",
  "privacy", "press", "news", "billing", "contact", "official", "verified", "team", "staff",
  "mod", "mods", "moderator", "bot", "nostr", "navi", "ummilabs",
  // Who runs it.
  "owner", "founder", "cofounder", "ceo", "cto", "sysadmin", "admins", "administrators",
  "moderators", "moderation", "ishtarservices",
  // Support and safety.
  "service", "services", "safety", "trustandsafety", "compliance", "report", "reports", "dmca",
  "copyright",
  // Accounts and keys: what a phishing message claims to come from.
  "account", "accounts", "login", "signin", "signup", "register", "password", "auth", "verify",
  "verification", "recovery", "backup", "signer", "nsec", "privatekey", "secretkey", "seedphrase",
  // Money.
  "pay", "payments", "payment", "wallet", "donate", "donations", "tips", "zaps", "refund",
  "refunds", "giveaway", "airdrop", "rewards",
  // Official senders, and where a fake build would come from.
  "announcements", "updates", "update", "notifications", "alerts", "status", "donotreply",
  "download", "downloads", "hq", "app",
];

/** The products' own names. */
const BRANDS = ["soot", "thewired", "wired"];

/** Free on their own, official beside a service word or a product name:
 *  `the-real-admin`, `help.center`, `dev-team`, `android-support`,
 *  `apk.download`, `getsoot`. */
const JOINERS = [
  "the", "real", "get", "dev", "desk", "center", "centre", "dept", "department", "office",
  "customer", "user", "member",
  // Where the app runs.
  "web", "ios", "android", "mobile", "desktop", "beta", "apk", "testflight",
];

/** Official only beside a product name: `soot.win`, `sootlabs`, `soot.io`,
 *  `sootmusic`. */
const BRAND_AFFIXES = [
  "win", "labs", "music", "fm", "radio", "io", "com", "net", "org", "inc", "corp", "id", "og",
  "original", "legit",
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

type WordKind = "brand" | "service" | "joiner" | "affix";

/** Every word above in its flattened spelling, with the strongest reading it has. */
const WORDS = new Map<string, WordKind>();
for (const word of BRAND_AFFIXES) WORDS.set(flatten(word), "affix");
for (const word of JOINERS) WORDS.set(flatten(word), "joiner");
for (const word of SERVICE_NAMES) WORDS.set(flatten(word), "service");
for (const word of BRANDS) WORDS.set(flatten(word), "brand");
const LONGEST_WORD = Math.max(...[...WORDS.keys()].map((word) => word.length));

/**
 * True when a flattened name is nothing but the words above strung together
 * and reads as official: a product name is among them (`sootlabs`,
 * `the-real-soot`, `soot.support.team`), or a service word is and no
 * product-only word (`support`, `account-security`, `help.center`).
 * `thelabs`, `dev` and `music-news` have neither, so they stay free.
 */
function readsAsOfficial(flat: string): boolean {
  // Positions already tried with the same kinds of word behind them.
  const dead = new Set<string>();
  const walk = (at: number, brand: boolean, service: boolean, affix: boolean): boolean => {
    if (at === flat.length) return brand || (service && !affix);
    const state = `${at}|${brand}|${service}|${affix}`;
    if (dead.has(state)) return false;
    const last = Math.min(flat.length, at + LONGEST_WORD);
    for (let end = at + 1; end <= last; end++) {
      const kind = WORDS.get(flat.slice(at, end));
      if (kind && walk(end, brand || kind === "brand", service || kind === "service", affix || kind === "affix")) {
        return true;
      }
    }
    dead.add(state);
    return false;
  };
  return flat.length > 0 && walk(0, false, false, false);
}

/**
 * True for a name that cannot be claimed through the API: `_` and any other
 * name with no letter or digit (`_@domain` is NIP-05's root identifier), and
 * a name that reads as official (see `readsAsOfficial`), with lookalike digits
 * or separators, or with a number on the end (`soot2`, `team_1`,
 * `support24`). Expects a lowercase name.
 * Checked on /check and /register only, so names already held stay held.
 */
export function isReservedUsername(username: string): boolean {
  if (!/[a-z0-9]/.test(username)) return true;
  if (readsAsOfficial(flatten(username))) return true;
  // The digits come off one at a time: the last letter may itself be written
  // as one (`5oo72` is `soot2`).
  let stem = username;
  while (/[0-9][._-]*$/.test(stem)) {
    stem = stem.replace(/[0-9][._-]*$/, "");
    if (readsAsOfficial(flatten(stem))) return true;
  }
  return false;
}
