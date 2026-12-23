import { describe, it, expect } from "vitest";
import {
  FALLBACK_NIP05_DOMAINS,
  OWN_NIP05_DOMAINS,
  isOwnNip05Domain,
  ownNip05Name,
  splitNip05,
  withNip05Domain,
} from "../nip05Utils";

const BOTH = ["thewired.app", "soot.win"];

describe("own NIP-05 domains", () => {
  it("counts thewired.app and soot.win as the app's own, in any case", () => {
    expect(OWN_NIP05_DOMAINS).toEqual(["thewired.app", "soot.win"]);
    expect(isOwnNip05Domain("soot.win")).toBe(true);
    expect(isOwnNip05Domain("TheWired.App")).toBe(true);
    expect(isOwnNip05Domain("example.com")).toBe(false);
    expect(isOwnNip05Domain("notsoot.win")).toBe(false);
  });

  it("a server that lists no domains serves thewired.app alone", () => {
    expect(FALLBACK_NIP05_DOMAINS).toEqual(["thewired.app"]);
  });
});

describe("splitNip05", () => {
  it("splits on the last @ and lowercases the domain", () => {
    expect(splitNip05("Luna@Soot.Win")).toEqual({ local: "Luna", domain: "soot.win" });
  });

  it("is null without both parts", () => {
    expect(splitNip05("luna")).toBeNull();
    expect(splitNip05("@soot.win")).toBeNull();
    expect(splitNip05("luna@")).toBeNull();
    expect(splitNip05("")).toBeNull();
  });
});

describe("ownNip05Name", () => {
  it("names the local part for an address on a served domain", () => {
    expect(ownNip05Name("luna@thewired.app", BOTH)).toBe("luna");
    expect(ownNip05Name(" Luna@SOOT.WIN ", BOTH)).toBe("luna");
  });

  it("is null for other domains and for soot.win when the server does not serve it", () => {
    expect(ownNip05Name("luna@example.com", BOTH)).toBeNull();
    expect(ownNip05Name("luna@soot.win", ["thewired.app"])).toBeNull();
    expect(ownNip05Name("luna", BOTH)).toBeNull();
  });
});

describe("withNip05Domain", () => {
  it("keeps the name and swaps the domain", () => {
    expect(withNip05Domain("luna@thewired.app", "soot.win")).toBe("luna@soot.win");
    expect(withNip05Domain("luna@example.com", "thewired.app")).toBe("luna@thewired.app");
  });

  it("treats a bare name as the local part", () => {
    expect(withNip05Domain("luna", "soot.win")).toBe("luna@soot.win");
  });

  it("uses the fallback name for an empty field, and stays empty without one", () => {
    expect(withNip05Domain("", "soot.win", "luna")).toBe("luna@soot.win");
    expect(withNip05Domain("@thewired.app", "soot.win", "luna")).toBe("luna@soot.win");
    expect(withNip05Domain("", "soot.win")).toBe("");
  });
});
