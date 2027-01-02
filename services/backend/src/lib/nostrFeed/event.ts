/**
 * Is this thing from a relay an event, and small enough to look at? Cheap, and
 * runs before the signature is checked: nothing here may trust a field.
 */
import { LIMITS } from "./params.js";

export interface FeedEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

const isStorableText = (text: string) => !text.includes("\0") && !text.includes("\x7f") && text.isWellFormed();
/**
 * Postgres refuses a text with a NUL in it, and half a character has no UTF-8.
 * DEL is written in two ways when an id is worked out, raw and as \u007f, and
 * some relays go by the other one: to us such an event looks forged, and the
 * honest relay that sent it like a liar. All of these can be true events.
 */
export const isStorable = (e: FeedEvent): boolean =>
  isStorableText(e.content) && e.tags.every((t) => t.every(isStorableText));

export const isHexId = (value: unknown): value is string => typeof value === "string" && HEX64.test(value);

/** The event, or null. The result holds the seven fields and nothing else. */
export function readEvent(value: unknown, maxContent: number = LIMITS.frame): FeedEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const e = value as Record<string, unknown>;
  if (!isHexId(e.id) || !isHexId(e.pubkey)) return null;
  if (typeof e.sig !== "string" || !HEX128.test(e.sig)) return null;
  if (!Number.isSafeInteger(e.kind) || (e.kind as number) < 0 || (e.kind as number) > 65_535) return null;
  if (!Number.isSafeInteger(e.created_at) || (e.created_at as number) < 0) return null;
  if (typeof e.content !== "string" || e.content.length > maxContent) return null;
  if (!Array.isArray(e.tags)) return null;
  for (const tag of e.tags as unknown[]) {
    if (!Array.isArray(tag)) return null;
    for (const item of tag) if (typeof item !== "string") return null;
  }
  return {
    id: e.id,
    pubkey: e.pubkey,
    created_at: e.created_at as number,
    kind: e.kind as number,
    tags: e.tags as string[][],
    content: e.content,
    sig: e.sig,
  };
}

/** The first value of the first tag with this name. */
export const tagValue = (tags: string[][], name: string): string | undefined => tags.find((t) => t[0] === name)?.[1];

/** When the author wants it gone (NIP-40), or null. Nonsense is no date. */
export function expiration(tags: string[][]): number | null {
  const raw = tagValue(tags, "expiration");
  if (raw === undefined || !/^\d{1,12}$/.test(raw)) return null;
  return Number(raw);
}

/**
 * Is it meant for some people only? A space's message (`h`), a protected event
 * (NIP-70) and anything with a visibility of its own stay where they are.
 */
export function isRestricted(tags: string[][]): boolean {
  return tags.some((t) => t[0] === "h" || t[0] === "-" || (t[0] === "visibility" && t[1] !== "public"));
}
