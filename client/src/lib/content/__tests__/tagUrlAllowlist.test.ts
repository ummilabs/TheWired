/** A URL from an event tag reaches a parsed object only as http(s). */
import { describe, it, expect } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import { parseEmojiSetEvent, parseUserEmojiListEvent } from "@/features/emoji/emojiSetParser";
import { parseLongFormEvent } from "@/features/longform/useLongForm";
import { parseImetaTags, parseVideoEvent } from "@/features/media/imetaParser";
import { parseAlbumEvent } from "@/features/music/albumParser";
import { parsePlaylistEvent } from "@/features/music/playlistParser";
import { parseTrackEvent } from "@/features/music/trackParser";
import { imetaByUrl, imetaFor } from "@/lib/media/eventMedia";
import { parseContent } from "../parseContent";

const event = (tags: string[][], content = ""): NostrEvent => ({
  id: "1".repeat(64),
  pubkey: "ab".repeat(32),
  created_at: 1,
  kind: 1,
  tags: [["d", "x"], ...tags],
  content,
  sig: "",
});

const GOOD = "https://media.example/a.png";
const DEV = "http://localhost:9080/a.png";
const BAD = ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "//media.example/a.png", "a.png"];

describe("image tags", () => {
  const readers: [string, (url: string) => string | undefined][] = [
    ["article", (u) => parseLongFormEvent(event([["image", u]])).image],
    ["track", (u) => parseTrackEvent(event([["image", u]])).imageUrl],
    ["album", (u) => parseAlbumEvent(event([["image", u]])).imageUrl],
    ["playlist", (u) => parsePlaylistEvent(event([["image", u]])).imageUrl],
    ["emoji set", (u) => parseEmojiSetEvent(event([["image", u]])).image],
    ["video thumbnail", (u) => parseVideoEvent(event([["thumb", u]])).thumbnail],
    ["custom emoji in a set", (u) => parseEmojiSetEvent(event([["emoji", "cat", u]])).emojis[0]?.url],
    ["custom emoji in a list", (u) => parseUserEmojiListEvent(event([["emoji", "cat", u]])).emojis[0]?.url],
    [
      "custom emoji in text",
      (u) => {
        const seg = parseContent(":cat:", [["emoji", "cat", u]]).find((s) => s.type === "custom-emoji");
        return seg && "url" in seg ? (seg.url as string) : undefined;
      },
    ],
    ["imeta url", (u) => parseImetaTags(event([["imeta", `url ${u}`, "m video/mp4"]]))[0]?.url],
    [
      "imeta fallback",
      (u) => imetaFor(imetaByUrl([["imeta", `url ${GOOD}`, `fallback ${u}`]]), GOOD)?.fallbacks[0],
    ],
  ];

  it.each(readers)("%s: http(s) passes, anything else is dropped", (_name, read) => {
    expect(read(GOOD)).toBe(GOOD);
    expect(read(DEV)).toBe(DEV);
    for (const url of BAD) expect(read(url)).toBeUndefined();
  });

  it("a track without a mime type does not fall back to a bad URL", () => {
    expect(parseTrackEvent(event([["imeta", "url javascript:alert(1)"]])).variants).toEqual([]);
    expect(parseTrackEvent(event([["imeta", `url ${GOOD}`]])).variants[0].url).toBe(GOOD);
  });
});
