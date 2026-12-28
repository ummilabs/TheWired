import { describe, it, expect } from "vitest";
import { nip19 } from "nostr-tools";
import { contentParser, parseContent, type ContentSegment } from "../parseContent";

/** The relays a post names for what it refers to: every one of them is dialed
 *  by everybody who sees the post, so there are few per post. */

const id = (n: number) => n.toString(16).padStart(64, "0");
const relays = (n: number) => [0, 1, 2, 3].map((i) => `wss://r${4 * n + i}.example.com`);
const note = (n: number, from = relays(n)) => `nostr:${nip19.neventEncode({ id: id(n), relays: from })}`;
const article = (n: number, from = relays(n)) =>
  `nostr:${nip19.naddrEncode({ kind: 30023, pubkey: "a".repeat(64), identifier: `a${n}`, relays: from })}`;
const hintsOf = (segments: ContentSegment[]) =>
  segments.flatMap((s) => (s.type === "event-ref" || s.type === "addr-ref" ? (s.relays ?? []) : []));

describe("parseContent — relay hints", () => {
  it("takes six relays at most from a post, three for one reference, whatever it refers to", () => {
    const post = Array.from({ length: 100 }, (_, n) =>
      n % 3 === 0 ? note(n) : n % 3 === 1 ? article(n) : `https://thewired.app/${note(n).slice("nostr:".length)}`,
    ).join(" ");
    const segments = parseContent(post);
    expect(segments.filter((s) => s.type === "event-ref" || s.type === "addr-ref")).toHaveLength(100);
    expect(hintsOf(segments)).toEqual([...relays(0).slice(0, 3), ...relays(1).slice(0, 3)]);
  });

  it("counts a post that is read in pieces as one, and the next post for itself", () => {
    const read = contentParser();
    const pieces = Array.from({ length: 10 }, (_, n) => hintsOf(read(note(n))));
    expect(pieces.flat()).toHaveLength(6);
    expect(hintsOf(read(note(0)))).toEqual(pieces[0]); // read again: the same answer
    expect(hintsOf(parseContent(note(50)))).toHaveLength(3);
  });

  it("does not count a relay twice, nor one that is not dialed anyway", () => {
    const own = "wss://author.example.com";
    const post = [note(0, ["ws://192.168.0.10", "wss://127.0.0.1", own]), ...[1, 2, 3, 4, 5, 6].map((n) => note(n, [own, `wss://x${n}.example.com`]))];
    const segments = parseContent(post.join(" "));
    expect(hintsOf(segments).filter((url) => url === own)).toHaveLength(7);
    expect(new Set(hintsOf(segments)).size).toBe(6);
  });
});
