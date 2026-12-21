import { describe, it, expect } from "vitest";
import { cachedProfileToKind0, type CachedProfile } from "../profiles";

function row(extra: Partial<CachedProfile>): CachedProfile {
  return {
    pubkey: "a".repeat(64),
    name: "soot",
    displayName: null,
    picture: null,
    about: null,
    nip05: null,
    banner: null,
    lud16: null,
    lud06: null,
    website: null,
    createdAt: 1000,
    fetchedAt: 2000,
    ...extra,
  };
}

describe("cachedProfileToKind0", () => {
  // The backend cache stores kind:0 fields raw; ProfilePage renders
  // <a href={profile.website}>, so a cached row must pass the same gates as a
  // kind:0 read from a relay.
  it("reads a bare-host website as https, like parseProfile", () => {
    expect(cachedProfileToKind0(row({ website: "soot.win" })).profile.website).toBe("https://soot.win");
    expect(cachedProfileToKind0(row({ website: "https://soot.win/x" })).profile.website).toBe("https://soot.win/x");
  });

  it("drops a website that is not a link or reads as another host", () => {
    for (const website of [
      "javascript:alert(1)",
      "data:text/html,hi",
      "my site",
      "https://soot.win@evil.example",
      "https:///soot.win@evil.example",
      "http:soot.win",
    ]) {
      expect(cachedProfileToKind0(row({ website })).profile, website).not.toHaveProperty("website");
    }
  });

  it("keeps picture and banner to absolute http(s)", () => {
    const { profile } = cachedProfileToKind0(
      row({ picture: "https://cdn.example/p.png", banner: "data:image/svg+xml,<svg onload=alert(1)>" }),
    );
    expect(profile.picture).toBe("https://cdn.example/p.png");
    expect(profile).not.toHaveProperty("banner");
    expect(cachedProfileToKind0(row({ picture: "/local.png" })).profile).not.toHaveProperty("picture");
  });

  it("keeps the other fields and the version", () => {
    const { profile, createdAt } = cachedProfileToKind0(row({ about: "no labels.", lud16: "soot@soot.win" }));
    expect(profile).toEqual({ name: "soot", about: "no labels.", lud16: "soot@soot.win", created_at: 1000 });
    expect(createdAt).toBe(1000);
  });
});
