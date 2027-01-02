import { createHash, createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/connection.js";
import type { RelayEventRow } from "./platformModeration.js";
import { addressOf } from "./eventAddress.js";

/**
 * What the apps leave out wherever they read it from: the accounts that are
 * suspended or shadowed, and the posts that were taken down. Our own relay
 * doesn't serve them, but an app reads other relays too, and a copy there is
 * out of this server's reach.
 *
 * The list itself is never given out. Keys and event ids are public, so even a
 * list of hashes could be matched against everything on the other relays, and
 * would then be a directory of suspended people and of removed posts. Instead:
 *
 *   1. Everybody gets the same coarse table: which of 2^bits slots have an entry
 *      in them. With 64 slots or more to each entry, an app can tell of nearly
 *      everything it reads that it isn't hidden, without asking.
 *   2. For the rest (1 in 64 at most, usually far fewer) it asks about the one
 *      hash, and gets a yes or a no for that one.
 *
 * Nobody signs in for either. The answer doesn't say whether an account is
 * suspended or shadowed, or why a post is gone.
 */

/** `account:<pubkey>`, `post:<event id>`, `address:<kind>:<pubkey>:<d>`, in
 *  front of each HASH_SCOPE: the first 16 hex digits of the SHA-256. */
export const HASH_SCOPE = "moderation/1/";
const HASH_LENGTH = 16;
/** The latest takedowns that count. */
const POSTS_MAX = 20_000;
const CACHE_TTL_MS = 20_000;
const SLOTS_PER_ENTRY = 64;
const BITS_MIN = 12;
const BITS_MAX = 24;

/** The coarse table. */
export interface HiddenSlots {
  /** Changes with what is hidden. */
  version: string;
  /** A hash belongs to the slot its first `bits` bits name. */
  bits: number;
  slots: number[];
}

/** A hash that is hidden. Addressable posts come with the date of the version
 *  that was taken down: older versions are hidden too, one its author makes
 *  later isn't. */
export type HiddenHash = [hash: string, until: number | null];

interface HiddenIndex {
  table: HiddenSlots;
  entries: Map<string, number | null>;
}

export const hiddenHash = (type: "account" | "post" | "address", value: string): string =>
  createHash("sha256").update(`${HASH_SCOPE}${type}:${value}`).digest("hex").slice(0, HASH_LENGTH);

/** 64 slots or more to each entry, so that few things have to be asked about. */
export const slotBits = (entries: number): number =>
  Math.min(BITS_MAX, Math.max(BITS_MIN, Math.ceil(Math.log2(Math.max(1, entries) * SLOTS_PER_ENTRY))));

export const slotOf = (hash: string, bits: number): number => parseInt(hash.slice(0, 6), 16) >>> (24 - bits);

let cache: { index: HiddenIndex; at: number } | null = null;
let reads = 0;

async function read(): Promise<HiddenIndex> {
  const accounts = (await db.execute(
    sql`SELECT pubkey FROM relay.suspended_pubkeys WHERE lifted_at IS NULL`,
  )) as unknown as Array<{ pubkey: string }>;
  const posts = (await db.execute(
    sql`SELECT event_id, CASE WHEN kind BETWEEN 30000 AND 39999 THEN event END AS event
        FROM relay.tombstones WHERE restored_at IS NULL
        ORDER BY removed_at DESC LIMIT ${POSTS_MAX}`,
  )) as unknown as Array<{ event_id: string; event: RelayEventRow | null }>;

  const entries = new Map<string, number | null>();
  for (const { pubkey } of accounts) entries.set(hiddenHash("account", pubkey), null);
  for (const { event_id, event } of posts) {
    entries.set(hiddenHash("post", event_id), null);
    const address = event && addressOf(event);
    if (!address) continue;
    const hash = hiddenHash("address", address);
    entries.set(hash, Math.max(entries.get(hash) ?? 0, Number(event.created_at)));
  }
  const bits = slotBits(entries.size);
  // Sorted, so that the order doesn't give away who came last.
  const slots = [...new Set([...entries.keys()].map((hash) => slotOf(hash, bits)))].sort((a, b) => a - b);
  // Keyed: made from the entries alone, it would let anyone test a guess at them.
  const version = createHmac("sha256", config.reportIpSalt)
    .update(JSON.stringify([...entries].sort(([a], [b]) => (a < b ? -1 : 1))))
    .digest("hex")
    .slice(0, HASH_LENGTH);
  return { table: { version, bits, slots }, entries };
}

/** What is hidden now (cached for a few seconds). Throws when it can't be read
 *  and never was: an app then keeps what it knows. */
async function hiddenIndex(): Promise<HiddenIndex> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.index;
  const mine = ++reads;
  try {
    const index = await read();
    if (mine === reads) cache = { index, at: Date.now() };
    return index;
  } catch (err) {
    if (!cache) throw err;
    console.warn("[moderation] could not read what is hidden:", (err as Error).message);
    return cache.index;
  }
}

export const hiddenSlots = async (): Promise<HiddenSlots> => (await hiddenIndex()).table;

/** Those of `hashes` that are hidden, and the version this was true for. */
export async function hiddenAmong(hashes: string[]): Promise<{ version: string; hidden: HiddenHash[] }> {
  const { table, entries } = await hiddenIndex();
  const hidden = [...new Set(hashes)].filter((hash) => entries.has(hash));
  return { version: table.version, hidden: hidden.map((hash) => [hash, entries.get(hash) ?? null]) };
}

/** Read it anew at the next question: something was hidden or put back. */
export function forgetHiddenContent(): void {
  reads++;
  cache = null;
}
