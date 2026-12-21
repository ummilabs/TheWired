import { describe, it, expect } from "vitest";
import {
  parseProfile,
  profileDisplayName,
  buildProfileEvent,
  websiteUrl,
} from "../profileParser";
import type { NostrEvent } from "@ishtarservices/shared-types";
import { parseUrl } from "../../media/url";

/** Minimal kind:0 event — parseProfile only reads kind/content/created_at. */
function k0(content: string, created_at = 1000): NostrEvent {
  return {
    id: "0".repeat(64),
    pubkey: "a".repeat(64),
    kind: 0,
    content,
    created_at,
    tags: [],
    sig: "0".repeat(128),
  } as NostrEvent;
}

describe("parseProfile", () => {
  it("returns null for a non-kind:0 event", () => {
    expect(parseProfile({ ...k0("{}"), kind: 1 } as NostrEvent)).toBeNull();
  });

  it("normalizes the modeled string fields", () => {
    const p = parseProfile(
      k0(JSON.stringify({ name: "Luna", display_name: "Luna V", nip05: "luna@x", lud16: "luna@x.com", website: "https://x" })),
    );
    expect(p?.name).toBe("Luna");
    expect(p?.display_name).toBe("Luna V");
    expect(p?.nip05).toBe("luna@x");
    expect(p?.lud16).toBe("luna@x.com");
  });

  it("extracts lud06", () => {
    const p = parseProfile(k0(JSON.stringify({ lud06: "lnurl1abc" })));
    expect(p?.lud06).toBe("lnurl1abc");
  });

  it("coerces non-string modeled fields to undefined", () => {
    const p = parseProfile(k0(JSON.stringify({ name: 42, about: { x: 1 }, nip05: ["a"] })));
    expect(p?.name).toBeUndefined();
    expect(p?.about).toBeUndefined();
    expect(p?.nip05).toBeUndefined();
  });

  it("preserves unknown fields so a republish doesn't drop them", () => {
    const p = parseProfile(k0(JSON.stringify({ name: "Luna", bot: true, customField: "keep" })));
    expect((p as unknown as Record<string, unknown>).bot).toBe(true);
    expect((p as unknown as Record<string, unknown>).customField).toBe("keep");
  });

  it("stamps created_at from the event, not the content", () => {
    const p = parseProfile(k0(JSON.stringify({ name: "Luna", created_at: 5 }), 9999));
    expect(p?.created_at).toBe(9999);
  });

  it("returns null on invalid JSON", () => {
    expect(parseProfile(k0("not json"))).toBeNull();
    expect(parseProfile(k0(""))).toBeNull();
  });

  it("returns null on non-object JSON (primitive / array)", () => {
    expect(parseProfile(k0('"a string"'))).toBeNull();
    expect(parseProfile(k0("42"))).toBeNull();
    expect(parseProfile(k0("null"))).toBeNull();
    expect(parseProfile(k0('["arr"]'))).toBeNull();
  });

  it("strips prototype-pollution keys and never pollutes Object.prototype", () => {
    const p = parseProfile(
      k0('{"name":"Luna","__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":2}}'),
    );
    const own = (o: unknown, k: string) => Object.prototype.hasOwnProperty.call(o, k);
    expect(p?.name).toBe("Luna");
    expect(own(p, "__proto__")).toBe(false);
    expect(own(p, "constructor")).toBe(false);
    expect(own(p, "prototype")).toBe(false);
    // Nothing leaked onto the global prototype.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("buildProfileEvent", () => {
  const PK = "a".repeat(64);

  it("builds a kind:0 from the edited fields", () => {
    const ev = buildProfileEvent(PK, { name: "Luna", about: "test" });
    expect(ev.kind).toBe(0);
    expect(ev.pubkey).toBe(PK);
    expect(JSON.parse(ev.content)).toEqual({ name: "Luna", about: "test" });
  });

  it("drops empty-string and undefined values", () => {
    const ev = buildProfileEvent(PK, {
      name: "Luna",
      about: "",
      picture: undefined,
    });
    expect(JSON.parse(ev.content)).toEqual({ name: "Luna" });
  });

  it("throws on a fully empty profile (wipe guard)", () => {
    expect(() => buildProfileEvent(PK, {})).toThrow("empty profile");
    expect(() => buildProfileEvent(PK, { name: "", about: "" })).toThrow(
      "empty profile",
    );
  });

  it("merges edits over base, preserving unmodeled base keys", () => {
    const base = { name: "Old", lud06: "lnurl1keep", customField: "x" };
    const ev = buildProfileEvent(PK, { name: "New" }, base);
    expect(JSON.parse(ev.content)).toEqual({
      name: "New",
      lud06: "lnurl1keep",
      customField: "x",
    });
  });

  it("an empty-string edit removes a key that exists in base (intentional clear)", () => {
    const ev = buildProfileEvent(
      PK,
      { name: "Luna", about: "" },
      { name: "Luna", about: "old bio" },
    );
    expect(JSON.parse(ev.content)).toEqual({ name: "Luna" });
  });

  it("never republishes prototype-pollution keys or created_at from base", () => {
    const base = JSON.parse(
      '{"name":"Luna","created_at":5,"__proto__":{"p":1}}',
    );
    const ev = buildProfileEvent(PK, { name: "Luna" }, base);
    const content = JSON.parse(ev.content);
    expect(content.created_at).toBeUndefined();
    expect(
      Object.prototype.hasOwnProperty.call(content, "__proto__"),
    ).toBe(false);
  });
});

describe("profileDisplayName", () => {
  it("prefers display_name, then name, then shortened pubkey", () => {
    const pk = "abcdef0123456789";
    expect(profileDisplayName({ display_name: "A", name: "b" }, pk)).toBe("A");
    expect(profileDisplayName({ name: "b" }, pk)).toBe("b");
    expect(profileDisplayName(undefined, pk)).toBe("abcdef01…");
    expect(profileDisplayName({ display_name: "  " }, pk)).toBe("abcdef01…");
  });
});

describe("parseProfile — URL field hardening", () => {
  // kind:0 content is attacker-controlled and `website`/`picture`/`banner` land
  // in href/src attributes on every client. Only absolute http(s) survives.
  it("keeps absolute http(s) website/picture/banner", () => {
    const p = parseProfile(
      k0(JSON.stringify({ website: "https://luna.example", picture: "http://cdn.example/p.png", banner: "https://cdn.example/b.jpg" })),
    );
    expect(p?.website).toBe("https://luna.example");
    expect(p?.picture).toBe("http://cdn.example/p.png");
    expect(p?.banner).toBe("https://cdn.example/b.jpg");
  });

  it("drops javascript:/data:/vbscript: URLs", () => {
    const p = parseProfile(
      k0(JSON.stringify({ website: "javascript:alert(1)", picture: "data:image/svg+xml,<svg onload=alert(1)>", banner: "vbscript:msgbox" })),
    );
    expect(p?.website).toBeUndefined();
    expect(p?.picture).toBeUndefined();
    expect(p?.banner).toBeUndefined();
  });

  it("drops protocol-relative and relative picture/banner URLs (they resolve against the app origin)", () => {
    const p = parseProfile(
      k0(JSON.stringify({ picture: "//evil.example/p.png", banner: "evil.example/b.jpg" })),
    );
    expect(p?.picture).toBeUndefined();
    expect(p?.banner).toBeUndefined();
  });

  it("drops a relative website path", () => {
    for (const website of ["/local/path", "./x", "../x"]) {
      expect(parseProfile(k0(JSON.stringify({ website })))?.website).toBeUndefined();
    }
  });

  it("drops URLs with embedded control characters or whitespace-only values", () => {
    const p = parseProfile(
      k0(JSON.stringify({ website: "https://luna.example/\n<script>", picture: "   ", banner: "https://cdn.example/\u0000b.jpg" })),
    );
    expect(p?.website).toBeUndefined();
    expect(p?.picture).toBeUndefined();
    expect(p?.banner).toBeUndefined();
  });

  it("trims surrounding whitespace on an otherwise valid URL", () => {
    const p = parseProfile(k0(JSON.stringify({ website: "  https://luna.example  " })));
    expect(p?.website).toBe("https://luna.example");
  });

  it("the sanitized value overrides the raw preserved field", () => {
    const p = parseProfile(k0(JSON.stringify({ website: "javascript:alert(1)", name: "Luna" })));
    expect((p as unknown as Record<string, unknown>).website).toBeUndefined();
  });
});

describe("parseProfile — a website as people type it", () => {
  // Many profiles carry "website": "soot.win" — no scheme. It is read as an
  // https link (an absolute href every client can use), never dropped.
  const website = (value: unknown) => parseProfile(k0(JSON.stringify({ website: value })))?.website;

  it("reads a bare host as https", () => {
    expect(website("soot.win")).toBe("https://soot.win");
    expect(website("  www.Example.com/tapes  ")).toBe("https://www.Example.com/tapes");
    expect(website("sub.example.co.uk/a?b=1#c")).toBe("https://sub.example.co.uk/a?b=1#c");
    expect(website("soot.win:8443/x")).toBe("https://soot.win:8443/x");
    expect(website("xn--bcher-kva.example")).toBe("https://xn--bcher-kva.example");
  });

  it("reads a protocol-relative website as https", () => {
    expect(website("//soot.win")).toBe("https://soot.win");
    expect(website("//evil.example/x")).toBe("https://evil.example/x");
  });

  it("still keeps an absolute http(s) website exactly as published", () => {
    expect(website("http://soot.win")).toBe("http://soot.win");
    expect(website("HTTPS://Soot.Win/A")).toBe("HTTPS://Soot.Win/A");
  });

  it("drops a value that does not name a host", () => {
    for (const value of [
      "my site",
      "soot",
      "localhost",
      "localhost:3000",
      "127.0.0.1",
      "192.168.1.1:8080/admin",
      "[::1]",
      "soot.w",
      "soot.win.",
      "-soot.win",
      ".soot.win",
      "///soot.win",
      "@soot.win",
      "",
      "   ",
      42,
      null,
    ]) {
      expect(website(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("drops other schemes, credentials, backslashes and control characters", () => {
    for (const value of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "javascript:1",
      "data:text/html,hi",
      "vbscript:msgbox",
      "mailto:me@soot.win",
      "ftp://soot.win",
      "nostr:npub1xyz",
      "intent://soot.win#Intent;end",
      "user@soot.win",
      "user:pass@soot.win",
      "//user@soot.win",
      "soot.win\\@evil.example",
      "soot.win/\n<script>",
      "soot.win/\u0000x",
      "soot.win/a b",
    ]) {
      expect(website(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("drops a bare host over 2048 characters", () => {
    expect(website(`soot.win/${"a".repeat(2040)}`)).toBeUndefined();
  });

  it("caps what is stored, https:// included, so a republished website reads back", () => {
    // 2040 typed + "https://" = 2048: kept, and it parses again after a republish.
    const fits = `soot.win/${"a".repeat(2031)}`;
    expect(fits).toHaveLength(2040);
    const stored = website(fits);
    expect(stored).toHaveLength(2048);
    expect(website(stored)).toBe(stored);
    // 2041 typed would store 2049, which the next read would drop.
    expect(website(`soot.win/${"a".repeat(2032)}`)).toBeUndefined();
  });

  it("drops a port past 65535", () => {
    expect(website("soot.win:65536")).toBeUndefined();
    expect(website("soot.win:99999/x")).toBeUndefined();
    expect(website("soot.win:65535")).toBe("https://soot.win:65535");
  });

  it("an @ after the host stays in the path, query or fragment: the host is still soot.win", () => {
    for (const value of ["soot.win/@evil.example", "soot.win?@evil.example", "soot.win#@evil.example"]) {
      const href = website(value);
      expect(href).toBe(`https://${value}`);
      expect(parseUrl(href!).hostname).toBe("soot.win");
    }
  });

  it("drops an absolute website that reads as one host and opens another", () => {
    for (const value of [
      "https://soot.win@evil.example",
      "https://soot.win:pw@evil.example/x",
      "https://@evil.example",
      "http://evil.example\\@soot.win",
      "http:soot.win",
      "https:/soot.win",
      // Extra slashes: WHATWG skips them and still reads soot.win as a user.
      "https:///soot.win@evil.example",
      "https:////soot.win@evil.example/x",
      "http:///soot.win:pw@evil.example",
      "HTTPS:///Soot.Win@evil.example",
      "https:///soot.win",
    ]) {
      expect(website(value), JSON.stringify(value)).toBeUndefined();
    }
    // An @ past the host is fine there too.
    expect(website("https://soot.win/@me")).toBe("https://soot.win/@me");
  });

  it("drops bidi controls and zero-width characters in either form", () => {
    for (const ch of ["\u202e", "\u202a", "\u2066", "\u200e", "\u200b", "\u2060", "\ufeff", "\u061c", "\u00ad"]) {
      expect(website(`soot.win/${ch}niw.live`), JSON.stringify(ch)).toBeUndefined();
      expect(website(`https://soot.win/${ch}x`), JSON.stringify(ch)).toBeUndefined();
    }
  });

  it("keeps picture and banner strict: a bare host there is still dropped", () => {
    const p = parseProfile(k0(JSON.stringify({ picture: "cdn.example/p.png", banner: "//cdn.example/b.jpg" })));
    expect(p?.picture).toBeUndefined();
    expect(p?.banner).toBeUndefined();
  });

  it("a republish keeps a bare-host website (as https) instead of deleting it", () => {
    const base = parseProfile(k0(JSON.stringify({ name: "soot", website: "soot.win" })))!;
    const event = buildProfileEvent("a".repeat(64), { about: "no labels." }, base);
    expect(JSON.parse(event.content)).toEqual({ name: "soot", about: "no labels.", website: "https://soot.win" });
  });
});

describe("websiteUrl", () => {
  it("is exported for clients that read a website outside parseProfile", () => {
    expect(websiteUrl("soot.win")).toBe("https://soot.win");
    expect(websiteUrl("https://soot.win")).toBe("https://soot.win");
    expect(websiteUrl("javascript:alert(1)")).toBeUndefined();
  });
});
