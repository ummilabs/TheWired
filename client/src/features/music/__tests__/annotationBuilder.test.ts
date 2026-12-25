import { describe, it, expect } from "vitest";
import { buildAnnotationEvent } from "../musicEventBuilder";

const ME = "a".repeat(64);
const OWNER = "b".repeat(64);
const build = (over: Partial<Parameters<typeof buildAnnotationEvent>[1]> = {}) =>
  buildAnnotationEvent(ME, { annotationId: "n1", targetRef: `31683:${OWNER}:night-drive`, content: "that drop", ...over });
const named = (event: ReturnType<typeof build>) => event.tags.filter((t) => t[0] === "p").map((t) => t[1]);

describe("a note on someone else's track", () => {
  it("names the owner, so they hear about it", () => {
    expect(named(build())).toEqual([OWNER]);
  });

  it("names nobody when it is private: whoever it names can read it", () => {
    for (const spaceIds of [undefined, ["space-1"]]) {
      const event = build({ isPrivate: true, spaceIds });
      expect(named(event)).toEqual([]);
      expect(event.tags).toContainEqual(["visibility", "private"]);
    }
  });

  it("names nobody on a track of your own", () => {
    expect(named(build({ targetRef: `31683:${ME}:night-drive` }))).toEqual([]);
  });
});
