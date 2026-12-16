import { describe, it, expect } from "vitest";
import { nip19 } from "nostr-tools";
import { parseContent } from "../parseContent";
import { splitMessageSegments } from "../messageLayout";

/**
 * A post link pasted from soot (soot.win) or from The Wired (thewired.app)
 * renders as the same embedded card a `nostr:` ref does; other links on those
 * hosts open in the app; every other URL stays a plain link.
 */

const ID = "e".repeat(64);
const PK = "a".repeat(64);
const nevent = nip19.neventEncode({ id: ID, author: PK, kind: 1, relays: ["wss://relay.thewired.app"] });
const naddr = nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "my-post", relays: [] });

describe.each(["https://thewired.app", "https://soot.win"])("parseContent with %s links", (origin) => {
  it("embeds a shared note the way a nostr: ref is embedded", () => {
    const fromLink = parseContent(`look ${origin}/${nevent} wow`);
    const fromRef = parseContent(`look nostr:${nevent} wow`);
    expect(fromLink).toEqual(fromRef);
    expect(fromLink[1]).toEqual({
      type: "event-ref",
      id: ID,
      author: PK,
      kind: 1,
      relays: ["wss://relay.thewired.app"],
    });
  });

  it("embeds an article and the /note/ and /article/ paths", () => {
    expect(parseContent(`${origin}/${naddr}`)).toEqual([
      { type: "addr-ref", kind: 30023, pubkey: PK, identifier: "my-post", relays: [] },
    ]);
    expect(parseContent(`${origin}/note/${ID}`)).toEqual([{ type: "event-ref", id: ID }]);
    expect(parseContent(`${origin}/note/${nip19.noteEncode(ID)}`)).toEqual([{ type: "event-ref", id: ID }]);
    expect(parseContent(`${origin}/article/${naddr}`)).toEqual([
      { type: "addr-ref", kind: 30023, pubkey: PK, identifier: "my-post", relays: [] },
    ]);
  });

  it("makes profile, space and music links in-app links", () => {
    expect(parseContent(`${origin}/profile/${PK}`)).toEqual([
      { type: "app-link", url: `${origin}/profile/${PK}`, path: `/profile/${PK}` },
    ]);
    expect(parseContent(`${origin}/space/abc/channel/ch1`)).toEqual([
      { type: "app-link", url: `${origin}/space/abc/channel/ch1`, path: "/space/abc/channel/ch1" },
    ]);
    expect(parseContent(`${origin}/music/track/${PK}/song`)).toEqual([
      { type: "app-link", url: `${origin}/music/track/${PK}/song`, path: `/music/track/${PK}/song` },
    ]);
  });

  it("keeps invite links as invite cards", () => {
    expect(parseContent(`${origin}/invite/AbC123/space-1`)).toEqual([
      { type: "invite", code: "AbC123", spaceId: "space-1" },
    ]);
  });

  it("lifts a shared note out of a chat message as a card", () => {
    const { flow, attachments } = splitMessageSegments(parseContent(`read this\n${origin}/${nevent}`));
    expect(flow).toEqual([{ type: "text", text: "read this" }]);
    expect(attachments).toEqual([expect.objectContaining({ type: "event-ref", id: ID })]);
  });

  it("leaves other pages on the host as plain links", () => {
    expect(parseContent(`${origin}/privacy`)).toEqual([{ type: "url", url: `${origin}/privacy` }]);
  });
});

describe("parseContent leaves non-platform links untouched", () => {
  it.each([
    `https://njump.me/${nevent}`,
    `https://example.com/note/${ID}`,
    `https://thewired.app.evil.com/${nevent}`,
    `https://example.com/profile/${PK}`,
  ])("%s", (url) => {
    expect(parseContent(url)).toEqual([{ type: "url", url }]);
  });
});
