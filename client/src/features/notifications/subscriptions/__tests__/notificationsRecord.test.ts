import { describe, it, expect } from "vitest";
import {
  buildNotificationsBody,
  foldNotificationsRecord,
  parseNotificationsRecord,
  sameBody,
  type NotificationsKnown,
  type NotificationsRecord,
} from "../notificationsRecord";

describe("parseNotificationsRecord", () => {
  it("keeps the whole body, fields it does not know included", () => {
    const body = { v: 1, updatedAt: 10, prefs: { x: true }, spaceModes: {}, watched: {}, later: "kept" };
    expect(parseNotificationsRecord(JSON.stringify(body))).toEqual({ raw: body, updatedAt: 10 });
  });

  it("reads a body without a version or a stamp", () => {
    expect(parseNotificationsRecord("{}")).toEqual({ raw: {}, updatedAt: 0 });
    expect(parseNotificationsRecord('{"updatedAt":"soon"}')?.updatedAt).toBe(0);
  });

  it.each(["", "not json", "[]", "null", "42", '{"v":2}', '{"v":"1"}'])("refuses %s", (text) => {
    expect(parseNotificationsRecord(text)).toBeNull();
  });
});

describe("buildNotificationsBody", () => {
  it("replaces only the list and the stamp", () => {
    const base = { v: 1, updatedAt: 1, prefs: { a: false }, watched: { old: { since: 1 } }, extra: 3 };
    expect(buildNotificationsBody(base, { ["b".repeat(64)]: { since: 5 } }, 9)).toEqual({
      v: 1,
      updatedAt: 9,
      prefs: { a: false },
      watched: { ["b".repeat(64)]: { since: 5 } },
      extra: 3,
    });
    expect(buildNotificationsBody(null, {}, 9)).toEqual({ v: 1, updatedAt: 9, watched: {} });
  });
});

describe("foldNotificationsRecord (the shared merge)", () => {
  const rec = (raw: Record<string, unknown>): NotificationsRecord => ({ raw, updatedAt: (raw.updatedAt as number) ?? 0 });
  const fold = (copies: Array<[Record<string, unknown>, number]>) =>
    copies.reduce<NotificationsKnown | null>((k, [raw, at]) => foldNotificationsRecord(k, rec(raw), at), null)!;

  const a = { v: 1, updatedAt: 300, prefs: { replies: false }, watched: { x: { since: 1 } }, extra: "a", spaceModes: { s1: { mode: "all", updatedAt: 50 } } };
  const b = { v: 1, updatedAt: 100, prefs: { replies: true }, watched: {}, spaceModes: { s1: { mode: "nothing", updatedAt: 60 }, s2: { mode: "all", updatedAt: 1 } } };

  it("the larger updatedAt gives the document; space modes merge per space", () => {
    const k = fold([[a, 10], [b, 20]]);
    expect(k.merged.raw).toEqual({
      ...a,
      spaceModes: { s1: { mode: "nothing", updatedAt: 60 }, s2: { mode: "all", updatedAt: 1 } },
    });
    expect(k.merged.updatedAt).toBe(300);
    // Relays keep b (signed later), which lacks part of the merge.
    expect(k.kept).toBe(b);
    expect(sameBody(k.kept, k.merged.raw)).toBe(false);
  });

  it("is the same in any order", () => {
    expect(fold([[b, 20], [a, 10]]).merged.raw).toEqual(fold([[a, 10], [b, 20]]).merged.raw);
  });

  it("on equal stamps the copy signed later gives the document", () => {
    const c = { ...a, prefs: { replies: "later" } };
    expect(fold([[c, 30], [a, 10]]).merged.raw.prefs).toEqual({ replies: "later" });
    expect(fold([[a, 10], [c, 30]]).merged.raw.prefs).toEqual({ replies: "later" });
  });

  it("a single copy is its own merge, and relays keep it whole", () => {
    const k = fold([[a, 10]]);
    expect(sameBody(k.kept, k.merged.raw)).toBe(true);
  });

  it("sameBody ignores key order and undefined fields", () => {
    expect(sameBody({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1, d: undefined })).toBe(true);
    expect(sameBody({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  });
});
