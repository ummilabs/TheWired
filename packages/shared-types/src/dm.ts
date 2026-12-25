// DM wire contract — shared TYPES and constants for the NIP-17 direct-message
// stack (docs/DM_WIRE_CONTRACT.md). Consumed by @ishtarservices/core, the
// desktop client, the mobile app and the backend push planner. Keep this file
// free of runtime logic; the helpers live in @ishtarservices/core.

/** Bumped only for breaking wire changes. */
export const DM_WIRE_VERSION = 1 as const;

/** Event / rumor kinds the DM stack uses. */
export const DM_KINDS = {
  /** NIP-59 seal (signed by the real sender). */
  SEAL: 13,
  /** NIP-17 text message rumor. */
  MESSAGE: 14,
  /** NIP-17 encrypted file message rumor. */
  FILE: 15,
  /** NIP-25 reaction rumor inside a wrap. */
  REACTION: 7,
  /** NIP-59 gift wrap (ephemeral key, single `p`). */
  GIFT_WRAP: 1059,
  /** NIP-17 DM inbox relay list. */
  DM_RELAYS: 10050,
  /** Typing indicator rumor (ours; wrap expires in 30 s, no self-wrap). */
  TYPING: 20014,
  /** Delivered / read receipt rumor (ours; wrap expires in 7 d, no self-wrap). */
  RECEIPT: 20015,
  /** Media (frame-E2EE) sender-key envelope for LiveKit voice/video rooms
   *  (ours; wrap expires in 120 s, no self-wrap). docs/E2EE_CALLS.md */
  MEDIA_KEY: 20016,
  /** NIP-78 app data — the read-state record lives here. */
  APP_DATA: 30078,
} as const;

/** Rumor kinds a receiver accepts at unwrap; anything else is dropped. */
export const DM_RUMOR_KINDS: readonly number[] = [
  DM_KINDS.MESSAGE,
  DM_KINDS.FILE,
  DM_KINDS.REACTION,
  DM_KINDS.TYPING,
  DM_KINDS.RECEIPT,
  DM_KINDS.MEDIA_KEY,
];

/** Values of the `["type", …]` tag on kind-14 control rumors. `dm_reaction`
 *  is legacy-read only (the write form is a kind-7 rumor). */
export type DMControlType =
  | "dm_edit"
  | "dm_delete"
  | "dm_reaction"
  | "dm_reaction_remove"
  | "friend_request"
  | "friend_request_accept"
  | "friend_request_remove"
  | "call_invite"
  | "call_decline"
  | "call_missed";

export const DM_CONTROL_TYPES: readonly DMControlType[] = [
  "dm_edit",
  "dm_delete",
  "dm_reaction",
  "dm_reaction_remove",
  "friend_request",
  "friend_request_accept",
  "friend_request_remove",
  "call_invite",
  "call_decline",
  "call_missed",
];

/** Name of the tag a sender puts on the OUTER kind-1059 event of a recipient
 *  wrap whose rumor must never alert: `["quiet"]` (DM_WIRE_CONTRACT §1,
 *  1.7.0). The backend queues no push for such a wrap; receivers ignore it.
 *  Multi-letter on purpose: relays index only single-letter tags, so it can
 *  be read on a wrap someone already holds but never queried for. */
export const DM_QUIET_TAG = "quiet" as const;

/** Rumor kinds whose recipient wrap is always marked quiet. */
export const DM_QUIET_RUMOR_KINDS: readonly number[] = [
  DM_KINDS.TYPING,
  DM_KINDS.RECEIPT,
  DM_KINDS.MEDIA_KEY,
];

/** Kind-14 `type` values whose recipient wrap is marked quiet. Everything
 *  else is what a push is for: text, file, reaction, `call_invite` (the
 *  ring), `call_missed` (1.8.0: the phone turns "is calling you" into
 *  "missed call") and `friend_request`. */
