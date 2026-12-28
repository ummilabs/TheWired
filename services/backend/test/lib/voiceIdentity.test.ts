/**
 * The backend's copy of the LiveKit identity helper (docs/VOICE_CONTRACT.md):
 * the image holds no workspace code, so `src/lib/voiceIdentity.ts` repeats what
 * the apps import from the shared packages. They must agree on every identity,
 * or a moderator's action misses a device the apps show as that person.
 */
import { describe, it, expect } from "vitest";
import { VOICE_DEVICES as SHARED_DEVICES } from "@ishtarservices/shared-types";
import * as shared from "../../../../packages/core/src/voice/identity";
import * as backend from "../../src/lib/voiceIdentity.js";

const PK = "a".repeat(64);

describe("voice identities", () => {
  it("the devices an app may name are the ones in the shared contract", () => {
    expect(backend.VOICE_DEVICES).toEqual(SHARED_DEVICES);
  });

  it.each([PK, `${PK}:phone`, `${PK}:tv`, `${PK}:a:b`, "", ":", "agent-bot"])("reads %j like the apps do", (identity) => {
    expect(backend.voiceIdentityPubkey(identity)).toBe(shared.voiceIdentityPubkey(identity));
  });

  it("builds the same identities", () => {
    for (const device of [undefined, ...backend.VOICE_DEVICES]) {
      expect(backend.voiceIdentity(PK, device)).toBe(shared.voiceIdentity(PK, device));
    }
  });
});
