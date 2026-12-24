/** The byte-bounded cache (lib/byteCache.ts) behind the share pages' preview
 *  cards and relay lookups. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createByteCache } from "../../src/lib/byteCache.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createByteCache", () => {
  it("holds no more than its limit, however large or small the entries are", () => {
    const cache = createByteCache<string>(10_000);
    for (const size of [10, 4_000, 0, 2_500, 9_000, 1]) {
      for (let i = 0; i < 200; i += 1) {
        cache.set(`${size}:${i}`, "v", size, 60_000);
        expect(cache.bytes).toBeLessThanOrEqual(10_000);
      }
    }
    cache.clear();
    expect(cache.bytes).toBe(0);
  });

  it("counts the key too, so many long keys with nothing behind them stay bounded", () => {
    const cache = createByteCache<null>(10_000);
    for (let i = 0; i < 100; i += 1) cache.set(`${i}`.padEnd(1_000, "x"), null, 0, 60_000);
    expect(cache.get("0".padEnd(1_000, "x"))).toBeUndefined();
    expect(cache.get("99".padEnd(1_000, "x"))).toBeNull();
    expect(cache.bytes).toBeLessThanOrEqual(10_000);
  });

  it("lets go of the entry used longest ago first", () => {
    const cache = createByteCache<string>(3_700);
    for (const key of ["a", "b", "c"]) cache.set(key, key, 1_000, 60_000);
    expect(cache.get("a")).toBe("a");
    cache.set("d", "d", 1_000, 60_000);
    expect([cache.get("a"), cache.get("b"), cache.get("c"), cache.get("d")]).toEqual(["a", undefined, "c", "d"]);
  });

  it("doesn't keep one larger than the whole cache, and forgets the value it was to replace", () => {
    const cache = createByteCache<string>(1_000);
    cache.set("other", "kept", 100, 60_000);
    cache.set("key", "old", 100, 60_000);
    cache.set("key", "new", 5_000, 60_000);
    expect(cache.get("key")).toBeUndefined();
    expect(cache.get("other")).toBe("kept");
  });

  it("replaces a value without counting it twice", () => {
    const cache = createByteCache<string>(10_000);
    cache.set("key", "one", 500, 60_000);
    const once = cache.bytes;
    cache.set("key", "two", 500, 60_000);
    expect(cache.bytes).toBe(once);
    expect(cache.get("key")).toBe("two");
  });

  it("hands out an entry until its own time is up, however often it is used", () => {
    vi.useFakeTimers();
    const cache = createByteCache<string>(10_000);
    cache.set("short", "s", 10, 1_000);
    cache.set("long", "l", 10, 5_000);
    for (let i = 0; i < 9; i += 1) {
      vi.advanceTimersByTime(100);
      expect(cache.get("short")).toBe("s");
    }
    vi.advanceTimersByTime(100);
    expect(cache.get("short")).toBeUndefined();
    expect(cache.get("long")).toBe("l");
    vi.advanceTimersByTime(4_000);
    expect(cache.get("long")).toBeUndefined();
    expect(cache.bytes).toBe(0);
  });
});
