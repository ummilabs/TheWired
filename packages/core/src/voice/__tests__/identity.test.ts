import { describe, it, expect } from "vitest";
import { VOICE_DEVICES } from "@ishtarservices/shared-types";
import { voiceIdentity, voiceIdentityPubkey } from "../identity";

const PK = "a".repeat(64);

describe("voice identities", () => {
  it("without a device the identity is the pubkey, as it always was", () => {
    expect(voiceIdentity(PK)).toBe(PK);
    expect(voiceIdentityPubkey(PK)).toBe(PK);
  });

  it.each(VOICE_DEVICES)("a %s is the same person", (device) => {
    expect(voiceIdentity(PK, device)).toBe(`${PK}:${device}`);
    expect(voiceIdentityPubkey(voiceIdentity(PK, device))).toBe(PK);
  });

  it("reads a device it has never heard of, and stops at the first colon", () => {
    expect(voiceIdentityPubkey(`${PK}:tv`)).toBe(PK);
    expect(voiceIdentityPubkey(`${PK}:a:b`)).toBe(PK);
  });
});
