import {
  mergeFlooredStamps,
  normalizeFloored,
  parseStampMap,
  tombstonesOldestFirst,
  type FlooredStamps,
} from "@ishtarservices/core";

/**
 * The `thewired:thread_subs` record: the threads an account follows, as one
 * kind-30078 event NIP-44 encrypted to the account itself. Its body is
 *
 *   { v: 1, threads: { <root note id>: <signed stamp> }, floor? }
 *
 * Stamps (`@ishtarservices/core` stamps): +t followed at t, −t unfollowed at
 * t. Copies merge per thread, so two devices that edit at once both keep
 * their edits. Unknown fields of the newest copy are written back as read.
 *
 * Pure: no store, no relays, no crypto.
 */

export const THREAD_SUBS_D_TAG = "thewired:thread_subs";
export const THREAD_SUBS_VERSION = 1;
/** Entries a record keeps; past it the oldest unfollows are dropped and the
 *  floor rises to cover them. An entry is 79 bytes of JSON at most and NIP-44
 *  encrypts at most 65,535, so 800 leaves room for the fields around them. */
export const MAX_THREAD_RECORD_ENTRIES = 800;

const HEX64 = /^[0-9a-f]{64}$/;

export interface ThreadSubsRecord {
  stamps: FlooredStamps;
  /** The body as read, for the fields this app does not know. */
  raw: Record<string, unknown>;
}

export interface ThreadSubsKnown {
  stamps: FlooredStamps;
  /** The copy relays keep (signed last): its stamps and its body. */
  kept: FlooredStamps;
  keptRaw: Record<string, unknown>;
  keptAt: number;
}

export function parseThreadSubsRecord(plaintext: string): ThreadSubsRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (body.v !== undefined && !(typeof body.v === "number" && body.v <= THREAD_SUBS_VERSION)) return null;
  const floor = typeof body.floor === "number" && Number.isFinite(body.floor) && body.floor > 0 ? body.floor : 0;
  return { stamps: { map: parseStampMap(body.threads, (k) => HEX64.test(k)), floor }, raw: body };
}

export function foldThreadSubsRecord(
  known: ThreadSubsKnown | null,
  copy: ThreadSubsRecord,
  createdAt: number,
): ThreadSubsKnown {
  if (!known) return { stamps: copy.stamps, kept: copy.stamps, keptRaw: copy.raw, keptAt: createdAt };
  const later = createdAt > known.keptAt;
  return {
    stamps: mergeFlooredStamps(known.stamps, copy.stamps),
    kept: later ? copy.stamps : known.kept,
    keptRaw: later ? copy.raw : known.keptRaw,
    keptAt: later ? createdAt : known.keptAt,
  };
}

export function sameStamps(a: FlooredStamps, b: FlooredStamps): boolean {
  if (a.floor !== b.floor) return false;
  const ka = Object.keys(a.map);
  return ka.length === Object.keys(b.map).length && ka.every((k) => a.map[k] === b.map[k]);
}

/** Over the cap, drop the oldest unfollows and raise the floor past them. */
export function pruneThreadSubs(stamps: FlooredStamps, max = MAX_THREAD_RECORD_ENTRIES): FlooredStamps {
  const over = Object.keys(stamps.map).length - max;
  if (over <= 0) return stamps;
  const drop = tombstonesOldestFirst([stamps.map]).slice(0, over);
  if (drop.length === 0) return stamps;
  const floor = Math.max(stamps.floor, drop[drop.length - 1][1]);
  // Only the tombstones the floor now implies go; a follow older than the
  // floor stays (merging with an empty floored side would unfollow it).
  return { map: normalizeFloored(stamps.map, floor), floor };
}

export function buildThreadSubsBody(base: Record<string, unknown> | null, stamps: FlooredStamps): Record<string, unknown> {
  const body: Record<string, unknown> = { ...(base ?? {}), v: THREAD_SUBS_VERSION, threads: stamps.map };
  if (stamps.floor > 0) body.floor = stamps.floor;
  else delete body.floor;
  return body;
}
