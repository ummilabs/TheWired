import { describe, expect, it } from "vitest";
import {
  keyOfTag,
  parsePrivateTags,
  refOfKey,
  savableKey,
  savedItems,
  withItem,
  withoutItem,
  type SavedTags,
} from "../savedList";

const id = (c: string) => c.repeat(64);
const PK = id("b");
const ENCRYPTED_SPACE = `e2e1-${"0".repeat(32)}`;

const event = (kind: number, tags: string[][] = []) => ({ id: id("1"), kind, pubkey: PK, tags });

describe("what an event is saved under", () => {
  it("is its id for a note, and its address for an article", () => {
    expect(savableKey(event(1))).toBe(`e:${id("1")}`);
    expect(savableKey(event(30023, [["d", "my:essay"]]))).toBe(`a:30023:${PK}:my:essay`);
  });

  it("is the address with an empty d tag too, and the id where there is no d tag", () => {
    expect(savableKey(event(30023, [["d", ""]]))).toBe(`a:30023:${PK}:`);
    expect(savableKey(event(30023))).toBe(`e:${id("1")}`);
  });

  it("is nothing for a message of an encrypted space, or for music", () => {
    expect(savableKey(event(1, [["h", ENCRYPTED_SPACE]]))).toBeNull();
    expect(savableKey(event(1, [["h", "a-plain-space"]]))).toBe(`e:${id("1")}`);
    for (const kind of [31683, 33123, 30119]) expect(savableKey(event(kind, [["d", "x"]]))).toBeNull();
  });
});

describe("reading a list", () => {
  it("knows ids and addresses, whatever else their tags carry", () => {
    expect(keyOfTag(["e", id("A"), "wss://relay.test", "note"])).toBe(`e:${id("a")}`);
    expect(keyOfTag(["a", `30023:${PK}:essay`, "wss://relay.test"])).toBe(`a:30023:${PK}:essay`);
  });

  it("does not take other tags for items", () => {
    const others = [
      [],
      ["e"],
      ["e", "abc"],
      ["a", "30023"],
      ["a", `30023:${PK}`],
      ["a", `10003:${PK}:x`],
      ["a", `30023:${PK.toUpperCase()}:x`],
      ["t", "nostr"],
      ["r", "https://example.com"],
    ];
    expect(others.map(keyOfTag)).toEqual(others.map(() => null));
  });

  it("shows the newest first: the private half backwards, then the public one", () => {
    const list: SavedTags = {
      publicTags: [["e", id("1")], ["t", "nostr"], ["e", id("2")]],
      privateTags: [["e", id("3")], ["e", id("2")], ["e", id("4")], ["e", id("3")]],
    };
    expect(savedItems(list)).toEqual([
      { key: `e:${id("4")}`, isPublic: false },
      { key: `e:${id("2")}`, isPublic: true },
      { key: `e:${id("3")}`, isPublic: false },
      { key: `e:${id("1")}`, isPublic: true },
    ]);
  });

  it("points at the event or the address a key names", () => {
    expect(refOfKey(`e:${id("1")}`)).toEqual({ type: "event", id: id("1") });
    expect(refOfKey(`a:30023:${PK}:my:essay\n`)).toEqual({
      type: "address",
      kind: 30023,
      pubkey: PK,
      identifier: "my:essay\n",
    });
  });

  it("reads the private half as tags or not at all", () => {
    expect(parsePrivateTags("")).toEqual([]);
    expect(parsePrivateTags(`[["e","x"],[]]`)).toEqual([["e", "x"], []]);
    for (const text of ["hello", "{}", "null", `["e"]`, `[["e",1]]`, `[["e","x"],null]`]) {
      expect(parsePrivateTags(text)).toBeNull();
    }
  });
});

describe("changing a list", () => {
  const odd = [["t", "nostr"], ["e", "not-an-id", "x"], ["word", "a", "b"], []];
  const list: SavedTags = {
    publicTags: [["e", id("1"), "wss://r.test"], ...odd],
    privateTags: [...odd, ["a", `30023:${PK}:essay`, "wss://r.test"], ["e", id("2"), "", "x"]],
  };

  it("adds at the end of the private half, and leaves everything else as it is", () => {
    const next = withItem(list, `e:${id("3")}`);
    expect(next).toEqual({ publicTags: list.publicTags, privateTags: [...list.privateTags, ["e", id("3")]] });
    expect(withItem(list, `a:30023:${PK}:a:b`)?.privateTags.slice(-1)).toEqual([["a", `30023:${PK}:a:b`]]);
  });

  it("adds nothing that is in either half already", () => {
    expect(withItem(list, `e:${id("1")}`)).toBeNull();
    expect(withItem(list, `e:${id("2")}`)).toBeNull();
    expect(withItem(list, `a:30023:${PK}:essay`)).toBeNull();
  });

  it("removes from both halves, every time it is named, and nothing else", () => {
    const twice: SavedTags = {
      publicTags: [...odd, ["e", id("5")], ["e", id("6")]],
      privateTags: [["e", id("5"), "wss://r.test"], ...odd, ["e", id("5").toUpperCase()]],
    };
    expect(withoutItem(twice, `e:${id("5")}`)).toEqual({ publicTags: [...odd, ["e", id("6")]], privateTags: odd });
  });

  it("removes nothing that is not there", () => {
    expect(withoutItem(list, `e:${id("9")}`)).toBeNull();
  });
});
