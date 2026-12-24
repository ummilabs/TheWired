import { describe, it, expect } from "vitest";
import {
  FALLBACK_NIP05_DOMAINS,
  OWN_NIP05_DOMAINS,
  isOwnNip05Domain,
  ownNip05Name,
  splitNip05,
  withNip05Domain,
  nip05Text,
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

/** Odd characters are built from their code points, so that no tool or editor
 *  rewrites them. */
const cp = (...points: number[]) => String.fromCodePoint(...points);

describe("nip05Text", () => {
  it("prints an address in lower case, and the root name as the domain itself", () => {
    expect(nip05Text("Bob@Example.COM")).toEqual({ address: "bob@example.com", shown: "bob@example.com" });
    expect(nip05Text(" a.b-c_9@sub.example.co.uk\n")?.shown).toBe("a.b-c_9@sub.example.co.uk");
    expect(nip05Text("_@example.com")).toEqual({ address: "example.com", shown: "example.com" });
    expect(nip05Text("example.com")?.shown).toBe("example.com");
  });

  // The same cases as in the server's nip05Check.test.ts: an address it never
  // confirms is not shown as one.
  const impossible: Record<string, string> = {
    "nothing": "",
    "only spaces": "  ",
    "no domain": "bob@",
    "no name": "@example.com",
    "a name of one label": "bob@localhost",
    "a bare word": "bob",
    "two @": "bob@example.com@evil.example",
    "a sub-address": "bob+news@example.com",
    "a space in the name": "bob smith@example.com",
    "a line break": "bob@example.com\nverified",
    "a letter that lower-cases to ASCII": `${cp(0x212a)}evin@example.com`,
    "a direction override in the name": `${cp(0x202e)}bob@example.com`,
    "a direction override in the domain": `bob@${cp(0x202e)}moc.elpmaxe`,
    "an isolate around it": `${cp(0x2067)}bob@example.com${cp(0x2069)}`,
    "a right-to-left mark": `bob@example.com${cp(0x200f)}`,
    "a zero-width space in the domain": `bob@exam${cp(0x200b)}ple.com`,
    "a zero-width space in the name": `bo${cp(0x200b)}b@example.com`,
    "a look-alike letter in the name": `b${cp(0x43e)}b@example.com`,
    "a full-width @": `bob${cp(0xff20)}example.com`,
    "a check mark after it": `bob@example.com ${cp(0x2713)}`,
    "a port": "bob@example.com:8443",
    "a path": "bob@example.com/a",
    "a query": "bob@example.com?a",
    "a fragment": "bob@example.com#a",
    "a percent sign": "bob@example%2ecom",
    "a backslash": "bob@example.com\\a",
    "a tab": "bob@exam\tple.com",
    "a trailing dot": "bob@example.com.",
    "an empty label": "bob@example..com",
    "an underscore": "bob@_dmarc.example.com",
    "a URL": "https://example.com",
    "an IPv4 address": "bob@93.184.216.34",
    "an IPv4 address in hex": "bob@0x7f.1",
    "an IPv4 address as a number": "bob@2130706433",
    "an IPv6 address": "bob@[::1]",
    "more than an address can hold": `bob@${"a.".repeat(200)}com`,
  };
  for (const [what, claim] of Object.entries(impossible)) {
    it(`shows nothing for ${what}`, () => expect(nip05Text(claim)).toBeNull());
  }

  it("prints a look-alike domain in the form it has on the network", () => {
    expect(nip05Text(`support@g${cp(0x456)}thub.com`)?.shown).toBe("support@xn--gthub-n2e.com");
    expect(nip05Text(`support@github.${cp(0x441)}om`)?.shown).toBe("support@github.xn--om-nmc");
    expect(nip05Text(`bob@b${cp(0xfc)}cher.de`)?.shown).toBe("bob@xn--bcher-kva.de");
    // The browser reads these as ordinary letters and dots, and so do we.
    expect(nip05Text(`bob@${cp(0xff45)}xample.com`)?.shown).toBe("bob@example.com");
  });

  it("cuts what is too long, and never the end of the domain", () => {
    const longName = nip05Text(`support-paypal.com-${"x".repeat(60)}@evil.example`);
    expect(longName?.shown).toBe("support-paypal.com-\u2026@evil.example");
    expect(longName?.address).toContain("x".repeat(60));

    const longDomain = nip05Text(`bob@paypal.com.${"a".repeat(40)}.evil.example`);
    expect(longDomain?.shown).toBe(`bob@\u2026${"a".repeat(18)}.evil.example`);
    expect(nip05Text(`paypal.com.${"a".repeat(40)}.evil.example`)?.shown).toBe(`\u2026${"a".repeat(18)}.evil.example`);

    // Ordinary long ones stay whole.
    for (const whole of ["alexanderthegreat@nostrplebs.com", "bob@accounts.some-company-name.co.uk"]) {
      expect(nip05Text(whole)?.shown).toBe(whole);
    }
  });

  it("is ASCII whatever comes in, and ends as the real domain does", () => {
    const parts = ["paypal.com", "a".repeat(63), cp(0x43e), cp(0x202e), cp(0x5d0), cp(0xe9), "b", "-", ".", cp(0x3002), "1", "_"];
    let shownOnes = 0;
    for (let n = 0; n < 4_000; n++) {
      const pick = (k: number) => parts[Math.floor(n / parts.length ** k) % parts.length];
      const claim = `${pick(0)}${pick(1)}@${pick(2)}${pick(1)}.example`;
      const text = nip05Text(claim);
      if (!text) continue;
      shownOnes += 1;
      expect(text.shown).toMatch(/^[a-z0-9._-]*\u2026?@?\u2026?[a-z0-9.-]+$/);
      expect(text.shown.length).toBeLessThanOrEqual(53);
      const host = text.address.split("@").pop()!;
      expect(text.shown.endsWith(host.slice(-31))).toBe(true);
    }
    expect(shownOnes).toBeGreaterThan(100);
  });
});
