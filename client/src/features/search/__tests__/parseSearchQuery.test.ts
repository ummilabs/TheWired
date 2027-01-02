import { beforeEach, describe, expect, it, vi } from "vitest";
import * as nip19 from "nostr-tools/nip19";
import type { SpaceChannel } from "@/types/space";

const ME = "0e".repeat(32);
const ALICE = "a1".repeat(32);
const OTHER_ALICE = "b2".repeat(32);

const people = vi.hoisted(() => ({ known: [] as { pubkey: string; profile: { name?: string } }[] }));
vi.mock("@/lib/nostr/profileCache", () => ({
  profileCache: {
    searchCached: (q: string) =>
      people.known.filter((p) => p.pubkey.startsWith(q.toLowerCase()) || p.profile.name?.toLowerCase().includes(q.toLowerCase())),
    getCached: () => null,
  },
}));

import { parseSearchQuery, withoutFilter } from "../useMessageSearch";

const CHANNELS = [{ id: "c1", type: "chat", label: "#general" }] as unknown as SpaceChannel[];
const seconds = (...date: [number, number, number]) => new Date(...date).getTime() / 1000;

beforeEach(() => {
  people.known = [
    { pubkey: ALICE, profile: { name: "Alice" } },
    { pubkey: OTHER_ALICE, profile: { name: "alice b" } },
  ];
});

describe("parseSearchQuery", () => {
  it("takes everybody the name fits, me, and keys", () => {
    expect(parseSearchQuery("from:alice").from).toEqual([ALICE, OTHER_ALICE]);
    expect(parseSearchQuery("from:me", undefined, ME).from).toEqual([ME]);
    expect(parseSearchQuery(`from:${nip19.npubEncode(ALICE)}`).from).toEqual([ALICE]);
  });

  it("does not take a short name for the start of a key", () => {
    expect(parseSearchQuery("from:a1").unknown).toEqual({ name: "from", value: "a1" });
    expect(parseSearchQuery("from:a1a1a1a1").from).toEqual([ALICE]);
  });

  it("accepts a space after the colon, and quoted names", () => {
    expect(parseSearchQuery('from: "alice b" dinner')).toMatchObject({ text: "dinner", fromRaw: "alice b", from: [OTHER_ALICE] });
    expect(parseSearchQuery("from: has:image")).toMatchObject({ text: "", incomplete: "from", has: "image" });
  });

  it("does not search for the name of a filter that waits for its value", () => {
    expect(parseSearchQuery("from:")).toEqual({ text: "", incomplete: "from" });
    expect(parseSearchQuery("dinner after:")).toEqual({ text: "dinner", incomplete: "after" });
  });

  it("names a value it does not know", () => {
    expect(parseSearchQuery("hi from:zoe").unknown).toEqual({ name: "from", value: "zoe" });
    expect(parseSearchQuery("in:nowhere", CHANNELS).unknown).toEqual({ name: "in", value: "nowhere" });
    expect(parseSearchQuery("has:money").unknown).toEqual({ name: "has", value: "money" });
    expect(parseSearchQuery("after:soon").unknown).toEqual({ name: "after", value: "soon" });
    expect(parseSearchQuery("in:general", CHANNELS)).toMatchObject({ channel: "c1" });
    expect(parseSearchQuery("in:general", CHANNELS).unknown).toBeUndefined();
  });

  it("leaves a date at midnight here, not in London", () => {
    expect(parseSearchQuery("after:2026-03-05").after).toBe(seconds(2026, 2, 5));
    expect(parseSearchQuery("before:2026-03-05").before).toBe(seconds(2026, 2, 5));
  });

  it("knows no channels and no mentions in direct messages", () => {
    expect(parseSearchQuery("in:general mentions:bob")).toEqual({ text: "in:general mentions:bob" });
  });

  it("reads what is in quotes as text, and links too", () => {
    expect(parseSearchQuery('"from: me"', undefined, ME)).toEqual({ text: "from: me" });
    expect(parseSearchQuery("https://example.com")).toEqual({ text: "https://example.com" });
  });
});

describe("withoutFilter", () => {
  it("takes out that filter and nothing else", () => {
    expect(withoutFilter('hi from:"alice b" there', "from")).toBe("hi there");
    expect(withoutFilter("from: alice dinner", "from")).toBe("dinner");
    expect(withoutFilter("begin:now in:general", "in")).toBe("begin:now");
  });
});
