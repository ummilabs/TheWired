/**
 * LiveKit identities in voice rooms (docs/VOICE_CONTRACT.md, "Identities"):
 * `<pubkey>`, or `<pubkey>:<device>` for an app that asked for one. A person can
 * be in a channel with several devices, so `identity === pubkey` misses some of
 * them: take the person out with `voiceIdentityPubkey`.
 *
 * A copy of `packages/core/src/voice/identity.ts` and of `VOICE_DEVICES` in
 * `packages/shared-types/src/voice.ts`: the backend image holds no workspace
 * code. `test/lib/voiceIdentity.test.ts` compares them.
 */
export const VOICE_DEVICES = ["desktop", "phone", "tablet", "web"] as const;

export function voiceIdentityPubkey(identity: string): string {
  const colon = identity.indexOf(":");
  return colon === -1 ? identity : identity.slice(0, colon);
}

export function voiceIdentity(pubkey: string, device?: string): string {
  return device ? `${pubkey}:${device}` : pubkey;
}
