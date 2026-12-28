import { describe, it, expect } from "vitest";
import { roomForOthers } from "../../../src/lib/ranking/rail.js";

const order = (people: string) => roomForOthers([...people].map((by, at) => ({ by, at })), (x) => x.by);
const names = (people: string) => order(people).map((x) => x.by).join("");

describe("a rail ordered by date", () => {
  it("gives everybody a place before anybody gets a fourth", () => {
    expect(names("aaaaaaaabc")).toBe("aaabcaaaaa");
    expect(order("aaaaab").map((x) => x.at)).toEqual([0, 1, 2, 5, 3, 4]);
  });

  it("changes nothing while nobody has too many, and loses nothing", () => {
    expect(names("abcabc")).toBe("abcabc");
    expect(names("aaaaaaa")).toBe("aaaaaaa");
    expect(names("")).toBe("");
  });
});
