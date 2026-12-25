import { describe, it, expect } from "vitest";
import { resolveEmbedRef } from "../useEmbeddedEvent";
import { PROFILE_RELAYS } from "../../../lib/nostr/constants";

const PK = "a".repeat(64);
const ID = "b".repeat(64);

describe("resolveEmbedRef — inline note-embed resolver", () => {
  it("resolves an event-ref (hex id) to an ids filter", () => {
    const r = resolveEmbedRef({ id: ID });
    expect(r).not.toBeNull();
    expect(r!.address).toBeUndefined();
    expect(r!.id).toBe(ID);
    expect(r!.filter.ids).toEqual([ID]);
  });

  it("normalizes an uppercase hex id to lowercase", () => {
    const r = resolveEmbedRef({ id: ID.toUpperCase() });
    expect(r!.filter.ids).toEqual([ID]);
    expect(r!.id).toBe(ID);
  });

  it("resolves an addr-ref to a pinned-author addressable filter", () => {
    const r = resolveEmbedRef({ kind: 30023, pubkey: PK, identifier: "my-slug" });
    expect(r).not.toBeNull();
    expect(r!.id).toBeUndefined();
    expect(r!.filter.kinds).toEqual([30023]);
    expect(r!.filter.authors).toEqual([PK]); // security: author pinned
    expect(r!.filter["#d"]).toEqual(["my-slug"]);
    // The store lookup names kind and author too, so a forgery under the same
    // d-tag lives at another address.
    expect(r!.address).toBe(`30023:${PK}:my-slug`);
  });

  it("defaults to PROFILE_RELAYS when there are no hints", () => {
    const r = resolveEmbedRef({ id: ID });
    expect(r!.relays).toEqual(PROFILE_RELAYS);
  });

  it("keeps safe relay hints but drops unsafe (private / loopback) ones", () => {
    const r = resolveEmbedRef({
      id: ID,
      relays: ["wss://relay.example.com", "wss://192.168.0.10", "wss://127.0.0.1"],
    });
    expect(r!.relays).toContain("wss://relay.example.com");
    expect(r!.relays).not.toContain("wss://192.168.0.10");
    expect(r!.relays).not.toContain("wss://127.0.0.1");
    // PROFILE_RELAYS still present as the base
    expect(r!.relays).toEqual(expect.arrayContaining(PROFILE_RELAYS));
  });

  it("takes three hints at most from a post that names many", () => {
    const relays = ["wss://10.1.2.3", ...Array.from({ length: 50 }, (_, i) => `wss://r${i}.example.com`)];
    const r = resolveEmbedRef({ id: ID, relays });
    expect(r!.relays).toEqual([...PROFILE_RELAYS, "wss://r0.example.com", "wss://r1.example.com", "wss://r2.example.com"]);
  });

  it("falls back to PROFILE_RELAYS when every hint is unsafe", () => {
    const r = resolveEmbedRef({ id: ID, relays: ["wss://10.1.2.3"] });
    expect(r!.relays).toEqual(PROFILE_RELAYS);
  });

  it("returns null for an empty / unresolvable ref", () => {
    expect(resolveEmbedRef({})).toBeNull();
    expect(resolveEmbedRef({ id: "not-hex" })).toBeNull();
    // partial addr-ref (missing identifier) is unresolvable
    expect(resolveEmbedRef({ kind: 30023, pubkey: PK })).toBeNull();
  });
});
