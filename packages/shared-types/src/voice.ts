// Voice room contract: shared TYPES and constants (docs/VOICE_CONTRACT.md).
// The helpers that read an identity live in @ishtarservices/core.

/**
 * What an app may call itself when it asks for a channel token
 * (`POST /voice/token`, `device`). Its LiveKit identity is then
 * `<pubkey>:<device>` instead of `<pubkey>`, so a person can be in a channel
 * with a phone and a desktop at once.
 *
 * A closed list on purpose: LiveKit gives every identity a seat of its own, and
 * free-form names would let one person take every seat in a room. The backend
 * decides what it accepts; an app reading an identity treats the part after the
 * colon as an opaque string, so the list can grow.
 */
export const VOICE_DEVICES = ["desktop", "phone", "tablet", "web"] as const;

export type VoiceDevice = (typeof VOICE_DEVICES)[number];
