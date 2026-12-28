import { describe, it, expect } from "vitest";
import { nip19 } from "nostr-tools";
import { resolveArticleRef } from "../useArticle";
import { PROFILE_RELAYS } from "@/lib/nostr/constants";

const PK = "a".repeat(64);
const ID = "b".repeat(64);

describe("resolveArticleRef — the /article/:id resolver (regression: route was dead)", () => {
  it("resolves a raw 64-char hex event id", () => {
    const r = resolveArticleRef(ID);
    expect(r).not.toBeNull();
    expect(r!.filter.ids).toEqual([ID]);
    expect(r!.id).toBe(ID);
    expect(r!.address).toBeUndefined();
  });

  it("uppercases-hex is normalized to lowercase", () => {
    const r = resolveArticleRef(ID.toUpperCase());
    expect(r!.filter.ids).toEqual([ID]);
  });

  it("resolves an naddr into a pinned-author addressable filter", () => {
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "my-slug", relays: [] });
    const r = resolveArticleRef(naddr);
    expect(r).not.toBeNull();
    expect(r!.filter.kinds).toEqual([30023]);
    expect(r!.filter.authors).toEqual([PK]); // security: author pinned
    expect(r!.filter["#d"]).toEqual(["my-slug"]);
    // The store lookup names the author too: an event someone else published
    // under the same slug lives at another address.
    expect(r!.address).toBe(`30023:${PK}:my-slug`);
    expect(r!.id).toBeUndefined();
  });

  it("resolves a note1 reference to an ids filter", () => {
    const note = nip19.noteEncode(ID);
    const r = resolveArticleRef(note);
    expect(r!.filter.ids).toEqual([ID]);
  });

  it("asks at most three of the relays a link names, and none in a private network", () => {
    const relays = ["ws://192.168.1.1", ...Array.from({ length: 20 }, (_, i) => `wss://r${i}.example.com`)];
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "my-slug", relays });
    const nevent = nip19.neventEncode({ id: ID, relays });
    for (const link of [naddr, nevent]) {
      expect(resolveArticleRef(link)!.relays).toEqual([...PROFILE_RELAYS, ...relays.slice(1, 4)]);
    }
  });

  it("returns null for garbage / unsupported input", () => {
    expect(resolveArticleRef("")).toBeNull();
    expect(resolveArticleRef("not-an-id")).toBeNull();
    expect(resolveArticleRef("npub1xxx")).toBeNull();
  });
});
