/**
 * The `thewired:notifications` record: one kind-30078 event per account,
 * NIP-44 encrypted to the account itself, that every app of The Wired
 * reads and writes. Its body is
 *
 *   { v: 1, updatedAt, prefs?, spaceModes?, watched?: { <pubkey>: { since } } }
 *
 * - `updatedAt` (unix seconds) stamps `prefs` and `watched` together: the
 *   newer document wins as a whole. `spaceModes` carry a stamp each.
 * - This app writes only `watched` (and the stamp). Everything else in the
 *   body, fields this app does not know included, is written back exactly as
 *   it was read: another app may keep data here this one has no use for.
 *
 * Pure: no store, no relays, no crypto.
 */

export const NOTIFICATIONS_RECORD_D_TAG = "thewired:notifications";
export const NOTIFICATIONS_RECORD_VERSION = 1;

export interface NotificationsRecord {
  /** The decrypted body as read, every field kept. */
  raw: Record<string, unknown>;
  /** Its stamp; 0 when it has none. */
  updatedAt: number;
}

/** Read a decrypted body. Null for anything that is not a body this app can
 *  write back safely: not JSON, not an object, or from a later version. */
export function parseNotificationsRecord(plaintext: string): NotificationsRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (body.v !== undefined && !(typeof body.v === "number" && body.v <= NOTIFICATIONS_RECORD_VERSION)) {
    return null;
  }
  const at = body.updatedAt;
  return { raw: body, updatedAt: typeof at === "number" && Number.isFinite(at) && at > 0 ? at : 0 };
}

/** The body to publish: `base` as read, with this app's list and stamp. */
export function buildNotificationsBody(
  base: Record<string, unknown> | null,
  watched: Record<string, { since: number }>,
  updatedAt: number,
): Record<string, unknown> {
  return { ...(base ?? {}), v: NOTIFICATIONS_RECORD_VERSION, updatedAt, watched };
}

/**
 * Every copy read, merged the way other clients of the record merge a copy
 * into their own state: the document with the larger `updatedAt` gives `prefs`, `watched`
 * and every field this app does not know; `spaceModes` merge per space, the
 * larger `updatedAt` of each winning. Ties go to the copy signed later.
 *
 * `kept` is the copy relays keep (signed last). When it lacks part of the
 * merge (another client wrote over a newer list it had not read), this app
 * publishes the merge, so nothing either client wrote is lost.
 */
export interface NotificationsKnown {
  merged: NotificationsRecord;
  /** When the document that won was signed. */
  mergedAt: number;
  kept: Record<string, unknown>;
  keptAt: number;
}

type Modes = Record<string, unknown>;

function modesOf(raw: Record<string, unknown>): Modes | null {
  const m = raw.spaceModes;
  return m && typeof m === "object" && !Array.isArray(m) ? (m as Modes) : null;
}

function modeAt(setting: unknown): number {
  const at = setting && typeof setting === "object" ? (setting as { updatedAt?: unknown }).updatedAt : undefined;
  return typeof at === "number" && Number.isFinite(at) ? at : 0;
}

function mergeModes(winner: Modes | null, other: Modes | null): Modes | null {
  if (!other) return winner;
  const out: Modes = { ...(winner ?? {}) };
  for (const [id, setting] of Object.entries(other)) {
    if (!Object.prototype.hasOwnProperty.call(out, id) || modeAt(setting) > modeAt(out[id])) out[id] = setting;
  }
  return out;
}

export function foldNotificationsRecord(
  known: NotificationsKnown | null,
  copy: NotificationsRecord,
  createdAt: number,
): NotificationsKnown {
  if (!known) return { merged: copy, mergedAt: createdAt, kept: copy.raw, keptAt: createdAt };
  const prev = known.merged;
  const copyWins =
    copy.updatedAt > prev.updatedAt || (copy.updatedAt === prev.updatedAt && createdAt > known.mergedAt);
  const [winner, other] = copyWins ? [copy, prev] : [prev, copy];
  const modes = mergeModes(modesOf(winner.raw), modesOf(other.raw));
  const raw = modes ? { ...winner.raw, spaceModes: modes } : winner.raw;
  const later = createdAt > known.keptAt;
  return {
    merged: { raw, updatedAt: winner.updatedAt },
    mergedAt: copyWins ? createdAt : known.mergedAt,
    kept: later ? copy.raw : known.kept,
    keptAt: later ? createdAt : known.keptAt,
  };
}

/** JSON equality that ignores key order. */
export function sameBody(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
