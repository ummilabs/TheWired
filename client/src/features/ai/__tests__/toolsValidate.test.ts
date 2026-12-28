import { describe, it, expect, beforeEach } from "vitest";
import { nip19 } from "nostr-tools";
import { store, resetAll } from "@/store";
import { addDMMessage } from "@/store/slices/dmSlice";
import { profileCache } from "@/lib/nostr/profileCache";
import { toHexPubkey, clampContent, clampTitle, asString, resolveRecipient } from "../tools/validate";

const HEX = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";

describe("toHexPubkey", () => {
  it("accepts and lowercases 64-char hex", () => {
    expect(toHexPubkey(HEX.toUpperCase())).toBe(HEX);
  });

  it("decodes npub to hex", () => {
    expect(toHexPubkey(nip19.npubEncode(HEX))).toBe(HEX);
  });

  it("rejects garbage / names / wrong length", () => {
    expect(toHexPubkey("alice")).toBeNull();
    expect(toHexPubkey("abc")).toBeNull();
    expect(toHexPubkey(123)).toBeNull();
  });
});

describe("resolveRecipient", () => {
  const ROOM = "7".repeat(64);
  const knownAs = (pubkey: string, name: string) =>
    profileCache.handleProfileEvent({ id: "1".repeat(64), pubkey, created_at: 1, kind: 0, tags: [], content: JSON.stringify({ name }), sig: "0".repeat(128) });
  const wroteIn = (conversation: string, names?: string[]) =>
    store.dispatch(
      addDMMessage({
        partnerPubkey: conversation,
        myPubkey: "a".repeat(64),
        message: { id: "w", wrapId: "w", senderPubkey: HEX, content: "hi", createdAt: 1 },
        room: names && { names },
      }),
    );

  beforeEach(() => {
    store.dispatch(resetAll());
    profileCache.clear();
  });

  it("finds somebody I have a chat with by name, and anybody by key", () => {
    knownAs(HEX, "luna");
    expect(resolveRecipient("luna")).toBeNull();
    wroteIn(HEX);
    expect(resolveRecipient("luna")).toEqual({ pubkey: HEX, label: "luna" });
    expect(resolveRecipient(nip19.npubEncode("c".repeat(64)))).toMatchObject({ pubkey: "c".repeat(64) });
  });

  it("a room is no recipient, neither by its id nor by a profile that goes by it", () => {
    knownAs(ROOM, "luna");
    wroteIn(ROOM, [HEX, "c".repeat(64)]);
    for (const input of [ROOM, ROOM.toUpperCase(), nip19.npubEncode(ROOM), "luna"]) expect(resolveRecipient(input)).toBeNull();
  });
});

describe("clamping", () => {
  it("clampContent caps length", () => {
    expect(clampContent("x".repeat(10000)).length).toBe(8000);
    expect(clampContent("hi")).toBe("hi");
  });

  it("clampTitle trims + caps", () => {
    expect(clampTitle("  hello  ")).toBe("hello");
    expect(clampTitle("t".repeat(500)).length).toBe(200);
  });

  it("asString coerces safely", () => {
    expect(asString(null)).toBe("");
    expect(asString(7)).toBe("7");
    expect(asString("s")).toBe("s");
  });
});
