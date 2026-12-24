import { describe, it, expect } from "vitest";
import { matchEmbed } from "../embedPatterns";

const ID = "dQw4w9WgXcQ";

describe("matchEmbed", () => {
  it("reads each platform's own addresses", () => {
    const own: [string, string, string][] = [
      [`https://www.youtube.com/watch?v=${ID}`, "youtube", ID],
      [`https://m.youtube.com/watch?app=desktop&v=${ID}&t=4`, "youtube", ID],
      [`https://youtube.com/shorts/${ID}`, "youtube", ID],
      [`http://youtu.be/${ID}?si=abc`, "youtube", ID],
      [`https://WWW.YouTube.com/watch?v=${ID}`, "youtube", ID],
      ["https://x.com/someone/status/123", "twitter", "123"],
      ["https://mobile.twitter.com/someone/status/123", "twitter", "123"],
      ["https://open.spotify.com/track/abc123?si=x", "spotify", "abc123"],
      ["https://www.tiktok.com/@some.one/video/123", "tiktok", "123"],
      ["https://www.instagram.com/reel/abc_-1/", "instagram", "abc_-1"],
      ["https://tenor.com/view/a-cat-123", "tenor", "123"],
    ];
    for (const [url, platform, id] of own) {
      expect(matchEmbed(url)).toMatchObject({ platform, id, originalUrl: url });
    }
  });

  it("does not read a platform's address inside another site's: the card would open that site", () => {
    const paths = [
      `youtube.com/watch?v=${ID}`,
      `youtu.be/${ID}`,
      "x.com/someone/status/123",
      "open.spotify.com/track/abc123",
      "tiktok.com/@someone/video/123",
      "instagram.com/p/abc",
      "tenor.com/view/a-cat-123",
    ];
    for (const path of paths) {
      for (const url of [
        `https://evil.example/${path}`,
        `https://evil.example/login?next=https://${path}`,
        `https://evil.example/#${path}`,
        `https://evil-${path}`,
        `https://evil.example\\.${path}`,
        `https://evil.example/@${path}`,
      ]) {
        expect([url, matchEmbed(url)]).toEqual([url, null]);
      }
      // The platform's name as a login in front of the real host.
      expect(matchEmbed(`https://${path.replace("/", "@evil.example/")}`)).toBeNull();
    }
  });

  it("is null for what is not a web address", () => {
    for (const url of ["", `youtube.com/watch?v=${ID}`, `javascript:youtube.com/watch?v=${ID}`, "https://"]) {
      expect(matchEmbed(url)).toBeNull();
    }
  });
});
