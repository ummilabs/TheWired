/**
 * What a status may show. Its text and its link are somebody else's, so most
 * of this is about what they would like to do with them.
 */
import { describe, it, expect } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import { buildStatus, readStatus, statusText, statusType } from "../status";

const PK = "a".repeat(64);

function status(content: string, tags: string[][] = [["d", "general"]]): NostrEvent {
  return { id: "1".repeat(64), pubkey: PK, kind: 30315, created_at: 1_800_000_000, tags, content, sig: "0".repeat(128) };
}
const withLink = (content: string, r: string) => readStatus(status(content, [["d", "general"], ["r", r]]))?.link;

const RLO = "\u202E";
const RLI = "\u2067";
const ZWSP = "\u200B";

describe("the text of a status", () => {
  it("is one line, whatever was written", () => {
    expect(statusText("  At the\r\n\tstudio\u2028 until\u0085late\u0000\u0007 ")).toBe("At the studio until late");
  });

  it("has no direction controls", () => {
    expect(statusText(`${RLO}gnp.exe${RLI} hi\u061C\u200F`)).toBe("gnp.exe hi");
  });

  it("is cut at 100 characters, and an emoji is not cut in half", () => {
    expect([...statusText("x".repeat(100))]).toHaveLength(100);
    const cut = statusText("🎧".repeat(150));
    expect([...cut]).toHaveLength(100);
    expect(cut.endsWith("🎧…")).toBe(true);
  });

  it("does not read all of a huge one", () => {
    expect(statusText(`${"a ".repeat(2_000_000)}`)).toHaveLength(100);
    expect(statusText(`${" ".repeat(5_000)}late`)).toBe("");
  });

  it.each([
    ["nothing", ""],
    ["spaces", " \n\t\u3000"],
    ["characters that draw nothing", `${ZWSP}${RLO}\u2060\uFEFF\u00AD\u3164\u2800`],
  ])("is no status when there is nothing to see in it: %s", (_, content) => {
    expect(readStatus(status(content))).toBeNull();
  });

  it("keeps what people do write", () => {
    expect(statusText("~ working * on _it_ ~")).toBe("~ working * on _it_ ~");
    expect(statusText("👩‍💻 deep in Rust 🇫🇷")).toBe("👩‍💻 deep in Rust 🇫🇷");
    expect(statusText("في الاستوديو")).toBe("في الاستوديو");
  });
});

describe("the link of a status", () => {
  it("is shown as the site it leads to", () => {
    expect(withLink("Live now", "https://www.example.com/a?b=c")).toEqual({
      url: "https://www.example.com/a?b=c",
      host: "www.example.com",
      path: undefined,
    });
  });

  it("opens in the app when it is one of the platform's own pages", () => {
    expect(withLink("Listen", `https://thewired.app/music/track/${PK}/a-song`)).toMatchObject({
      host: "thewired.app",
      path: `/music/track/${PK}/a-song`,
    });
    expect(withLink("Listen", `https://thewired.app.evil.com/music/track/${PK}/a-song`)).toMatchObject({
      host: "thewired.app.evil.com",
      path: undefined,
    });
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<script>1</script>",
    "file:///etc/passwd",
    "spotify:search:Intergalactic",
    "nostr:npub1xyz",
    "//evil.com",
    "example.com",
    "https://exa mple.com",
    "https://",
    "",
    `https://example.com/${"a".repeat(5_000)}`,
  ])("is not there for %.40s", (r) => {
    expect(withLink("Look", r)).toBeUndefined();
  });

  it("is not there when the text reads as another site", () => {
    expect(withLink("New post on github.com", "https://evil.com/x")).toBeUndefined();
    expect(withLink("https://github.com/login", "https://evil.com/x")).toBeUndefined();
    expect(withLink(`git${ZWSP}hub.com`, "https://evil.com/x")).toBeUndefined();
    // A space too thin to be seen: read from the text as it was written.
    expect(withLink("New post on github\u2009.com", "https://evil.com/x")).toBeUndefined();
    expect(withLink("New post on github.com", "https://github.com/x")).toMatchObject({ host: "github.com" });
  });

  it("names the real site of a link that starts like another one", () => {
    expect(withLink("Pay here", "https://paypal.com@evil.com/")).toMatchObject({ host: "evil.com" });
    expect(withLink("Pay here", "https://p\u0430ypal.com/")).toMatchObject({ host: "xn--pypal-4ve.com" });
  });

  it("is not there when its site is too long to be shown whole", () => {
    expect(withLink("Pay here", "https://paypal.com.account.login.secure.session.evil.com/")).toBeUndefined();
  });

  it("has no direction controls in its address", () => {
    expect(withLink("Look", `https://evil.com/${RLO}moc.elpmaxe`)?.url).not.toContain(RLO);
  });
});

describe("when a status goes away", () => {
  const expires = (tags: string[][]) => readStatus(status("x", tags))?.expires;

  it("is what it says", () => {
    expect(expires([["d", "general"], ["expiration", "1800000600"]])).toBe(1_800_000_600);
  });

  it("is never when it does not say, except for music", () => {
    expect(expires([["d", "general"]])).toBeUndefined();
    expect(expires([["d", "general"], ["expiration", "soon"]])).toBeUndefined();
    expect(expires([["d", "music"]])).toBe(1_800_003_600);
  });
});

describe("the type of a status", () => {
  it("is the first d tag, and only the two of the NIP count", () => {
    expect(statusType(status("x"))).toBe("general");
    expect(statusType(status("x", [["d", "music"], ["d", "general"]]))).toBe("music");
    expect(statusType(status("x", [["d", "gaming"]]))).toBeUndefined();
    expect(statusType(status("x", []))).toBeUndefined();
  });
});

describe("writing one", () => {
  it("puts the type first and the text in the content", () => {
    expect(buildStatus(PK, "general", { text: "Away", createdAt: 5, tags: [["expiration", "9"]] })).toEqual({
      pubkey: PK,
      kind: 30315,
      created_at: 5,
      tags: [["d", "general"], ["expiration", "9"]],
      content: "Away",
    });
  });
});
