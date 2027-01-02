import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import type { ActName } from "../../src/lib/nostrFeed/acts.js";
import type { FeedEvent } from "../../src/lib/nostrFeed/event.js";
import { isSensitive, storyKey, textKey } from "../../src/lib/nostrFeed/junk.js";
import { emptyBatch, saveBatch, type ActRow, type PostRow } from "../../src/services/nostrFeed/store.js";
import { NOW } from "./people.js";

export const rowsOf = async <T = Record<string, unknown>>(query: string): Promise<T[]> =>
  (await db.execute(sql.raw(query))) as unknown as T[];
export const countOf = async (table: string, where = "TRUE"): Promise<number> =>
  (await rowsOf<{ n: number }>(`SELECT COUNT(*)::int AS n FROM app.nostr_feed_${table} WHERE ${where}`))[0].n;

export const postRow = (e: FeedEvent, over: Partial<PostRow> = {}): PostRow => ({
  id: e.id, pubkey: e.pubkey, created_at: e.created_at, content: e.content, tags: e.tags, sig: e.sig,
  text_key: textKey(e), link_key: storyKey(e), sensitive: isSensitive(e.tags), expires_at: null, ...over,
});

let n = 0;
export const actRow = (post_id: string, pubkey: string, act: ActName = "reaction", over: Partial<ActRow> = {}): ActRow => ({
  post_id, pubkey, act, event_id: (n += 1).toString(16).padStart(64, "0"), created_at: NOW - 30, ...over,
});

export const save = (batch: Partial<ReturnType<typeof emptyBatch>>) => saveBatch({ ...emptyBatch(), ...batch });

export const trust = (...pubkeys: string[]) => trustAs(1, ...pubkeys);
export async function trustAs(weight: number, ...pubkeys: string[]): Promise<void> {
  for (const pubkey of pubkeys) {
    await db.execute(sql`INSERT INTO app.nostr_feed_people (pubkey, weight, followers) VALUES (${pubkey}, ${weight}, 9) ON CONFLICT DO NOTHING`);
  }
}
