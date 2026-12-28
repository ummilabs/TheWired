import { z } from "zod";
import type { FastifyPluginAsync, FastifyBaseLogger } from "fastify";
import { db } from "../db/connection.js";
import { spaces, spaceTags } from "../db/schema/spaces.js";
import { spaceMembers } from "../db/schema/members.js";
import { spaceChannels } from "../db/schema/channels.js";
import { eq, and, inArray, asc, sql, type SQL } from "drizzle-orm";
import { roleService } from "../services/roleService.js";
import { channelService } from "../services/channelService.js";
import { channelLayoutService } from "../services/channelLayoutService.js";
import { loadSpaceAccess, visibleLayout } from "../services/channelAccess.js";
import { validate, nonEmptyString, limitParam, offsetParam, sharedImageUrl } from "../lib/validation.js";
import { requirePubkey, requireSpaceCreator, requireSpacePermission } from "../lib/authz.js";
import { notifySpaceChanged } from "../services/spaceSignalService.js";
import { voiceModeration } from "../services/voiceModeration.js";
import { spaceReadAccess } from "../lib/spaceReadGate.js";
import { reviewerReach } from "../services/spaceReportService.js";
import { notBanned } from "../services/spaceStanding.js";
import { feedSourcesOf } from "../services/feedSources.js";
import { checkHostRelayUrl } from "../lib/relayUrlGuard.js";
import { config } from "../config.js";

const listQuerySchema = z.object({
  limit: limitParam(50, 100),
  offset: offsetParam,
});

const idParamsSchema = z.object({
  id: nonEmptyString,
});

/** New space ids: what clients generate (hex, `e2e1-<hex>`), nothing that can
 *  collide with a LiveKit room prefix. */
const NEW_SPACE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RESERVED_SPACE_IDS = new Set(["dm"]);

/**
 * What a new space's id must not be found in. An id stands for one space or
 * group and its history, here and on the relay, which counts the members of
 * both alike.
 */
const idUses = (id: string): SQL[] => [
  sql`SELECT 1 FROM app.retired_space_ids WHERE space_id = ${id}`,
  sql`SELECT 1 FROM relay.groups WHERE group_id = ${id}`,
  sql`SELECT 1 FROM relay.retired_groups WHERE group_id = ${id}`,
  sql`SELECT 1 FROM relay.events WHERE h_tags @> ARRAY[${id}]::text[] LIMIT 1`,
];

/** Whether an id is or was in use besides by an existing space; `null` when the
 *  check itself failed (the caller refuses rather than guess). */
async function spaceIdUsed(id: string, log: FastifyBaseLogger): Promise<boolean | null> {
  for (const use of idUses(id)) {
    try {
      const rows = (await db.execute(use)) as unknown as unknown[];
      if (rows.length > 0) return true;
    } catch (err) {
      // A table the relay has not created (yet) holds no id.
      const e = err as { code?: string; cause?: { code?: string } };
      if ((e.code ?? e.cause?.code) === "42P01") continue;
      log.error({ err }, "space id lookup failed");
      return null;
    }
  }
  return false;
}

const createSpaceBodySchema = z.object({
  id: nonEmptyString.max(128),
  name: nonEmptyString.max(100),
  hostRelay: nonEmptyString.max(2048).url(),
  picture: sharedImageUrl.optional(),
  about: z.string().max(2000).optional(),
  category: z.string().max(50).optional(),
  language: z.string().max(32).optional(),
  mode: z.enum(["read", "read-write"]).optional(),
  channels: z
    .array(z.object({ type: nonEmptyString.max(32), label: nonEmptyString.max(100) }))
    .max(50)
    .optional(),
});

/** PATCH /:id — the editable metadata. `null` clears about/picture. */
const updateSpaceBodySchema = z
  .object({
    name: nonEmptyString.max(100).optional(),
    about: z.string().max(2000).nullable().optional(),
    picture: sharedImageUrl.nullable().optional(),
  })
  .refine((b) => b.name !== undefined || b.about !== undefined || b.picture !== undefined, {
    message: "Nothing to update",
  });

