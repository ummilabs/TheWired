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
  ])("reserves %s", (name) => {
    expect(isReservedUsername(name)).toBe(true);
  });

  it.each([
    "luna", "sooty", "sootfall", "soothsayer", "ashandsoot", "rewired", "hotwired", "a", "dj.soot.fan", "x_x", "s00n", "5oon", "luna74",
    "hello", "lil", "ill", "botany", "modular", "teammate", "newsie", "realluna", "thelabs", "dev", "nostra", "steam",
  ])("leaves %s claimable", (name) => {
    expect(isReservedUsername(name)).toBe(false);
  });
});
