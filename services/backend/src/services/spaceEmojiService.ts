/**
 * A space's own emoji. Postgres holds the list and clients read it over REST,
 * like channels and roles; a message or reaction that uses one carries its
 * NIP-30 `emoji` tag, so any Nostr client can draw it without this list.
 *
 * Not a kind 30030 set with an `h` tag: the relay takes such an event from
 * every member who may post, and two people's sets for one space can't be told
 * apart.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { blobOwners, blobs } from "../db/schema/blobs.js";
import { spaceEmoji } from "../db/schema/spaceEmoji.js";
import { blobDescriptorUrl } from "../lib/blobMime.js";

export const MAX_SPACE_EMOJI = 100;
export const MAX_EMOJI_BYTES = 256 * 1024;
const EMOJI_TYPES = new Set(["image/png", "image/gif", "image/webp", "image/jpeg"]);

export interface SpaceEmoji {
  shortcode: string;
  url: string;
}

export type AddEmojiRefusal = "NO_IMAGE" | "NOT_AN_IMAGE" | "TOO_LARGE" | "NAME_TAKEN" | "FULL";

export const spaceEmojiService = {
  async list(spaceId: string): Promise<SpaceEmoji[]> {
    const rows = await db
      .select({ shortcode: spaceEmoji.shortcode, sha256: blobs.sha256, type: blobs.type })
      .from(spaceEmoji)
      .innerJoin(blobs, eq(blobs.sha256, spaceEmoji.sha256))
      .where(eq(spaceEmoji.spaceId, spaceId))
      .orderBy(asc(spaceEmoji.createdAt), asc(spaceEmoji.shortcode));
    return rows.map((r) => ({ shortcode: r.shortcode, url: blobDescriptorUrl(r.sha256, r.type) }));
  },

  async add(
    spaceId: string,
    emoji: { shortcode: string; sha256: string },
    by: string,
  ): Promise<{ ok: true; emoji: SpaceEmoji } | { ok: false; code: AddEmojiRefusal }> {
    return db.transaction(async (tx) => {
      // The file must be the caller's own public upload: a name for somebody
      // else's private file would hand its address to the whole space. Held
      // until the row is in, so that it can't be deleted in between.
      const [blob] = await tx
        .select({ size: blobs.size, type: blobs.type })
        .from(blobs)
        .innerJoin(blobOwners, eq(blobOwners.sha256, blobs.sha256))
        .where(and(eq(blobs.sha256, emoji.sha256), eq(blobOwners.pubkey, by), eq(blobOwners.uploadState, "public")))
        .for("share")
        .limit(1);
      if (!blob) return { ok: false, code: "NO_IMAGE" };
      if (!blob.type || !EMOJI_TYPES.has(blob.type)) return { ok: false, code: "NOT_AN_IMAGE" };
      if (blob.size > MAX_EMOJI_BYTES) return { ok: false, code: "TOO_LARGE" };

      // One at a time per space, or several at once would pass the limit.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`space-emoji:${spaceId}`}))`);
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(spaceEmoji)
        .where(eq(spaceEmoji.spaceId, spaceId));
      if (n >= MAX_SPACE_EMOJI) return { ok: false, code: "FULL" };

      const added = await tx
        .insert(spaceEmoji)
        .values({ spaceId, shortcode: emoji.shortcode, sha256: emoji.sha256, createdBy: by })
        .onConflictDoNothing()
        .returning({ shortcode: spaceEmoji.shortcode });
      if (added.length === 0) return { ok: false, code: "NAME_TAKEN" };
      return { ok: true, emoji: { shortcode: emoji.shortcode, url: blobDescriptorUrl(emoji.sha256, blob.type) } };
    });
  },

  /** False when there was none by that name. */
  async remove(spaceId: string, shortcode: string): Promise<boolean> {
    const gone = await db
      .delete(spaceEmoji)
      .where(and(eq(spaceEmoji.spaceId, spaceId), eq(spaceEmoji.shortcode, shortcode)))
      .returning({ shortcode: spaceEmoji.shortcode });
    return gone.length > 0;
  },
};
