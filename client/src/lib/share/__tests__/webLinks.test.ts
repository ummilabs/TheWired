import { describe, it, expect } from "vitest";
import { nip19 } from "nostr-tools";
import {
  addressNostrRef,
  addressWebLink,
  eventNostrRef,
  eventWebLink,
  isPublicWssRelay,
  shareRelayHints,
} from "../webLinks";
import { PUBLIC_RELAY_HINT, PUBLIC_WEB_ORIGIN, resolvePublicRelayHint } from "@/lib/publicLinks";

/**
 * A copied post link is opened on other devices (soot, a browser, another
 * nostr client), so it is an https link on the public web origin carrying a
 * NIP-19 entity, with relay hints anyone can dial.
 */

const ID = "e".repeat(64);
const PK = "a".repeat(64);

function note(over: Partial<{ id: string; pubkey: string; kind: number; tags: string[][] }> = {}) {
  return { id: ID, pubkey: PK, kind: 1, tags: [] as string[][], ...over };
}

describe("resolvePublicRelayHint", () => {
  it("defaults to the platform relay", () => {
    expect(resolvePublicRelayHint(undefined)).toBe("wss://relay.thewired.app");
    expect(PUBLIC_RELAY_HINT).toBe("wss://relay.thewired.app");
  });

  it("takes a public wss override", () => {
    expect(resolvePublicRelayHint("wss://relay.staging.thewired.app/")).toBe("wss://relay.staging.thewired.app");
  });

  it("refuses a dev ws:// or private relay", () => {
    expect(resolvePublicRelayHint("ws://localhost:7777")).toBe("wss://relay.thewired.app");
    expect(resolvePublicRelayHint("ws://192.168.1.20:7777")).toBe("wss://relay.thewired.app");
    expect(resolvePublicRelayHint("wss://localhost:7777")).toBe("wss://relay.thewired.app");
    expect(resolvePublicRelayHint("not a url")).toBe("wss://relay.thewired.app");
  });
});

describe("isPublicWssRelay", () => {
  it("accepts public wss relays", () => {
    expect(isPublicWssRelay("wss://relay.damus.io")).toBe(true);
    expect(isPublicWssRelay("wss://nos.lol/")).toBe(true);
  });

  it("rejects ws://, private hosts, dotless hosts and garbage", () => {
    expect(isPublicWssRelay("ws://relay.damus.io")).toBe(false);
    expect(isPublicWssRelay("ws://localhost:7777")).toBe(false);
    expect(isPublicWssRelay("wss://localhost:7777")).toBe(false);
    expect(isPublicWssRelay("wss://127.0.0.1:7777")).toBe(false);
    expect(isPublicWssRelay("wss://10.0.0.5")).toBe(false);
    expect(isPublicWssRelay("wss://myrelay.local")).toBe(false);
    expect(isPublicWssRelay("wss://devbox")).toBe(false);
    expect(isPublicWssRelay("https://relay.damus.io")).toBe(false);
    expect(isPublicWssRelay("")).toBe(false);
    expect(isPublicWssRelay("nope")).toBe(false);
  });
});

describe("shareRelayHints", () => {
  it("puts the relay the event was seen on first, then the platform relay", () => {
    expect(shareRelayHints(["wss://relay.damus.io"])).toEqual(["wss://relay.damus.io", PUBLIC_RELAY_HINT]);
  });

  it("is only the platform relay when nothing usable was seen", () => {
    expect(shareRelayHints([])).toEqual([PUBLIC_RELAY_HINT]);
    expect(shareRelayHints([undefined, null])).toEqual([PUBLIC_RELAY_HINT]);
  });

  it("never carries a ws:// dev host or a private relay", () => {
    expect(shareRelayHints(["ws://localhost:7777"])).toEqual([PUBLIC_RELAY_HINT]);
    expect(shareRelayHints(["ws://192.168.1.4:7787", "wss://127.0.0.1"])).toEqual([PUBLIC_RELAY_HINT]);
    // The first *usable* seen relay wins.
    expect(shareRelayHints(["ws://localhost:7777", "wss://nos.lol"])).toEqual(["wss://nos.lol", PUBLIC_RELAY_HINT]);
  });

  it("carries at most two hints and no duplicates", () => {
    expect(shareRelayHints(["wss://nos.lol", "wss://relay.damus.io", "wss://relay.primal.net"])).toEqual([
      "wss://nos.lol",
      PUBLIC_RELAY_HINT,
    ]);
    expect(shareRelayHints([`${PUBLIC_RELAY_HINT}/`])).toEqual([PUBLIC_RELAY_HINT]);
    expect(shareRelayHints(["WSS://Relay.Damus.IO/"])).toEqual(["wss://relay.damus.io", PUBLIC_RELAY_HINT]);
  });
});

describe("eventWebLink", () => {
  it("is an https nevent link on the public origin with author, kind and relays", () => {
    const link = eventWebLink(note(), ["wss://relay.damus.io"]);
    expect(link.startsWith(`${PUBLIC_WEB_ORIGIN}/nevent1`)).toBe(true);
    const decoded = nip19.decode(link.slice(PUBLIC_WEB_ORIGIN.length + 1));
    expect(decoded.type).toBe("nevent");
    if (decoded.type !== "nevent") return;
    expect(decoded.data.id).toBe(ID);
    expect(decoded.data.author).toBe(PK);
    expect(decoded.data.kind).toBe(1);
    expect(decoded.data.relays).toEqual(["wss://relay.damus.io", PUBLIC_RELAY_HINT]);
  });

  it("uses the configured origin, never the page's", () => {
    expect(eventWebLink(note(), [], "https://soot.win").startsWith("https://soot.win/nevent1")).toBe(true);
    expect(eventWebLink(note(), [])).not.toContain(window.location.origin);
  });

  it("is an naddr link for an addressable event", () => {
    const article = note({ kind: 30023, tags: [["d", "my-post"], ["title", "x"]] });
    const link = eventWebLink(article, ["ws://localhost:7777"]);
    expect(link.startsWith(`${PUBLIC_WEB_ORIGIN}/naddr1`)).toBe(true);
    const decoded = nip19.decode(link.slice(PUBLIC_WEB_ORIGIN.length + 1));
    expect(decoded.type).toBe("naddr");
    if (decoded.type !== "naddr") return;
    expect(decoded.data).toEqual({ kind: 30023, pubkey: PK, identifier: "my-post", relays: [PUBLIC_RELAY_HINT] });
  });

  it("keeps the nostr: form for the note id", () => {
    const ref = eventNostrRef(note(), ["wss://nos.lol"]);
    expect(ref.startsWith("nostr:nevent1")).toBe(true);
    const decoded = nip19.decode(ref.slice("nostr:".length));
    expect(decoded.type === "nevent" && decoded.data.relays).toEqual(["wss://nos.lol", PUBLIC_RELAY_HINT]);
  });
});

describe("addressWebLink", () => {
  it("links an addressable coordinate", () => {
    const link = addressWebLink({ kind: 31686, pubkey: PK, identifier: "a:b" });
    const decoded = nip19.decode(link.slice(PUBLIC_WEB_ORIGIN.length + 1));
    expect(decoded.type === "naddr" && decoded.data).toEqual({
      kind: 31686,
      pubkey: PK,
      identifier: "a:b",
      relays: [PUBLIC_RELAY_HINT],
    });
    expect(addressNostrRef({ kind: 31686, pubkey: PK, identifier: "a:b" }).startsWith("nostr:naddr1")).toBe(true);
  });
});
