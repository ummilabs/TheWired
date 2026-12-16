import { describe, it, expect } from "vitest";
import { nip19 } from "nostr-tools";
import { decodeEntityRef, parsePlatformLink } from "../platformLinks";

/**
 * Links to the platform's own web hosts (thewired.app, and soot.win where soot
 * shares) are in-app content: posts become embedded cards like a `nostr:` ref,
 * and profile / space / music / invite links open inside the app.
 */

const ID = "e".repeat(64);
const PK = "a".repeat(64);
const HOSTS = ["https://thewired.app", "https://soot.win"];

const nevent = nip19.neventEncode({ id: ID, author: PK, kind: 1, relays: ["wss://relay.thewired.app"] });
const note1 = nip19.noteEncode(ID);
const naddr = nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "my-post", relays: ["wss://nos.lol"] });
const npub = nip19.npubEncode(PK);
const nprofile = nip19.nprofileEncode({ pubkey: PK, relays: ["wss://nos.lol"] });

describe("decodeEntityRef", () => {
  it("reads hex, note1, nevent1 and naddr1 as event targets", () => {
    expect(decodeEntityRef(ID)).toEqual({ type: "event", id: ID });
    expect(decodeEntityRef(ID.toUpperCase())).toEqual({ type: "event", id: ID });
    expect(decodeEntityRef(note1)).toEqual({ type: "event", id: ID });
    expect(decodeEntityRef(nevent)).toEqual({
      type: "event",
      id: ID,
      author: PK,
      kind: 1,
      relays: ["wss://relay.thewired.app"],
    });
    expect(decodeEntityRef(naddr)).toEqual({
      type: "address",
      kind: 30023,
      pubkey: PK,
      identifier: "my-post",
      relays: ["wss://nos.lol"],
    });
  });

  it("reads profiles only where asked", () => {
    expect(decodeEntityRef(npub)).toEqual({ type: "profile", pubkey: PK });
    expect(decodeEntityRef(nprofile)).toEqual({ type: "profile", pubkey: PK, relays: ["wss://nos.lol"] });
    expect(decodeEntityRef(PK, "profile")).toEqual({ type: "profile", pubkey: PK });
  });

  it("reads an all-uppercase entity (bech32 is case-insensitive) but not a mixed-case one", () => {
    expect(decodeEntityRef(note1.toUpperCase())).toEqual({ type: "event", id: ID });
    expect(decodeEntityRef(npub.toUpperCase())).toEqual({ type: "profile", pubkey: PK });
    const mixed = `${note1.slice(0, 10)}${note1.slice(10).toUpperCase()}`;
    expect(decodeEntityRef(mixed)).toBeNull();
    expect(parsePlatformLink(`https://thewired.app/${nevent.toUpperCase()}`)).toMatchObject({ type: "event", id: ID });
  });

  it("refuses secrets and garbage", () => {
    const nsec = nip19.nsecEncode(new Uint8Array(32).fill(7));
    expect(decodeEntityRef(nsec)).toBeNull();
    expect(decodeEntityRef("note1notreallybech32")).toBeNull();
    expect(decodeEntityRef("abc")).toBeNull();
    expect(decodeEntityRef("")).toBeNull();
  });
});

