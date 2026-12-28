import { describe, expect, it } from "vitest";
import { mayName, projectRefFor, sameAudience, unnameable, type Audience } from "../releaseListing";

const anyone: Audience = { visibility: "public", spaceIds: [] };
const hidden: Audience = { visibility: "private", spaceIds: [] };
const members = (...spaceIds: string[]): Audience => ({ visibility: "space", spaceIds });

describe("which releases another one may name", () => {
  it("lets a public release name only public ones", () => {
    expect([anyone, hidden, members("a"), { visibility: "local", spaceIds: [] } as Audience].map((r) => mayName(anyone, r)))
      .toEqual([true, false, false, false]);
  });

  it("lets a release for spaces name what every one of them may see", () => {
    expect(mayName(members("a"), anyone)).toBe(true);
    expect(mayName(members("a"), hidden)).toBe(false);
    expect(mayName(members("a"), members("a", "b"))).toBe(true);
    expect(mayName(members("a", "b"), members("a"))).toBe(false);
  });

  it("lets a private release name anything", () => {
    for (const release of [anyone, hidden, members("a")]) expect(mayName(hidden, release)).toBe(true);
  });

  const known = { open: anyone, secret: hidden, theirs: members("a") };

  it("lists the ones that have to go", () => {
    expect(unnameable(anyone, ["open", "secret", "theirs"], known)).toEqual(["secret", "theirs"]);
    expect(projectRefFor(anyone, "secret", known)).toBeUndefined();
    expect(projectRefFor(hidden, "secret", known)).toBe("secret");
    expect(projectRefFor(anyone, undefined, known)).toBeUndefined();
  });

  it("keeps one that this device doesn't know for the people who read its name already", () => {
    const named = (now: Audience, before?: Audience) => projectRefFor(now, "unknown", known, before);
    expect([named(anyone), named(anyone, anyone), named(hidden, anyone), named(members("a"), members("a", "b"))])
      .toEqual(["unknown", "unknown", "unknown", "unknown"]);
    expect([named(anyone, hidden), named(anyone, members("a")), named(members("a", "b"), members("a"))])
      .toEqual([undefined, undefined, undefined]);
    expect(unnameable(anyone, ["open", "unknown"], known, hidden)).toEqual(["unknown"]);
  });

  it("compares spaces whatever their order", () => {
    expect(sameAudience(members("a", "b"), members("b", "a"))).toBe(true);
    expect(sameAudience(members("a"), members("a", "b"))).toBe(false);
    expect(sameAudience(hidden, anyone)).toBe(false);
  });
});
