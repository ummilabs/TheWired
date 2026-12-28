import { describe, it, expect } from "vitest";
import { PUBLIC_WEB_ORIGIN, publicWebUrl, resolvePublicWebOrigin } from "../publicLinks";
import { parsePlatformLink } from "../content/platformLinks";
import { buildMusicLink } from "../../features/music/musicLinks";

/**
 * Share links (space invites, music) are opened by people on other devices,
 * so they are built on the public web origin and never on the runtime one,
 * which is `tauri://localhost` in the packaged desktop app.
 */

describe("resolvePublicWebOrigin", () => {
  it("defaults to the public site", () => {
    expect(resolvePublicWebOrigin(undefined)).toBe("https://thewired.app");
    expect(resolvePublicWebOrigin("")).toBe("https://thewired.app");
  });

  it("takes only the origin of an http(s) override", () => {
    expect(resolvePublicWebOrigin("https://staging.thewired.app/")).toBe("https://staging.thewired.app");
    expect(resolvePublicWebOrigin("https://thewired.app/some/path?x=1")).toBe("https://thewired.app");
    expect(resolvePublicWebOrigin("http://localhost:3002")).toBe("http://localhost:3002");
  });

  it("refuses an app-internal or malformed origin", () => {
    expect(resolvePublicWebOrigin("tauri://localhost")).toBe("https://thewired.app");
    expect(resolvePublicWebOrigin("not a url")).toBe("https://thewired.app");
  });
});

describe("publicWebUrl", () => {
  it("joins a path onto the origin", () => {
    expect(publicWebUrl("/invite/AbC123xy", "https://thewired.app")).toBe("https://thewired.app/invite/AbC123xy");
    expect(publicWebUrl("invite/AbC123xy", "https://thewired.app")).toBe("https://thewired.app/invite/AbC123xy");
  });

  it("does not use the page's own origin", () => {
    // jsdom serves the test page from a localhost origin.
    expect(publicWebUrl("/invite/x")).not.toContain(window.location.origin);
    expect(publicWebUrl("/invite/x")).toBe(`${PUBLIC_WEB_ORIGIN}/invite/x`);
  });
});

describe("buildMusicLink", () => {
  const pk = "a".repeat(64);

  it("builds track, album and playlist links on the public origin", () => {
    expect(buildMusicLink(`31683:${pk}:my-track`)).toBe(`${PUBLIC_WEB_ORIGIN}/music/track/${pk}/my-track`);
    expect(buildMusicLink(`33123:${pk}:my-album`)).toBe(`${PUBLIC_WEB_ORIGIN}/music/album/${pk}/my-album`);
    expect(buildMusicLink(`30119:${pk}:mix`)).toBe(`${PUBLIC_WEB_ORIGIN}/music/playlist/${pk}/mix`);
  });

  it("keeps a d-tag that contains colons whole", () => {
    expect(buildMusicLink(`31683:${pk}:a:b`)).toBe(`${PUBLIC_WEB_ORIGIN}/music/track/${pk}/a:b`);
  });

  it("escapes what would end the path, and the link reads back as the same release", () => {
    for (const slug of ["what? no #1", "50% off", "été", "a b"]) {
      expect(parsePlatformLink(buildMusicLink(`31683:${pk}:${slug}`)), slug).toEqual({
        type: "music",
        path: `/music/track/${pk}/${encodeURIComponent(slug)}`,
      });
    }
  });

  it("links a release by its naddr when its d-tag can't be one path segment", () => {
    for (const slug of ["", "a/b", "a\\b", "..", "x".repeat(101)]) {
      const link = buildMusicLink(`33123:${pk}:${slug}`);
      expect(link, slug).toMatch(new RegExp(`^${PUBLIC_WEB_ORIGIN}/naddr1`));
      expect(parsePlatformLink(link), slug).toMatchObject({ type: "address", kind: 33123, pubkey: pk, identifier: slug });
    }
    expect(buildMusicLink(`33123:${pk}:${"x".repeat(100)}`)).toContain("/music/album/");
    // Half of a surrogate pair is no text at all: a link all the same, not an error.
    expect(buildMusicLink(`33123:${pk}:a${String.fromCharCode(0xd800)}b`)).toContain("/naddr1");
    expect(buildMusicLink(`33123:${pk}:${String.fromCodePoint(0x1f3b5)}`)).toContain("/music/album/");
  });

  it("links a release by its event when its d-tag is too long for an naddr", () => {
    const id = "e".repeat(64);
    // 255 bytes is the most an naddr holds; "é" takes two of them.
    expect(buildMusicLink(`31683:${pk}:${"é".repeat(127)}`, id)).toContain("/naddr1");
    for (const slug of ["x".repeat(256), "é".repeat(128)]) {
      expect(parsePlatformLink(buildMusicLink(`31683:${pk}:${slug}`, id)), slug).toMatchObject({ type: "event", id });
    }
  });
});