describe.each(HOSTS)("parsePlatformLink on %s", (origin) => {
  it("turns bare post entities into embed targets", () => {
    expect(parsePlatformLink(`${origin}/${nevent}`)).toEqual({
      type: "event",
      id: ID,
      author: PK,
      kind: 1,
      relays: ["wss://relay.thewired.app"],
    });
    expect(parsePlatformLink(`${origin}/${note1}`)).toEqual({ type: "event", id: ID });
    expect(parsePlatformLink(`${origin}/${naddr}`)).toEqual({
      type: "address",
      kind: 30023,
      pubkey: PK,
      identifier: "my-post",
      relays: ["wss://nos.lol"],
    });
  });

  it("reads /note/<id> and /article/<ref>", () => {
    expect(parsePlatformLink(`${origin}/note/${ID}`)).toEqual({ type: "event", id: ID });
    expect(parsePlatformLink(`${origin}/note/${note1}`)).toEqual({ type: "event", id: ID });
    expect(parsePlatformLink(`${origin}/note/${nevent}`)).toMatchObject({ type: "event", id: ID });
    expect(parsePlatformLink(`${origin}/article/${naddr}`)).toMatchObject({ type: "address", identifier: "my-post" });
    expect(parsePlatformLink(`${origin}/article/${ID}`)).toEqual({ type: "event", id: ID });
  });

  it("opens profiles in the app", () => {
    const expected = { type: "profile", pubkey: PK, path: `/profile/${PK}` };
    expect(parsePlatformLink(`${origin}/profile/${PK}`)).toEqual(expected);
    expect(parsePlatformLink(`${origin}/profile/${npub}`)).toEqual(expected);
    expect(parsePlatformLink(`${origin}/${npub}`)).toEqual(expected);
    expect(parsePlatformLink(`${origin}/${nprofile}`)).toEqual(expected);
  });

  it("opens spaces and channels in the app", () => {
    expect(parsePlatformLink(`${origin}/space/abc123`)).toEqual({
      type: "space",
      spaceId: "abc123",
      path: "/space/abc123",
    });
    expect(parsePlatformLink(`${origin}/space/abc123/channel/ch_9`)).toEqual({
      type: "space",
      spaceId: "abc123",
      channelId: "ch_9",
      path: "/space/abc123/channel/ch_9",
    });
    expect(parsePlatformLink(`${origin}/space/abc123/feed/notes/ch_9`)).toEqual({
      type: "space",
      spaceId: "abc123",
      channelId: "ch_9",
      path: "/space/abc123/channel/ch_9",
    });
    expect(parsePlatformLink(`${origin}/space/abc123/channel/ch_9?m=${ID}`)).toMatchObject({
      path: "/space/abc123/channel/ch_9",
    });
  });

  it("opens invites and music in the app", () => {
    expect(parsePlatformLink(`${origin}/invite/AbC123`)).toEqual({ type: "invite", code: "AbC123" });
    expect(parsePlatformLink(`${origin}/invite/AbC123/space-1`)).toEqual({
      type: "invite",
      code: "AbC123",
      spaceId: "space-1",
    });
    expect(parsePlatformLink(`${origin}/music/album/${PK}/my-album`)).toEqual({
      type: "music",
      path: `/music/album/${PK}/my-album`,
    });
  });

  it("accepts the www. host and a trailing slash", () => {
    const www = origin.replace("https://", "https://www.");
    expect(parsePlatformLink(`${www}/${note1}`)).toEqual({ type: "event", id: ID });
    expect(parsePlatformLink(`${origin}/${note1}/`)).toEqual({ type: "event", id: ID });
  });

  it("leaves other pages on the host alone", () => {
    expect(parsePlatformLink(`${origin}/`)).toBeNull();
    expect(parsePlatformLink(`${origin}/privacy`)).toBeNull();
    expect(parsePlatformLink(`${origin}/download`)).toBeNull();
    expect(parsePlatformLink(`${origin}/note/not-an-id`)).toBeNull();
    expect(parsePlatformLink(`${origin}/profile/not-a-key`)).toBeNull();
    expect(parsePlatformLink(`${origin}/music/album/not-a-key/x`)).toBeNull();
    expect(parsePlatformLink(`${origin}/${nip19.nsecEncode(new Uint8Array(32).fill(7))}`)).toBeNull();
  });
});

describe("parsePlatformLink leaves non-platform URLs untouched", () => {
  it.each([
    `https://example.com/${nevent}`,
    `https://njump.me/${nevent}`,
    `https://primal.net/e/${note1}`,
    `https://thewired.app.evil.com/${nevent}`,
    `https://evilthewired.app/${nevent}`,
    `https://soot.win.example/${nevent}`,
    `http://thewired.app/${nevent}`,
    `https://thewired.app:8443/${nevent}`,
    `nostr:${nevent}`,
    "not a url",
  ])("%s", (url) => {
    expect(parsePlatformLink(url)).toBeNull();
  });
});
