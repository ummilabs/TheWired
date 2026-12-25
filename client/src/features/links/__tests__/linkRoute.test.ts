import { describe, it, expect } from "vitest";
import { nip19 } from "nostr-tools";
import { routeForLink } from "../linkRoute";

const ID = "0f".repeat(32);
const AUTHOR = "ab".repeat(32);
const RELAYS = ["wss://relay.stranger.example"];

const address = (kind: number, identifier = "my first one") =>
  nip19.naddrEncode({ kind, pubkey: AUTHOR, identifier, relays: RELAYS });

describe("links from outside the app: where they lead", () => {
  it.each([
    ["a note", `nostr:${nip19.noteEncode(ID)}`, `/note/${ID}`],
    ["an event", `nostr:${nip19.neventEncode({ id: ID, relays: RELAYS, author: AUTHOR, kind: 1 })}`, `/note/${ID}`],
    ["an article by event id", `nostr:${nip19.neventEncode({ id: ID, kind: 30023 })}`, `/article/${ID}`],
    ["a person", `nostr:${nip19.npubEncode(AUTHOR)}`, `/profile/${AUTHOR}`],
    ["a person with relays", `nostr:${nip19.nprofileEncode({ pubkey: AUTHOR, relays: RELAYS })}`, `/profile/${AUTHOR}`],
    ["a track", `nostr:${address(31683)}`, `/music/track/${AUTHOR}/my%20first%20one`],
    ["an album", `nostr:${address(33123)}`, `/music/album/${AUTHOR}/my%20first%20one`],
    ["a playlist", `nostr:${address(30119)}`, `/music/playlist/${AUTHOR}/my%20first%20one`],
    ["the path of a share link", `thewired:${nip19.noteEncode(ID)}`, `/note/${ID}`],
    ["the same with slashes", `thewired://${nip19.noteEncode(ID)}/`, `/note/${ID}`],
    ["a note by its id", `thewired:note/${ID}`, `/note/${ID}`],
    ["a space", "thewired:space/music-lovers", "/space/music-lovers"],
    ["a channel", "thewired://space/music-lovers/channel/general", "/space/music-lovers/channel/general"],
    ["a shared song", `thewired:music/track/${AUTHOR}/one%2Ftwo`, `/music/track/${AUTHOR}/one%2Ftwo`],
    ["an invite", "thewired:invite/Ab_c-1", "/invite/Ab_c-1"],
    ["an invite that names its space", "thewired://invite/Ab_c-1/e2e1-00ff", "/invite/Ab_c-1/e2e1-00ff"],
    ["capital letters, as in a QR code", `NOSTR:${nip19.noteEncode(ID).toUpperCase()}`, `/note/${ID}`],
  ])("%s", (_what, link, route) => {
    expect(routeForLink(link)).toBe(route);
  });

  it("an article keeps its address and loses the relays the link names", () => {
    const route = routeForLink(`nostr:${address(30023)}`);
    const { data } = nip19.decode(route!.replace("/article/", ""));
    expect(data).toEqual({ kind: 30023, pubkey: AUTHOR, identifier: "my first one", relays: [] });
  });

  it.each([
    ["the settings", "thewired:settings"],
    ["the relay list", "thewired://relays"],
    ["the editor", "thewired:write"],
    ["the editor with an article", `thewired:write/${address(30023)}`],
    ["a conversation", `thewired:dm/${AUTHOR}`],
    ["the start page", "thewired:"],
    ["the start page with slashes", "thewired://"],
    ["a way out of the path", "thewired:note/../settings"],
    ["another host", "thewired:@evil.example/settings"],
    ["a kind the app has no page for", `nostr:${address(30078)}`],
    ["a private key", `nostr:${nip19.nsecEncode(new Uint8Array(32).fill(1))}`],
    ["a damaged entity", `nostr:${nip19.noteEncode(ID).slice(0, -1)}`],
    ["an invite code with other characters", "thewired:invite/a%20b"],
    ["a web page", `https://thewired.app/note/${ID}`],
    ["a script", "javascript:alert(1)"],
    ["nothing", ""],
  ])("leads nowhere: %s", (_what, link) => {
    expect(routeForLink(link)).toBeNull();
  });
});
