import { describe, it, expect } from "vitest";
import { DM_KINDS, DM_RUMOR_KINDS, MEDIA_KEY_MAX_SKEW_MS } from "@ishtarservices/shared-types";
import {
  parseDMWire,
  parseMediaKeyEnvelope,
  mediaKeyRumorTags,
  defaultExpirationFor,
  signalTtlFor,
  missedCallTtl,
  isCallSignalFresh,
} from "../dmWire";
import { KIND_DM_MEDIA_KEY } from "../../kinds";
import type { UnwrappedDM } from "../../crypto/giftWrap";

const A = "a".repeat(64);
const B = "b".repeat(64);
const KEY = "0f".repeat(32);

function dm(over: Partial<UnwrappedDM>): UnwrappedDM {
  return {
    sender: A,
    content: "",
    tags: [["p", B]],
    createdAt: 1_700_000_000,
    wrapId: "f".repeat(64),
    rumorId: "e".repeat(64),
    kind: KIND_DM_MEDIA_KEY,
    ...over,
  };
}

const valid = { v: 1, room: "space1:chan1", keys: [{ idx: 0, key: KEY }], ts: 1_700_000_000_000 };

describe("kind 20016 media_key envelope", () => {
  it("is an accepted rumor kind; its wrap expires under the backend's 60 s signal line, its envelope skew window stays 120 s", () => {
    expect(KIND_DM_MEDIA_KEY).toBe(20016);
    expect(DM_KINDS.MEDIA_KEY).toBe(20016);
    expect(DM_RUMOR_KINDS).toContain(20016);
    // +45 (contract 1.5.0): a room's key fan-out used to push one "new
    // message" per wrap at +120.
    expect(defaultExpirationFor("media_key", 1000)).toBe(1045);
    expect(defaultExpirationFor("call_control", 1000)).toBe(1045);
    expect(defaultExpirationFor("call", 1000)).toBe(1120);
    // As a wrap `ttl` (stamped at build time, §5):
    expect(signalTtlFor("media_key")).toBe(45);
    expect(signalTtlFor("call_control")).toBe(45);
    // A missed call is the opposite of a signal (contract 1.8.0): it is
    // pushed, so it outlives a phone that is off.
    expect(missedCallTtl()).toBe(7 * 24 * 3600);
    expect(defaultExpirationFor("call_missed", 1000)).toBe(1000 + 7 * 24 * 3600);
    // …and a call rumor older than the invite's lifetime acts on nothing.
    expect(isCallSignalFresh(1000, 1120)).toBe(true);
    expect(isCallSignalFresh(1000, 1121)).toBe(false);
    expect(MEDIA_KEY_MAX_SKEW_MS).toBe(120_000);
    expect(mediaKeyRumorTags()).toEqual([]);
  });

  it("parses a valid envelope through parseDMWire", () => {
    const w = parseDMWire(dm({ content: JSON.stringify(valid) }), B);
    expect(w.type).toBe("media_key");
    if (w.type !== "media_key") throw new Error("unreachable");
    expect(w.envelope).toEqual(valid);
    expect(w.sender).toBe(A);
  });

  it("accepts a mid-rotation envelope with two keys and lowercases hex", () => {
    const env = parseMediaKeyEnvelope({
      ...valid,
      keys: [
        { idx: 7, key: KEY.toUpperCase() },
        { idx: 8, key: KEY },
      ],
    });
    expect(env?.keys).toEqual([
      { idx: 7, key: KEY },
      { idx: 8, key: KEY },
    ]);
  });

  it.each([
    ["not json", "{"],
    ["wrong version", { ...valid, v: 3 }],
    ["version 2 without a device", { ...valid, v: 2 }],
    ["an empty device", { ...valid, v: 2, device: "" }],
    ["a device with a colon", { ...valid, v: 2, device: "phone:2" }],
    ["a device that is not a string", { ...valid, v: 2, device: 7 }],
    ["missing room", { ...valid, room: undefined }],
    ["empty room", { ...valid, room: "" }],
    ["room too long", { ...valid, room: "x".repeat(300) }],
    ["no keys", { ...valid, keys: [] }],
    ["too many keys", { ...valid, keys: Array(5).fill({ idx: 0, key: KEY }) }],
    ["index below 0", { ...valid, keys: [{ idx: -1, key: KEY }] }],
    ["index above 255", { ...valid, keys: [{ idx: 256, key: KEY }] }],
    ["fractional index", { ...valid, keys: [{ idx: 1.5, key: KEY }] }],
    ["short key", { ...valid, keys: [{ idx: 0, key: "ab".repeat(31) }] }],
    ["non-hex key", { ...valid, keys: [{ idx: 0, key: "zz".repeat(32) }] }],
    ["ts not a number", { ...valid, ts: "now" }],
    ["ts infinite", { ...valid, ts: Infinity }],
    ["null", null],
    ["array", []],
  ])("rejects %s", (_label, raw) => {
    expect(parseMediaKeyEnvelope(raw)).toBeNull();
    expect(parseMediaKeyEnvelope(raw, { deviceKeys: true })).toBeNull();
  });

  it("a malformed envelope surfaces as unknown, never as a chat message", () => {
    const w = parseDMWire(dm({ content: JSON.stringify({ ...valid, keys: [] }) }), B);
    expect(w.type).toBe("unknown");
  });

  it("ignores unknown extra fields (forward compatible)", () => {
    const env = parseMediaKeyEnvelope({ ...valid, future: true });
    expect(env).toEqual(valid);
  });

  it("version 2 names the device whose keys these are, one this build has never heard of included", () => {
    const env = { ...valid, v: 2, device: "tv" };
    expect(parseMediaKeyEnvelope(JSON.stringify(env), { deviceKeys: true })).toEqual(env);
  });

  it("version 2 goes only to a caller that asks for it", () => {
    // An app written before version 2 files every key under the sender. If a
    // newer core handed it one device's key, that would take the place of the
    // bare identity's good one, and the app would not notice.
    const env = { ...valid, v: 2, device: "phone" };
    expect(parseMediaKeyEnvelope(env)).toBeNull();
    expect(parseMediaKeyEnvelope(env, { deviceKeys: false })).toBeNull();
    expect(parseDMWire(dm({ content: JSON.stringify(env) }), B).type).toBe("unknown");
    expect(parseDMWire(dm({ content: JSON.stringify(env) }), B, { deviceKeys: true })).toMatchObject({
      type: "media_key",
      sender: A,
      envelope: env,
    });
  });

  it("version 1 is the bare identity whatever else it says", () => {
    expect(parseMediaKeyEnvelope({ ...valid, device: "phone" })).toEqual(valid);
    expect(parseMediaKeyEnvelope({ ...valid, device: "phone" }, { deviceKeys: true })).toEqual(valid);
  });

  it("reads a key we sent ourselves: our other device in the room needs it", () => {
    const w = parseDMWire(dm({ sender: A, tags: [["p", A]], content: JSON.stringify(valid) }), A);
    expect(w).toMatchObject({ type: "media_key", sender: A, envelope: valid });
  });
});
