import { describe, it, expect } from "vitest";
import {
  FIRST_ITEM_BASE,
  nextFirstItemIndex,
  placeAfterRemoval,
  tailAppended,
  type PrependState,
} from "../prependShift";

const state = (keys: string[], firstItemIndex = FIRST_ITEM_BASE): PrependState => ({ keys, firstItemIndex });

describe("nextFirstItemIndex", () => {
  it("starts at the base for a first render or an empty list", () => {
    expect(nextFirstItemIndex(null, ["a", "b"])).toBe(FIRST_ITEM_BASE);
    expect(nextFirstItemIndex(state([]), ["a"])).toBe(FIRST_ITEM_BASE);
    expect(nextFirstItemIndex(state(["a"]), [])).toBe(FIRST_ITEM_BASE);
  });

  it("does not move when rows are only appended", () => {
    expect(nextFirstItemIndex(state(["a", "b"]), ["a", "b", "c", "d"])).toBe(FIRST_ITEM_BASE);
  });

  it("goes down by the number of rows added above the old first row", () => {
    expect(nextFirstItemIndex(state(["c", "d"]), ["a", "b", "c", "d"])).toBe(FIRST_ITEM_BASE - 2);
  });

  it("accumulates across successive history pages", () => {
    let s = state(["m3"]);
    const page1 = ["m2", "m3"];
    s = state(page1, nextFirstItemIndex(s, page1));
    const page2 = ["m0", "m1", "m2", "m3", "m4"];
    s = state(page2, nextFirstItemIndex(s, page2));
    expect(s.firstItemIndex).toBe(FIRST_ITEM_BASE - 3);
  });

  it("counts only rows above the anchor when rows arrive at both ends", () => {
    expect(nextFirstItemIndex(state(["b", "c"]), ["a", "b", "c", "d", "e"])).toBe(FIRST_ITEM_BASE - 1);
  });

  it("ignores a row inserted in the middle", () => {
    expect(nextFirstItemIndex(state(["a", "c"]), ["a", "b", "c"])).toBe(FIRST_ITEM_BASE);
  });

  it("goes up when rows at the head are removed", () => {
    expect(nextFirstItemIndex(state(["a", "b", "c"], 500), ["b", "c"])).toBe(501);
    expect(nextFirstItemIndex(state(["a", "b", "c"], 500), ["c"])).toBe(502);
  });

  it("handles a removed head together with a prepend", () => {
    // "a" deleted, "x" and "y" arrive above "b": b moves from index 1 to 2.
    expect(nextFirstItemIndex(state(["a", "b", "c"], 500), ["x", "y", "b", "c"])).toBe(499);
  });

  it("restarts for a list that shares no row with the previous one", () => {
    expect(nextFirstItemIndex(state(["a", "b"], 42), ["x", "y"])).toBe(FIRST_ITEM_BASE);
  });

  it("never returns a negative index", () => {
    expect(nextFirstItemIndex(state(["z"], 1), ["a", "b", "c", "z"])).toBe(FIRST_ITEM_BASE);
  });
});

describe("placeAfterRemoval", () => {
  const before = [..."abcdefghij"];
  /** The reader has d, e and f on screen. */
  const place = (next: string) => placeAfterRemoval(before, [...next], 3, 5);

  it("is the reader's row, wherever above it rows were taken out", () => {
    expect(place("bcdefghij")).toEqual({ position: 2, was: 3 }); // the first
    expect(place("abdefghij")).toEqual({ position: 2, was: 3 }); // the one just above
    expect(place("bdefghij")).toEqual({ position: 1, was: 3 });
    expect(place("dhj")).toEqual({ position: 0, was: 3 }); // and below as well
  });

  it("is the next one still there when the reader's row was taken out too", () => {
    expect(place("abcefghij")).toEqual({ position: 3, was: 4 });
    expect(place("bcfghij")).toEqual({ position: 2, was: 5 });
  });

  it("is the first one after them, not where it was, when all the reader saw has left", () => {
    expect(place("abcghij")).toEqual({ position: 3, was: null });
    expect(place("abcj")).toEqual({ position: 3, was: null });
  });

  it("is the last one before them when nothing follows any more", () => {
    expect(place("abc")).toEqual({ position: 2, was: null });
    expect(place("a")).toEqual({ position: 0, was: null });
  });

  it("counts rows that arrive at the same time", () => {
    expect(place("xycdefghij")).toEqual({ position: 3, was: 3 });
    expect(place("xyzcdefghij")).toEqual({ position: 4, was: 3 });
  });

  it("is nothing when no row at or above the reader's was taken out", () => {
    expect(place("abcdefghij")).toBeNull();
    expect(place("abcdfghij")).toBeNull(); // further down
    expect(place("abcdefghijkl")).toBeNull(); // more at the end
    expect(place("xabcdefghij")).toBeNull(); // more at the head
    expect(place("abxcdefghij")).toBeNull(); // more in between
  });

  it("is nothing in another list, or an empty one", () => {
    expect(place("xyz")).toBeNull();
    expect(place("")).toBeNull();
  });
});

describe("tailAppended", () => {
  it("is true when the last row is new", () => {
    expect(tailAppended(["a"], ["a", "b"])).toBe(true);
    expect(tailAppended([], ["a"])).toBe(true);
  });

  it("is false for history added at the head", () => {
    expect(tailAppended(["c", "d"], ["a", "b", "c", "d"])).toBe(false);
  });

  it("is false for edits, middle inserts and an unchanged list", () => {
    expect(tailAppended(["a", "c"], ["a", "b", "c"])).toBe(false);
    expect(tailAppended(["a", "b"], ["a", "b"])).toBe(false);
  });

  it("is false when the old tail was deleted and an older row is now last", () => {
    expect(tailAppended(["a", "b", "c"], ["a", "b"])).toBe(false);
  });

  it("is true when a pending row is replaced by its confirmed copy at the tail", () => {
    expect(tailAppended(["a", "temp_1"], ["a", "evt_1"])).toBe(true);
  });

  it("is false for an empty list", () => {
    expect(tailAppended(["a"], [])).toBe(false);
  });
});