export const DM_QUIET_CONTROL_TYPES: readonly DMControlType[] = [
  "dm_edit",
  "dm_delete",
  "dm_reaction_remove",
  "friend_request_accept",
  "friend_request_remove",
  "call_decline",
];

/** Seconds of `expiration` (seal + wrap) per rumor class. `undefined` = none.
 *  The backend pushes any wrap that expires more than 60 s after ingest as
 *  a content-free "new message" (DM_WIRE_CONTRACT §8.1): everything that
 *  must NEVER push — typing, a decline, media keys — stays under that
 *  line. `call` is the invite: it IS the ring, and the phone's extension
 *  renders it as "<name> is calling you". `callMissed` outlives a phone
 *  that is off, so the ring it leaves behind becomes "missed call". */
export const DM_EXPIRATION_SECONDS = {
  typing: 30,
  receipt: 7 * 24 * 3600,
  /** call_invite */
  call: 120,
  /** call_decline (1.5.0; was 120, which pushed) */
  callControl: 45,
  /** call_missed (1.8.0; was `callControl`, which never reached a phone).
   *  Receivers treat one older than `call` seconds as history: it may be
   *  shown, it never ends a ring or a call (§2). */
  callMissed: 7 * 24 * 3600,
  /** kind 20016 (1.5.0; was 120, which pushed one "new message" per key
   *  wrap — a room fans them out on every join, leave and reconnect) */
  mediaKey: 45,
} as const;

// ─── Frame-level E2EE for LiveKit rooms (docs/E2EE_CALLS.md) ───────────

/**
 * Optional JSON content of a `call_decline` rumor. Empty content (the
 * historical form) = a human declined. `e2ee_required` = the callee's client
 * refused automatically because the invite carried no `caps.e2ee` — callers
 * on older builds can then say "encrypted calls need the newer app" instead
 * of "declined".
 */
export interface CallDeclinePayload {
  reason?: "e2ee_required" | "declined";
}

/**
 * Optional JSON content of a `call_missed` rumor (1.8.0). Empty content (the
 * historical form) = a call of unknown type. Lets the phone say "missed
 * video call" without having seen the invite.
 */
export interface CallMissedPayload {
  callType?: "audio" | "video";
}

/** Capabilities a caller advertises in the `call_invite` JSON payload. */
export interface CallInviteCaps {
  /** The caller frame-encrypts (per-sender keys derived from
   *  `roomSecretKey`); a callee that can't must decline. */
  e2ee?: boolean;
}

/** One sender key at one index. `key` is the 32-byte LiveKit key material,
 *  hex (imported as HKDF material by every LiveKit SDK). */
export interface DMMediaKey {
  /** LiveKit key index, 0–255 (wraps). */
  idx: number;
  /** 64 hex chars. */
  key: string;
}

/**
 * Kind-20016 rumor content (JSON): the sender's CURRENT (and, mid-rotation,
 * next) frame-encryption keys for one LiveKit room. Sent NIP-44 gift-wrapped
 * to each co-participant's pubkey on join, and to everyone on rotation.
 * Receivers bind it to the room they are in and drop anything stale by `ts`.
 */
export interface DMMediaKeyEnvelope {
  /** 1 = the keys of the LiveKit identity `<sender>`; 2 = those of
   *  `<sender>:<device>` (docs/VOICE_CONTRACT.md). An app that doesn't know
   *  version 2 drops the envelope, instead of installing the key of one device
   *  under the name of another. Core gives one out only with `deviceKeys`. */
  v: 1 | 2;
  /** Version 2 only: the device part of the sender's identity. It can name no
   *  one else's: the person is always the pubkey that signed the seal. */
  device?: string;
  /** LiveKit room name (`<spaceId>:<channelId>`; never used for 1:1 calls,
   *  whose keys are derived from the invite secret). */
  room: string;
  keys: DMMediaKey[];
  /** Sender clock, unix milliseconds. Newer replaces older per sender. */
  ts: number;
}

