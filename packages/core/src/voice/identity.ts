/**
 * LiveKit identities in voice rooms (docs/VOICE_CONTRACT.md, "Identities"):
 * `<pubkey>`, or `<pubkey>:<device>` for an app that asked for one. A person can
 * be in a channel with several devices, so an identity is not a pubkey: whatever
 * is about the person (name, volume, moderation, counting, who a key is sent to)
 * takes the pubkey out with `voiceIdentityPubkey`.
 *
 * The backend has its own copy (`services/backend/src/lib/voiceIdentity.ts`); a
 * test there compares the two.
 */
export function voiceIdentityPubkey(identity: string): string {
  const colon = identity.indexOf(":");
  return colon === -1 ? identity : identity.slice(0, colon);
}

/** The identity of a person's device; without one, the pubkey itself. */
export function voiceIdentity(pubkey: string, device?: string): string {
  return device ? `${pubkey}:${device}` : pubkey;
}
