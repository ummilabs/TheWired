import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import type { RelayEventRow } from "./platformModeration.js";
import { addressOf } from "./eventAddress.js";

/**
 * What the apps leave out wherever they read it from: the accounts that are
 * suspended or shadowed, and the posts that were taken down. Our own relay
 * doesn't serve them, but an app reads other relays too, and a copy there is
 * out of this server's reach.
 *
 * The list is the same for everybody and asked for without signing in, so
 * nobody has to say what they are looking at. It must not read as a directory
 * of suspended people or of illegal posts either: each entry is the start of a
 * hash, which an app can only compare with something it already has. Suspended
 * and shadowed accounts are one list, without saying which is which.
 */

/** `account:<pubkey>`, `post:<event id>`, `address:<kind>:<pubkey>:<d>`, in
 *  front of each HASH_SCOPE: the first 16 hex digits of the SHA-256. */
export const HASH_SCOPE = "moderation/1/";
const HASH_LENGTH = 16;
/** The latest takedowns that are listed. */
const POSTS_MAX = 20_000;
const CACHE_TTL_MS = 20_000;

export interface HiddenContent {
  /** Changes with the content. */
  version: string;
  accounts: string[];
  posts: string[];
  /** Addressable posts, with the date of the version that was taken down:
   *  older versions are hidden too, one its author makes later isn't. */
  addresses: Array<[hash: string, until: number]>;
}

export const hiddenHash = (type: "account" | "post" | "address", value: string): string =>
  createHash("sha256").update(`${HASH_SCOPE}${type}:${value}`).digest("hex").slice(0, HASH_LENGTH);

let cache: { content: HiddenContent; at: number } | null = null;
let reads = 0;

async function read(): Promise<HiddenContent> {
  const accounts = (await db.execute(
    sql`SELECT pubkey FROM relay.suspended_pubkeys WHERE lifted_at IS NULL`,
  )) as unknown as Array<{ pubkey: string }>;
  const posts = (await db.execute(
    sql`SELECT event_id, CASE WHEN kind BETWEEN 30000 AND 39999 THEN event END AS event
        FROM relay.tombstones WHERE restored_at IS NULL
        ORDER BY removed_at DESC LIMIT ${POSTS_MAX}`,
  )) as unknown as Array<{ event_id: string; event: RelayEventRow | null }>;

  const until = new Map<string, number>();
  for (const { event } of posts) {
    const address = event && addressOf(event);
    if (!address) continue;
    const hash = hiddenHash("address", address);
    until.set(hash, Math.max(until.get(hash) ?? 0, Number(event.created_at)));
  }
  // Sorted, so that the order doesn't give away who came last.
  const content = {
    accounts: accounts.map((a) => hiddenHash("account", a.pubkey)).sort(),
    posts: posts.map((p) => hiddenHash("post", p.event_id)).sort(),
    addresses: [...until].sort(([a], [b]) => (a < b ? -1 : 1)),
  };
  const version = createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, HASH_LENGTH);
  return { version, ...content };
}

/** The list as it is now (cached for a few seconds). Throws when it can't be
 *  read and never was: an app then keeps the one it has. */
export async function hiddenContent(): Promise<HiddenContent> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.content;
  const mine = ++reads;
  try {
    const content = await read();
    if (mine === reads) cache = { content, at: Date.now() };
    return content;
  } catch (err) {
    if (!cache) throw err;
    console.warn("[moderation] could not read what is hidden:", (err as Error).message);
    return cache.content;
  }
}

/** Read it anew at the next question: something was hidden or put back. */
export function forgetHiddenContent(): void {
  reads++;
  cache = null;
}
