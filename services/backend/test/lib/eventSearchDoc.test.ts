import { describe, it, expect } from "vitest";
import {
  SEARCHABLE_KINDS,
  addressDocId,
  buildEventSearchDoc,
  searchAddressOf,
  searchDocId,
  type SearchableEvent,
} from "../../src/lib/eventSearchDoc.js";

const PK = "a".repeat(64);
const event = (over: Partial<SearchableEvent>): SearchableEvent => ({
  id: "1".repeat(64),
  pubkey: PK,
  created_at: 1_800_000_000,
  kind: 1,
  tags: [],
  content: "",
  ...over,
});

describe("the key of a search document", () => {
  it("is the event id, or for an article its address, the same for every version", () => {
    expect(searchDocId(event({ kind: 1 }))).toBe("1".repeat(64));
    const v1 = event({ kind: 30023, id: "1".repeat(64), tags: [["d", "essay"]] });
    const v2 = event({ kind: 30023, id: "2".repeat(64), tags: [["title", "New"], ["d", "essay"]] });
    expect(searchAddressOf(v1)).toBe(`30023:${PK}:essay`);
    expect(searchDocId(v1)).toBe(searchDocId(v2));
    expect(searchDocId(v1)).not.toBe(searchDocId(event({ kind: 30023, tags: [["d", "other"]] })));
    expect(searchDocId(v1)).not.toBe(searchDocId(event({ kind: 34236, tags: [["d", "essay"]] })));
    expect(searchDocId(v1)).not.toBe(searchDocId(event({ kind: 30023, pubkey: "b".repeat(64), tags: [["d", "essay"]] })));
  });

  it("is one the engine takes, whatever the d tag says", () => {
    for (const d of ["", "a/b c:d", "日本語", "x".repeat(5000), '"]} OR 1']) {
      expect(addressDocId(`30023:${PK}:${d}`)).toMatch(/^[A-Za-z0-9_-]{1,511}$/);
    }
  });

  it("treats a missing d tag as an empty one", () => {
    expect(searchAddressOf(event({ kind: 30023 }))).toBe(`30023:${PK}:`);
    expect(searchDocId(event({ kind: 30023 }))).toBe(searchDocId(event({ kind: 30023, tags: [["d", ""]] })));
  });
});

describe("the text of a search document", () => {
  it("puts an article's title and summary before its body", () => {
    const doc = buildEventSearchDoc(
      event({ kind: 30023, tags: [["summary", "About it"], ["d", "x"], ["title", "The name"]], content: "Body" }),
    );
    expect(doc).toEqual({
      id: addressDocId(`30023:${PK}:x`),
      event_id: "1".repeat(64),
      address: `30023:${PK}:x`,
      kind: 30023,
      pubkey: PK,
      content: "The name\nAbout it\nBody",
      created_at: 1_800_000_000,
    });
  });

  it("finds a playlist by its title, which has no body", () => {
    expect(buildEventSearchDoc(event({ kind: 30119, tags: [["d", "p"], ["title", "Night drive"]] })).content).toBe(
      "Night drive",
    );
  });

  it("is only what a note says", () => {
    const doc = buildEventSearchDoc(event({ kind: 1, tags: [["title", "hidden words"]], content: "hello" }));
    expect(doc.content).toBe("hello");
    expect(doc).not.toHaveProperty("address");
    expect(doc.event_id).toBe(doc.id);
  });
});

it("chat is not searchable, public or not", () => {
  expect(SEARCHABLE_KINDS).not.toContain(9);
});
