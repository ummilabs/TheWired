import { describe, expect, it } from "vitest";
import { newReleaseSlug, type DraftSlugs } from "../releaseSlug";

const RANDOM = /^[0-9a-z]{16}$/;

describe("the address of a new release", () => {
  it("is named after the title only when the release is public", () => {
    const drafts: DraftSlugs = new Map();
    expect(newReleaseSlug("Night Drive (Demo)", "public", drafts)).toBe("night-drive-demo");
    for (const visibility of ["private", "space", "local"] as const) {
      const slug = newReleaseSlug("Night Drive (Demo)", visibility, new Map());
      expect(slug).toMatch(RANDOM);
      expect(slug).not.toContain("night");
    }
  });

  it("stays the same when a form is sent again, and differs between drafts", () => {
    const drafts: DraftSlugs = new Map();
    const album = newReleaseSlug("Demo", "private", drafts);
    const first = newReleaseSlug("Demo", "private", drafts, "track-1");
    const second = newReleaseSlug("Demo", "private", drafts, "track-2");
    expect(newReleaseSlug("Demo (renamed)", "private", drafts)).toBe(album);
    expect(newReleaseSlug("Demo", "private", drafts, "track-1")).toBe(first);
    expect(new Set([album, first, second]).size).toBe(3);

    drafts.clear();
    expect(newReleaseSlug("Demo", "private", drafts)).not.toBe(album);
  });

  it("gives public titles with no letters to use an address of their own", () => {
    const a = newReleaseSlug("夜", "public", new Map());
    const b = newReleaseSlug("海", "public", new Map());
    expect(a).toMatch(RANDOM);
    expect(b).not.toBe(a);
  });
});
