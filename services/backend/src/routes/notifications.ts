import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { db } from "../db/connection.js";
import { notificationPreferences, watchedBy } from "../db/schema/notifications.js";
import { eq, sql } from "drizzle-orm";
import { validate, hexId } from "../lib/validation.js";

const spaceMode = z.enum(["all", "mentions", "nothing"]);

const MAX_WATCHED = 500;
const MAX_SPACE_MODES = 500;

const preferencesBody = z.object({
  enabled: z.boolean().optional(),
  mentions: z.boolean().optional(),
  dms: z.boolean().optional(),
  newFollowers: z.boolean().optional(),
  chatMessages: z.boolean().optional(),
  mutedSpaces: z.array(z.string().min(1).max(128)).max(MAX_SPACE_MODES).optional(),
  replies: z.boolean().optional(),
  reactions: z.boolean().optional(),
  /** Reposts of my notes; null in the answer until a client sends it. */
  reposts: z.boolean().optional(),
  zaps: z.boolean().optional(),
  releases: z.boolean().optional(),
  friendRequests: z.boolean().optional(),
  musicUpdates: z.boolean().optional(),
  spaceReports: z.boolean().optional(),
  /** `@everyone` pings: the account-wide switch, and the spaces it is off for. */
  everyone: z.boolean().optional(),
  everyoneMutedSpaces: z.array(z.string().min(1).max(128)).max(MAX_SPACE_MODES).optional(),
  /** spaceId → mute end (unix seconds) or null (until unmuted). */
  spaceMuteUntil: z.record(z.string().min(1).max(128), z.number().int().nonnegative().nullable()).optional(),
  spaceModes: z.record(z.string().min(1).max(128), spaceMode).optional(),
  watchedPubkeys: z.array(hexId).max(MAX_WATCHED).optional(),
  /** unix ms; null clears. */
  dndUntil: z.number().int().nonnegative().nullable().optional(),
});

export const DEFAULT_PREFERENCES = {
  enabled: true,
  mentions: true,
  dms: true,
  newFollowers: true,
  chatMessages: true,
  mutedSpaces: [] as string[],
  replies: true,
  reactions: true,
  reposts: null as boolean | null,
  zaps: true,
  releases: true,
  friendRequests: true,
  musicUpdates: true,
  spaceReports: true,
  everyone: true,
  everyoneMutedSpaces: [] as string[],
  spaceMuteUntil: {} as Record<string, number | null>,
  spaceModes: {} as Record<string, "all" | "mentions" | "nothing">,
  watchedPubkeys: [] as string[],
  dndUntil: null as number | null,
};