const validateIdsBodySchema = z.object({
  ids: z.array(z.string()).min(1).max(100),
});

export const spacesRoutes: FastifyPluginAsync = async (server) => {
  server.get<{ Querystring: { limit?: string; offset?: string } }>("/", async (request, reply) => {
    const query = validate(listQuerySchema, request.query, reply);
    if (!query) return;

    const limit = query.limit as number;
    const offset = query.offset as number;
    // Unlisted spaces are invite-only; only Discover-listed ones are enumerable.
    const results = await db.select().from(spaces).where(eq(spaces.listed, true)).limit(limit).offset(offset);
    return { data: results, meta: { limit, offset } };
  });

  /** GET /my-spaces — Return all spaces the authenticated user is a member of,
   *  including channels and feed sources. Used as a recovery path when the
   *  client's IndexedDB cache is empty (logout/reimport, cache wipe, etc.). */
  server.get("/my-spaces", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    // Find all spaces this pubkey belongs to
    const memberships = await db.select({ spaceId: spaceMembers.spaceId })
      .from(spaceMembers)
      .where(and(eq(spaceMembers.pubkey, pubkey), notBanned(spaceMembers.spaceId, pubkey)));

    if (memberships.length === 0) return { data: [] };

    const spaceIds = memberships.map((m) => m.spaceId);
    const spaceRows = await db.select().from(spaces).where(inArray(spaces.id, spaceIds));

    // Batch-load channels and feed sources for all spaces
    const channelRows = await db.select().from(spaceChannels)
      .where(inArray(spaceChannels.spaceId, spaceIds))
      .orderBy(asc(spaceChannels.position));
    const feedsBySpace = await feedSourcesOf(spaceIds);

    const channelsBySpace: Record<string, typeof channelRows> = {};
    for (const ch of channelRows) {
      (channelsBySpace[ch.spaceId] ??= []).push(ch);
    }
    const [{ categoriesBySpace, revisionBySpace }, accessBySpace] = await Promise.all([
      channelLayoutService.layoutsForSpaces(spaceIds),
      loadSpaceAccess(spaceIds, pubkey, { categories: true }),
    ]);
    // Only the channels (and subfolders) this member may view.
    const visibleBySpace = new Map(
      spaceIds.map((id) => [
        id,
        visibleLayout(accessBySpace.get(id)!, channelsBySpace[id] ?? [], categoriesBySpace[id] ?? []),
      ]),
    );

    const result = spaceRows.map((s) => ({
      space: {
        id: s.id,
        name: s.name,
        picture: s.picture,
        about: s.about,
        mode: s.mode,
        hostRelay: s.hostRelay,
        creatorPubkey: s.creatorPubkey,
        memberCount: s.memberCount ?? 0,
        listed: s.listed,
      },
      channels: visibleBySpace.get(s.id)?.channels ?? [],
      categories: visibleBySpace.get(s.id)?.categories ?? [],
      layoutRevision: revisionBySpace[s.id] ?? 0,
      feedPubkeys: feedsBySpace.get(s.id) ?? [],
      // They get to see what members report there (docs/MODERATION.md).
      reviewsReports: reviewerReach(accessBySpace.get(s.id)!, (channelsBySpace[s.id] ?? []).map((c) => c.id)) !== null,
    }));

    return { data: result };
  });

  server.get<{ Params: { id: string } }>("/:id", async (request, reply) => {
    const params = validate(idParamsSchema, request.params, reply);
    if (!params) return;

    const [space] = await db.select().from(spaces).where(eq(spaces.id, params.id)).limit(1);
    if (!space) {
      return reply.status(404).send({ error: "Space not found", code: "NOT_FOUND" });
    }
    if ((await spaceReadAccess(request, params.id, "space")) === "limited") {
      // What an invite preview shows anyway; no creator, relay or listing data.
      return {
        data: {
          id: space.id,
          name: space.name,
          picture: space.picture,
          about: space.about,
          memberCount: space.memberCount,
          mode: space.mode,
        },
      };
    }
    const [tags, roles] = await Promise.all([
      db.select().from(spaceTags).where(eq(spaceTags.spaceId, params.id)),
      roleService.listRoles(params.id),
    ]);
    return { data: { ...space, tags: tags.map((t) => t.tag), roles } };
  });

  /**
   * POST / — Bootstrap a new space on the backend.
   * Creates the space record, seeds default channels, seeds default roles,
   * and registers the creator as a member+admin — all in one call.
   * This avoids FK issues from multi-step fire-and-forget chains.
   */
  server.post("/", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const body = validate(createSpaceBodySchema, request.body, reply);
    if (!body) return;

    const mode = body.mode === "read" ? "read" : "read-write";

    // Determine create-vs-update. POST /spaces is BOTH the creation call and the
    // cache-wipe recovery call (re-register after IndexedDB loss), so the update
    // branch must stay idempotent for the original creator — but it must NEVER
    // let a non-creator claim or overwrite an existing space (#0 takeover).
    const [existing] = await db.select().from(spaces).where(eq(spaces.id, body.id)).limit(1);

    if (existing) {
      // Legacy creator-less rows are not claimable via POST (no live path creates
      // them; an operator backfills creator_pubkey by hand).
      if (!existing.creatorPubkey || existing.creatorPubkey !== pubkey) {
        return reply.status(403).send({
          error: "A space with this id already exists and is owned by someone else",
          code: "SPACE_EXISTS",
        });
      }
      // Creator re-registration: update metadata only. creatorPubkey is NEVER in
      // the set, and the where-clause re-asserts the creator guard so even an
      // upstream bug cannot flip ownership. hostRelay/category/language are managed
      // via the relay-registration flow, not here.
      await db
        .update(spaces)
        .set({ name: body.name, picture: body.picture ?? null, about: body.about ?? null, mode })
        .where(and(eq(spaces.id, body.id), eq(spaces.creatorPubkey, pubkey)));
      notifySpaceChanged(body.id, "meta");
      return { data: { id: body.id } };
    }

    // Create branch. A new id is plain ([A-Za-z0-9_-]): voice rooms are named
    // `<spaceId>:<channelId>` and 1:1 call rooms `dm:<roomId>`, so a colon or
    // the id `dm` would let a space's rooms overlap the calls'. Existing rows
    // (the branch above) keep whatever id they have.
    if (!NEW_SPACE_ID_RE.test(body.id) || RESERVED_SPACE_IDS.has(body.id.toLowerCase())) {
      return reply.status(400).send({ error: "id: use letters, digits, '-' and '_'", code: "INVALID_SPACE_ID" });
    }
    const used = await spaceIdUsed(body.id, request.log);
    if (used === null) {
      return reply.status(503).send({
        error: "Could not check the space id, try again",
        code: "RELAY_CHECK_UNAVAILABLE",
      });
    }
    if (used) {
      return reply.status(403).send({
        error: "This id belongs to another group or to a space that was deleted",
        code: "SPACE_EXISTS",
      });
    }

    // hostRelay is checked here only: re-registration (above)
    // never changes it, so a legacy row's value cannot block cache recovery.
    // Only the PUBLIC relay URL is exempt: RELAY_URL is the internal address
    // (ws://relay:7777 in production), which no member's client can reach.
    const hostRelay = checkHostRelayUrl(body.hostRelay, [config.publicRelayUrl]);
    if (!hostRelay.ok) {
      return reply.status(400).send({
        error: `hostRelay: ${hostRelay.reason ?? "not allowed"}`,
        code: "INVALID_HOST_RELAY",
      });
    }

    // onConflictDoNothing guards a concurrent-create race; if we lost it,
    // re-resolve ownership rules against the winner's row.
    const inserted = await db
      .insert(spaces)
      .values({
        id: body.id,
        name: body.name,
        hostRelay: body.hostRelay,
        picture: body.picture ?? null,
        about: body.about ?? null,
        category: body.category ?? null,
        language: body.language ?? null,
        mode,
        creatorPubkey: pubkey,
        memberCount: 1,
        createdAt: Date.now(),
      })
      .onConflictDoNothing({ target: spaces.id })
      .returning({ id: spaces.id });

    if (inserted.length === 0) {
      // Lost the create race — someone else just created it. Treat as the
      // existing-space branch above (their row, not ours).
      const [winner] = await db.select().from(spaces).where(eq(spaces.id, body.id)).limit(1);
      if (!winner || winner.creatorPubkey !== pubkey) {
        return reply.status(403).send({
          error: "A space with this id already exists and is owned by someone else",
          code: "SPACE_EXISTS",
        });
      }
      // We somehow are the creator of the winner row — fall through to seeding.
    }

    // Step 2: Register creator as a space member
    await db
      .insert(spaceMembers)
      .values({ spaceId: body.id, pubkey })
      .onConflictDoNothing();

    // Step 3: Seed default roles (idempotent + serialized; the verified creator only)
    await roleService.seedDefaultRoles(body.id, pubkey);

    // Step 4: Seed channels
    if (body.channels) {
      await channelService.seedChannels(body.id, body.channels);
    } else {
      await channelService.seedDefaultChannels(body.id);
    }

    return { data: { id: body.id } };
  });

  /**
   * PATCH /:id — Edit a space's name / about / picture (MANAGE_SPACE; the
   * Admin role and the creator pass through permissionService's admin
   * bypass). Until this route existed desktop's General tab saved locally
   * only, so a rename never reached other members or devices.
   * Returns the full row in GET /:id's shape so clients can apply it as-is.
   */
  server.patch<{ Params: { id: string } }>("/:id", async (request, reply) => {
    const params = validate(idParamsSchema, request.params, reply);
    if (!params) return;
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;
    const body = validate(updateSpaceBodySchema, request.body, reply);
    if (!body) return;

    const [existing] = await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, params.id)).limit(1);
    if (!existing) return reply.status(404).send({ error: "Space not found", code: "NOT_FOUND" });
    if (!(await requireSpacePermission(params.id, pubkey, "MANAGE_SPACE", reply))) return;

    const patch: Partial<{ name: string; about: string | null; picture: string | null }> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.about !== undefined) patch.about = body.about?.trim() || null;
    if (body.picture !== undefined) patch.picture = body.picture || null;
    await db.update(spaces).set(patch).where(eq(spaces.id, params.id));

    const [space] = await db.select().from(spaces).where(eq(spaces.id, params.id)).limit(1);
    const tags = await db.select().from(spaceTags).where(eq(spaceTags.spaceId, params.id));
    notifySpaceChanged(params.id, "meta");
    return { data: { ...space, tags: tags.map((t) => t.tag) } };
  });

  /** DELETE /:id — Delete a space (admin only). CASCADE FKs handle related
   *  records; a trigger retires the id (migration 0061). */
  server.delete<{ Params: { id: string } }>("/:id", async (request, reply) => {
    const params = validate(idParamsSchema, request.params, reply);
    if (!params) return;

    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const id = params.id;

    // Creator-only delete (legacy creator-less spaces fall back to MANAGE_SPACE).
    if (!(await requireSpaceCreator(id, pubkey, reply))) return;

    // Delete space — CASCADE foreign keys clean up channels, members, roles, invites, tags
    await db.delete(spaces).where(eq(spaces.id, id));
    notifySpaceChanged(id, "deleted");
    voiceModeration.spacesDeleted([id]);

    return { data: { deleted: true } };
  });

  /** POST /validate — Check which space IDs still exist (for stale cache cleanup). */
  server.post("/validate", async (request, reply) => {
    const body = validate(validateIdsBodySchema, request.body, reply);
    if (!body) return;

    const ids = body.ids;

    const rows = await db
      .select({ id: spaces.id })
      .from(spaces)
      .where(inArray(spaces.id, ids));

    const existingSet = new Set(rows.map((r) => r.id));
    const existing = ids.filter((id) => existingSet.has(id));
    const deleted = ids.filter((id) => !existingSet.has(id));

    return { data: { existing, deleted } };
  });
};
