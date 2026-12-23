/**
 * NIP-05 helpers: the served-domain list (NIP05_DOMAINS) and the names nobody
 * may claim.
 */
import { describe, it, expect } from "vitest";
import {
  DEFAULT_NIP05_DOMAINS,
  isReservedUsername,
  nip05Addresses,
  parseNip05Domains,
} from "../../src/lib/nip05.js";

describe("parseNip05Domains", () => {
  it("defaults to thewired.app then soot.win when unset or blank", () => {
    expect(parseNip05Domains(undefined)).toEqual(["thewired.app", "soot.win"]);
    expect(parseNip05Domains("")).toEqual(["thewired.app", "soot.win"]);
    expect(parseNip05Domains(" , ")).toEqual([...DEFAULT_NIP05_DOMAINS]);
  });

  it("keeps the listed order, lowercases, trims and drops duplicates", () => {
    expect(parseNip05Domains(" Soot.Win , thewired.app,soot.win ")).toEqual(["soot.win", "thewired.app"]);
  });

  it("serves one domain when one is listed", () => {
    expect(parseNip05Domains("thewired.app")).toEqual(["thewired.app"]);
  });

  it("drops entries that are not bare hostnames", () => {
    expect(parseNip05Domains("https://soot.win,soot.win/path,soot.win:443,localhost,-bad.app,ok.example")).toEqual([
      "ok.example",
    ]);
  });

  it("falls back to the defaults when nothing listed is a hostname", () => {
    expect(parseNip05Domains("https://soot.win")).toEqual([...DEFAULT_NIP05_DOMAINS]);
  });
});

describe("nip05Addresses", () => {
  it("names the username on every domain, in served order", () => {
    expect(nip05Addresses("luna", ["thewired.app", "soot.win"])).toEqual(["luna@thewired.app", "luna@soot.win"]);
  });
});

describe("isReservedUsername", () => {
  it.each([
    "_", ".", "-_-",
    "admin", "root", "support", "postmaster", "adm1n",
    "security", "team", "staff", "official", "0fficia1", "mod", "moderator", "news", "bot", "abuse", "legal", "1egal",
    "press", "billing", "contact", "verified", "hostmaster", "privacy", "nostr", "n0str", "navi", "ummilabs",
    "re1ay", "he1p", "mai1", "he.lp",
    "thesoot", "realsoot", "sootverified", "soot.dev", "sootlabs", "real.wired",
    "thewired", "wired", "w1red", "the.wired", "thewired.app",
    "soot", "s00t", "so0t", "5oot", "500t", "7hewired", "4dmin", "soot-s7aff", "s.o.o.t", "soot_", "soot.win", "soot-win", "sootwin", "sootapp", "getsoot", "getsoot.app",
    "soot_official", "sootsupport", "soot.team", "teamsoot", "soothq", "soot-mod", "sootbot", "wiredsupport",
    // Who runs it, support and safety.
    "owner", "founder", "ceo", "c30", "sysadmin", "admins", "moderators", "ishtarservices",
    "service", "safety", "compliance", "report", "dmca", "copyright",
    // Accounts, keys and money.
    "account", "login", "sign-up", "password", "verify", "recovery", "backup", "signer", "nsec", "private-key", "seedphrase",
    "pay", "payments", "wallet", "donate", "tips", "zaps", "refunds", "giveaway", "airdrop", "rewards",
    // Official senders and downloads.
    "announcements", "updates", "notifications", "alerts", "status", "do-not-reply", "download", "hq", "app",
    // Official words strung together, with no product name.
    "support-team", "supportteam", "security.team", "account-security", "account.recovery", "verify-account",
    "help.center", "helpdesk", "customerservice", "customer-support", "security-alerts", "the-real-admin",
    "getverified", "dev-team", "wallet.support", "app-update", "report.abuse", "official.support", "legal-dept",
    "press.office", "user-support", "5upp0rt.t3am", "android-support", "ios.app", "apk.download", "webmail", "beta-team",
    // A product name with any of them.
    "soot.billing", "sootpress", "soot-legal", "wiredabuse", "sootnostr", "soot.wallet", "paysoot", "thewired.status",
    "sootmusic", "soot.fm", "soot.io", "sootradio", "ogsoot", "soot.android", "sootbeta", "soot.apk",
    "soot.support.team", "the-real-soot", "official.soot.support", "get.soot.app", "soot.giveaway", "wiredairdrop",
    // A number on the end.
    "soot2", "soot_01", "s00t9", "5oo72", "team1", "support24", "mod-3", "wired2000", "soot.team2", "support-team-2",
  ])("reserves %s", (name) => {
    expect(isReservedUsername(name)).toBe(true);
  });

  it.each([
    "luna", "sooty", "sootfall", "soothsayer", "ashandsoot", "rewired", "hotwired", "a", "dj.soot.fan", "x_x", "s00n", "5oon", "luna74",
    "hello", "lil", "ill", "botany", "modular", "teammate", "newsie", "realluna", "thelabs", "dev", "nostra", "steam",
    // Near misses of the wider list.
    "sooth", "payday", "tipsy", "reporter", "accountant", "imwired", "supporter", "teams", "appa",
    // Free on their own: the joining words and the product-only words.
    "the", "real", "get", "user", "member", "office", "desk", "music", "radio", "beta", "mobile", "android", "web",
    "the-office", "thedev", "webdev", "get-real", "music-news", "radiobot",
    // A scene's own words, left free on purpose.
    "keys", "bunker", "operator", "trust", "promo", "release", "jobs",
    // Numbers that are part of the name.
    "luna2", "dev1", "win7", "web3", "705", "2024", "agent007", "area51",
  ])("leaves %s claimable", (name) => {
    expect(isReservedUsername(name)).toBe(false);
  });
});
