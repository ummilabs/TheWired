import { describe, expect, it } from "vitest";
import { PROJECT_NOTICE_KEYS, PROJECT_NOTICE_LINKS, PROJECT_NOTICE_MIRRORS } from "@ishtarservices/shared-types/notices";
import { archFromRust, platformFromOs, platformFromUserAgent } from "../noticeAudience";
import { isInert, noticeConfig, testNoticeConfig } from "../noticeConfig";

const KEY = "ab".repeat(32);

describe("the pinned configuration", () => {
  // Vitest does not expose VITE_ variables (envPrefix is TEST_), so this is
  // what a build with no stand-in key resolves to.
  it("is the shared constants, and nothing else", () => {
    const config = noticeConfig();
    expect(config.keys).toBe(PROJECT_NOTICE_KEYS);
    expect(config.links).toBe(PROJECT_NOTICE_LINKS);
    expect(config.mirrors).toBe(PROJECT_NOTICE_MIRRORS);
    expect(noticeConfig()).toBe(config);
  });

  it("is inert exactly while no key is pinned", () => {
    expect(isInert({ ...noticeConfig(), keys: { signing: [], recovery: null } })).toBe(true);
    expect(isInert({ ...noticeConfig(), keys: { signing: [KEY], recovery: null } })).toBe(false);
    expect(isInert({ ...noticeConfig(), keys: { signing: [], recovery: KEY } })).toBe(false);
  });

  it("every mirror is https", () => {
    for (const mirror of PROJECT_NOTICE_MIRRORS) expect(mirror).toMatch(/^https:\/\//);
  });
});

describe("the development stand-in", () => {
  it("needs a well-formed public key", () => {
    expect(testNoticeConfig({}, "ws://localhost:7797")).toBeNull();
    expect(testNoticeConfig({ pubkey: "" }, "ws://localhost:7797")).toBeNull();
    expect(testNoticeConfig({ pubkey: "npub1xyz" }, "ws://localhost:7797")).toBeNull();
    expect(testNoticeConfig({ pubkey: KEY.toUpperCase() }, "ws://localhost:7797")).toBeNull();
    expect(testNoticeConfig({ pubkey: `${KEY}00` }, "ws://localhost:7797")).toBeNull();
  });

  it("replaces the pin with that one key and never contacts the real mirror", () => {
    const config = testNoticeConfig({ pubkey: KEY }, "ws://localhost:7797");
    expect(config).toEqual({
      keys: { signing: [KEY], recovery: null },
      links: PROJECT_NOTICE_LINKS,
      relay: "ws://localhost:7797",
      mirrors: [],
    });
  });

  it("can stand in for the recovery key too, with a second, different key", () => {
    const other = "cd".repeat(32);
    const keys = (recovery: string) => testNoticeConfig({ pubkey: KEY, recovery }, "ws://x")?.keys;
    expect(keys(other)).toEqual({ signing: [KEY], recovery: other });
    expect(keys(KEY)).toEqual({ signing: [KEY], recovery: null });
    expect(keys("nope")).toEqual({ signing: [KEY], recovery: null });
  });

  it("takes a mirror only on this machine", () => {
    const mirrors = (mirror: string) => testNoticeConfig({ pubkey: KEY, mirror }, "ws://localhost:7797")?.mirrors;
    expect(mirrors("http://localhost:8799/notices.json")).toEqual(["http://localhost:8799/notices.json"]);
    expect(mirrors("http://127.0.0.1:8799/n.json")).toEqual(["http://127.0.0.1:8799/n.json"]);
    expect(mirrors("https://example.com/notices.json")).toEqual([]);
    expect(mirrors("http://localhost.example.com:80/x")).toEqual([]);
    expect(mirrors("http://localhost:8799/x?y=1")).toEqual([]);
  });

  it("can allow one space id for links, and only a well-formed one", () => {
    expect(testNoticeConfig({ pubkey: KEY, space: "wired-hq" }, "ws://x")?.links.spaces.ids).toEqual(["wired-hq"]);
    expect(testNoticeConfig({ pubkey: KEY, space: "a/b" }, "ws://x")?.links.spaces.ids).toEqual([]);
    expect(testNoticeConfig({ pubkey: KEY, space: "wired-hq" }, "ws://x")?.links.site).toBe(PROJECT_NOTICE_LINKS.site);
  });
});

describe("which app this is", () => {
  it("maps the native side's names to notice names", () => {
    expect(platformFromOs("windows")).toBe("windows");
    expect(platformFromOs("macos")).toBe("macos");
    expect(platformFromOs("linux")).toBe("linux");
    expect(platformFromOs("ios")).toBe("unknown");
    expect(platformFromOs(undefined)).toBe("unknown");
    expect(archFromRust("x86_64")).toBe("x64");
    expect(archFromRust("aarch64")).toBe("arm64");
    expect(archFromRust("x86")).toBeNull();
    expect(archFromRust(7)).toBeNull();
  });

  it("falls back to the user agent for the platform", () => {
    expect(platformFromUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131")).toBe("windows");
    expect(platformFromUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toBe("macos");
    expect(platformFromUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15")).toBe("linux");
    expect(platformFromUserAgent("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36")).toBe("unknown");
    expect(platformFromUserAgent("")).toBe("unknown");
  });
});
