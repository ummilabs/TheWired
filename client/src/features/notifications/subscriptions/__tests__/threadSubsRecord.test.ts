import { describe, it, expect } from "vitest";
import {
  buildThreadSubsBody,
  foldThreadSubsRecord,
  MAX_THREAD_RECORD_ENTRIES,
  parseThreadSubsRecord,
  pruneThreadSubs,
  sameStamps,
} from "../threadSubsRecord";

const R1 = "1".repeat(64);
const R2 = "2".repeat(64);
const R3 = "3".repeat(64);

describe("the thread record", () => {
  it("reads stamps for note ids only, a floor, and refuses a later version or junk", () => {
    const parsed = parseThreadSubsRecord(
      JSON.stringify({ v: 1, threads: { [R1]: 100, [R2]: -50, bad: 5, [R3]: "x" }, floor: 10, extra: true }),
    );
    expect(parsed?.stamps).toEqual({ map: { [R1]: 100, [R2]: -50 }, floor: 10 });
    expect(parsed?.raw.extra).toBe(true);
    expect(parseThreadSubsRecord(JSON.stringify({ v: 2, threads: {} }))).toBeNull();
    expect(parseThreadSubsRecord("nope")).toBeNull();
    expect(parseThreadSubsRecord("[]")).toBeNull();
  });

  it("merges copies per thread and remembers the one relays keep", () => {
    const one = parseThreadSubsRecord(JSON.stringify({ v: 1, threads: { [R1]: 100 } }))!;
    const two = parseThreadSubsRecord(JSON.stringify({ v: 1, threads: { [R1]: -150, [R2]: 120 } }))!;
    const k = foldThreadSubsRecord(foldThreadSubsRecord(null, two, 20), one, 10);
    expect(k.stamps.map).toEqual({ [R1]: -150, [R2]: 120 });
    expect(k.kept).toBe(two.stamps);
    expect(sameStamps(k.stamps, k.kept)).toBe(true);
  });

  it("drops the oldest unfollows past the cap and raises the floor over them", () => {
    const pruned = pruneThreadSubs({ map: { [R1]: -10, [R2]: -20, [R3]: 30 }, floor: 0 }, 2);
    expect(pruned).toEqual({ map: { [R2]: -20, [R3]: 30 }, floor: 10 });
    // Follows are never dropped, even ones older than the new floor.
    expect(pruneThreadSubs({ map: { [R1]: 10, [R2]: 20 }, floor: 0 }, 1).map).toEqual({ [R1]: 10, [R2]: 20 });
    expect(pruneThreadSubs({ map: { [R1]: 5, [R2]: -10, [R3]: -20 }, floor: 0 }, 2)).toEqual({
      map: { [R1]: 5, [R3]: -20 },
      floor: 10,
    });
  });

  it("a record at the cap fits what NIP-44 can encrypt", () => {
    const map: Record<string, number> = {};
    for (let i = 0; i < MAX_THREAD_RECORD_ENTRIES; i++) map[i.toString(16).padStart(64, "f")] = -1_800_000_000 - i;
    const body = JSON.stringify(buildThreadSubsBody(null, { map, floor: 1_800_000_000 }));
    expect(new TextEncoder().encode(body).length).toBeLessThan(65_535 - 2_000);
  });

  it("writes back the fields it does not know, with its stamps and floor", () => {
    expect(buildThreadSubsBody({ v: 1, extra: 1, floor: 3 }, { map: { [R1]: 5 }, floor: 0 })).toEqual({
      v: 1,
      extra: 1,
      threads: { [R1]: 5 },
    });
    expect(buildThreadSubsBody(null, { map: {}, floor: 7 })).toEqual({ v: 1, threads: {}, floor: 7 });
  });
});