export const notificationsRoutes: FastifyPluginAsync = async (server) => {
  /** GET /notifications/preferences */
  server.get("/preferences", async (request, reply) => {
    const pubkey = (request as any).pubkey;
    if (!pubkey) return reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" });

    const rows = await db
      .select()
      .from(notificationPreferences)
      .where(eq(notificationPreferences.pubkey, pubkey))
      .limit(1);

    if (rows.length === 0) return { data: DEFAULT_PREFERENCES };

    const p = rows[0];
    return {
      data: {
        enabled: p.enabled,
        mentions: p.mentions,
        dms: p.dms,
        newFollowers: p.newFollowers,
        chatMessages: p.chatMessages,
        mutedSpaces: p.mutedSpaces ?? [],
        replies: p.replies,
        reactions: p.reactions,
        reposts: p.reposts,
        zaps: p.zaps,
        releases: p.releases,
        friendRequests: p.friendRequests,
        musicUpdates: p.musicUpdates,
        spaceReports: p.spaceReports,
        everyone: p.everyone,
        everyoneMutedSpaces: p.everyoneMutedSpaces ?? [],
        spaceMuteUntil: p.spaceMuteUntil ?? {},
        spaceModes: p.spaceModes ?? {},
        watchedPubkeys: p.watchedPubkeys ?? [],
        dndUntil: p.dndUntil ?? null,
      },
    };
  });

  /** PUT /notifications/preferences — partial upsert. `watchedPubkeys`
   *  rewrites the watched_by inverted index in the same transaction. */
  server.put("/preferences", async (request, reply) => {
    const pubkey = (request as any).pubkey;
    if (!pubkey) return reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" });

    const body = validate(preferencesBody, request.body, reply);
    if (!body) return;
    if (body.spaceMuteUntil && Object.keys(body.spaceMuteUntil).length > MAX_SPACE_MODES) {
      return reply
        .status(400)
        .send({ error: "Validation error", details: [{ path: "spaceMuteUntil", message: "too many" }] });
    }
    if (body.spaceModes && Object.keys(body.spaceModes).length > MAX_SPACE_MODES) {
      return reply
        .status(400)
        .send({ error: "Validation error", details: [{ path: "spaceModes", message: "too many" }] });
    }

    const watched = body.watchedPubkeys ? [...new Set(body.watchedPubkeys)] : undefined;

    await db.transaction(async (tx) => {
      await tx
        .insert(notificationPreferences)
        .values({
          pubkey,
          enabled: body.enabled ?? true,
          mentions: body.mentions ?? true,
          dms: body.dms ?? true,
          newFollowers: body.newFollowers ?? true,
          chatMessages: body.chatMessages ?? true,
          mutedSpaces: body.mutedSpaces ?? [],
          replies: body.replies ?? true,
          reactions: body.reactions ?? true,
          reposts: body.reposts ?? null,
          zaps: body.zaps ?? true,
          releases: body.releases ?? true,
          friendRequests: body.friendRequests ?? true,
          musicUpdates: body.musicUpdates ?? true,
          spaceReports: body.spaceReports ?? true,
          everyone: body.everyone ?? true,
          everyoneMutedSpaces: body.everyoneMutedSpaces ?? [],
          spaceMuteUntil: body.spaceMuteUntil ?? {},
          spaceModes: body.spaceModes ?? {},
          watchedPubkeys: watched ?? [],
          dndUntil: body.dndUntil ?? null,
        })
        .onConflictDoUpdate({
          target: notificationPreferences.pubkey,
          set: {
            ...(body.enabled !== undefined && { enabled: body.enabled }),
            ...(body.mentions !== undefined && { mentions: body.mentions }),
            ...(body.dms !== undefined && { dms: body.dms }),
            ...(body.newFollowers !== undefined && { newFollowers: body.newFollowers }),
            ...(body.chatMessages !== undefined && { chatMessages: body.chatMessages }),
            ...(body.mutedSpaces !== undefined && { mutedSpaces: body.mutedSpaces }),
            ...(body.replies !== undefined && { replies: body.replies }),
            ...(body.reactions !== undefined && { reactions: body.reactions }),
            ...(body.reposts !== undefined && { reposts: body.reposts }),
            ...(body.zaps !== undefined && { zaps: body.zaps }),
            ...(body.releases !== undefined && { releases: body.releases }),
            ...(body.friendRequests !== undefined && { friendRequests: body.friendRequests }),
            ...(body.musicUpdates !== undefined && { musicUpdates: body.musicUpdates }),
            ...(body.spaceReports !== undefined && { spaceReports: body.spaceReports }),
            ...(body.everyone !== undefined && { everyone: body.everyone }),
            ...(body.everyoneMutedSpaces !== undefined && { everyoneMutedSpaces: body.everyoneMutedSpaces }),
            ...(body.spaceMuteUntil !== undefined && { spaceMuteUntil: body.spaceMuteUntil }),
            // A client that only knows the plain list: mutes that already ran
            // out leave the map, or they would outrank the mute it just wrote.
            ...(body.mutedSpaces !== undefined &&
              body.spaceMuteUntil === undefined && {
                spaceMuteUntil: sql`COALESCE((
                  SELECT jsonb_object_agg(m.key, m.value)
                  FROM jsonb_each(${notificationPreferences.spaceMuteUntil}) AS m
                  WHERE m.value = 'null'::jsonb
                     OR (m.value #>> '{}')::bigint > ${Math.floor(Date.now() / 1000)}::bigint
                ), '{}'::jsonb)`,
              }),
            ...(body.spaceModes !== undefined && { spaceModes: body.spaceModes }),
            ...(watched !== undefined && { watchedPubkeys: watched }),
            ...(body.dndUntil !== undefined && { dndUntil: body.dndUntil }),
            updatedAt: new Date(),
          },
        });

      if (watched !== undefined) {
        await tx.delete(watchedBy).where(eq(watchedBy.watcherPubkey, pubkey));
        if (watched.length > 0) {
          await tx
            .insert(watchedBy)
            .values(watched.map((authorPubkey) => ({ authorPubkey, watcherPubkey: pubkey })));
        }
      }
    });

    return { data: { success: true } };
  });
};