/** Largest |arrival − ts| a media-key envelope is accepted with (clock skew +
 *  relay latency). Wider than the wrap's 45 s lifetime on purpose: receivers
 *  judge the wrap's expiry at arrival with a 60 s clock-skew allowance
 *  (DM_WIRE_CONTRACT §5), and this check must not be the tighter of the two. */
export const MEDIA_KEY_MAX_SKEW_MS = 120 * 1000;
/** LiveKit key indices are one byte. */
export const MEDIA_KEY_INDEX_MAX = 255;

/** Advisory edit window shown by clients (receivers apply any edit from the
 *  original author regardless). */
export const DM_EDIT_WINDOW_SECONDS = 24 * 3600;

export type DMReceiptStatus = "delivered" | "read";

/** Kind-15 file message metadata (tags on the rumor; `url` is the content). */
export interface DMFileMeta {
  url: string;
  /** MIME type of the PLAINTEXT. */
  fileType: string;
  /** AES-256-GCM key, hex (32 bytes). */
  key: string;
  /** 12-byte nonce, hex. */
  nonce: string;
  /** sha256 hex of the encrypted blob (the Blossom hash). */
  x: string;
  /** sha256 hex of the plaintext. */
  ox: string;
  /** Bytes of the encrypted blob. */
  size?: number;
  /** `<w>x<h>` of the plaintext image/video. */
  dim?: string;
  blurhash?: string;
  /** URL of a thumbnail encrypted with the same key + nonce. */
  thumb?: string;
  /** Mirror URLs. */
  fallback?: string[];
  /** Voice notes / video: seconds (our extension). */
  duration?: number;
}

/** kind 30078, d = thewired:dm_read_state — v1 shape (still read). */
export interface DMReadStateRecordV1 {
  lastRead?: Record<string, number>;
}

/** A set/removed flag: positive = set at that unix time, negative = removed
 *  (tombstone) at that time. Larger |value| wins on merge. */
export type DMFlagStamp = number;

/** Disappearing-messages timer with the time it was set (for LWW merge). */
export interface DMExpireAfter {
  /** Seconds; 0 = off. */
  s: number;
  /** Unix seconds when set. */
  at: number;
}

/** kind 30078, d = thewired:dm_read_state — v2 shape (write form). All maps
 *  are keyed by conversationId (peer pubkey for 1:1, room id for rooms). */
export interface DMReadStateRecordV2 {
  v: 2;
  lastRead: Record<string, number>;
  pinned: Record<string, DMFlagStamp>;
  archived: Record<string, DMFlagStamp>;
  /** Positive = muted until that unix time (0 handled as "forever" via
   *  MUTED_FOREVER), negative = unmuted at |value|. */
  muted: Record<string, DMFlagStamp>;
  expireAfter: Record<string, DMExpireAfter>;
  updatedAt: number;
}

export type DMReadStateRecord = DMReadStateRecordV1 | DMReadStateRecordV2;

export const DM_READ_STATE_D_TAG = "thewired:dm_read_state";

/** The `data` object of a DM push (Expo → app / Notification Service Extension). */
export interface DMPushData {
  type: "dm";
  /** Deep link the tap opens. */
  url: string;
  /** The kind-1059 wrap id to fetch and decrypt on device — the newest one
   *  this push stands for. */
  eventId: string;
  /** Every wrap id this push stands for (≤ 10, newest first; eventIds[0] ===
   *  eventId). Wraps that reach the backend inside its per-recipient send
   *  gate fold into one push; fetch them all. Absent from older backends —
   *  fall back to `[eventId]`. */
  eventIds?: string[];
  /** Relay to fetch it from (wss://…). */
  relay: string;
  /** The newest wrap's `expiration`, unix ms — the dispatcher retires a dm
   *  row past it instead of pushing a wrap nobody can decrypt any more.
   *  Absent when the wrap carries no expiration. */
  expiresAt?: number;
}
