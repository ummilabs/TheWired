import { z } from "zod";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { moderationService } from "../services/moderationService.js";
import { permissionService } from "../services/permissionService.js";
import { notifySpaceChanged } from "../services/spaceSignalService.js";
import { isFeedSource } from "../services/feedSources.js";
import { AUDIT_PAGE_MAX, listSpaceAudit, SPACE_AUDIT_ACTIONS, type SpaceAuditAction } from "../services/auditLog.js";
import { activeBanOf, activeMutesOf, nowSeconds } from "../services/spaceStanding.js";
import { REPORT_ID_PATTERN } from "../services/reportService.js";
import { SETTLE_OUTCOMES, spaceReportService } from "../services/spaceReportService.js";
import { spacesMemberOf } from "../services/musicVisibility.js";
import { requireChannelInSpace, requirePubkey, requireSpacePermission } from "../lib/authz.js";
import { isEncryptedSpaceId } from "../lib/encryptedSpace.js";
import { validate, hexId, limitParam, nonEmptyString } from "../lib/validation.js";

/**
 * Moderating a space's members (docs/MODERATION.md). Every action needs its
 * permission AND a higher rank than its target; none works on the creator.
 * A ban or a mute made by someone above the actor is not theirs to undo. The
 * same ranks decide who sees a report.
 */

const DAY = 86_400;
/** A timed ban longer than this is a permanent one said another way. */
const MAX_BAN_SECONDS = 3650 * DAY;
/** Keeping someone quiet for longer than this is what a ban is for. */
const MAX_MUTE_SECONDS = 365 * DAY;

const reason = z
  .string()
  .trim()
  .max(500)
  .nullish()
  .transform((v) => v || undefined);

const spaceIdParamsSchema = z.object({
  spaceId: nonEmptyString,
});

const spaceAndPubkeyParamsSchema = z.object({
  spaceId: nonEmptyString,
  pubkey: hexId,
});

const spaceAndMuteIdParamsSchema = z.object({
  spaceId: nonEmptyString,
  muteId: nonEmptyString,
});

/** `durationSeconds` counts from the server's clock and wins over `expiresAt`
 *  (unix seconds). Neither = until someone lifts it. */
const banBodySchema = z.object({
  pubkey: hexId,
  reason,
  durationSeconds: z.number().int().min(1).max(MAX_BAN_SECONDS).nullish(),
  expiresAt: z.number().int().nullish(),
});

const muteBodySchema = z.object({
  pubkey: hexId,
  durationSeconds: z.coerce.number().int().min(1).max(MAX_MUTE_SECONDS),
  channelId: nonEmptyString.nullish(),
  reason,
});

const kickBodySchema = z.object({ reason });

const spaceAndReportIdParamsSchema = z.object({
  spaceId: nonEmptyString,
  reportId: z.string().regex(REPORT_ID_PATTERN),
});

const reportsQuerySchema = z.object({
  limit: limitParam(50, 100),
  /** The `nextCursor` of the page before. */
  cursor: z.string().regex(REPORT_ID_PATTERN).optional(),
});

const settleBodySchema = z.object({ outcome: z.enum(SETTLE_OUTCOMES) });

const auditQuerySchema = z.object({
  limit: limitParam(50, AUDIT_PAGE_MAX),
  /** The `nextCursor` of the page before. */
  cursor: z.string().max(128).optional(),
  /** Comma-separated; an unknown one is refused rather than ignored. */
  action: z
    .string()
    .max(400)
    .optional()
    .transform((v) => (v ? v.split(",").map((a) => a.trim()).filter(Boolean) : undefined))
    .pipe(z.array(z.enum(SPACE_AUDIT_ACTIONS)).max(SPACE_AUDIT_ACTIONS.length).optional()),
  target: hexId.optional(),
  actor: hexId.optional(),
});

/** The actor outranks the target (never the creator, an equal, or
 *  themselves); 403 and false otherwise. */
async function requireOutranks(spaceId: string, actor: string, target: string, reply: FastifyReply): Promise<boolean> {
  const hierarchy = await permissionService.checkHierarchy(spaceId, actor, target);
  if (hierarchy.allowed) return true;
  reply.status(403).send({ error: hierarchy.reason, code: "FORBIDDEN" });
  return false;
}

/** What someone above the actor decided stays: 403 and false when `decidedBy`
 *  outranks them. {@link requireOutranks} can't settle this: whoever is banned
 *  holds no role. Judged by today's roles, so it ends when the person who
 *  decided leaves or loses theirs. */
async function requireMayUndo(
  spaceId: string,
  actor: string,
  what: "ban" | "mute",
  decidedBy: string | undefined,
  reply: FastifyReply,
): Promise<boolean> {
  if (!decidedBy || !(await permissionService.checkHierarchy(spaceId, decidedBy, actor)).allowed) return true;
  reply.status(403).send({
    error: `Someone above you made this ${what}, so you can't change or lift it`,
    code: "DECIDED_ABOVE",
  });
  return false;
}

/** When a ban ends, or `undefined` for never. `null` after replying 400. A
 *  time in the past would remove someone and ban nobody; one in milliseconds
 *  would never end. */
function banEnd(body: z.output<typeof banBodySchema>, reply: FastifyReply): number | undefined | null {
  const now = nowSeconds();
  if (body.durationSeconds != null) return now + body.durationSeconds;
  if (body.expiresAt == null) return undefined;
  if (body.expiresAt > now && body.expiresAt <= now + MAX_BAN_SECONDS) return body.expiresAt;
  reply.status(400).send({
    error: "expiresAt must be a time in the future, in unix seconds",
    code: "INVALID_EXPIRY",
  });
  return null;
}

export const moderationRoutes: FastifyPluginAsync = async (server) => {
  // ── Your own standing ──────────────────────────────────────

  /**
   * GET /:spaceId/moderation/me — Whether you are banned or muted here, and
   * until when. For anyone signed in, so someone who was removed can be told
   * why the space is gone. Never who did it, nor the reason they wrote: that is
   * for the moderators. A space that doesn't exist answers like one you were
   * never in.
   *
   * `reports` says that what members report here reaches the space's
   * moderators, whether you are one who gets to see it, and how much is open.
   */
  server.get<{ Params: { spaceId: string } }>("/:spaceId/moderation/me", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;
    const params = validate(spaceIdParamsSchema, request.params, reply);
    if (!params) return;

    const [ban, mutes, spaces, reviewer] = await Promise.all([
      activeBanOf(params.spaceId, pubkey),
      activeMutesOf(params.spaceId, pubkey),
      spacesMemberOf([params.spaceId], pubkey),
      spaceReportService.reviewerOf(params.spaceId, pubkey),
    ]);
    return {
      data: {
        member: spaces.has(params.spaceId),
        ban: ban ? { expiresAt: ban.expiresAt } : null,
        mutes: mutes.map((m) => ({ channelId: m.channelId, expiresAt: m.expiresAt })),
        reports: { review: reviewer !== null, open: reviewer ? await spaceReportService.countOpen(params.spaceId, reviewer) : 0 },
      },
    };
  });

  // ── Bans ───────────────────────────────────────────────────

  /** GET /:spaceId/moderation/bans — List active bans */
  server.get<{ Params: { spaceId: string } }>(
    "/:spaceId/moderation/bans",
    async (request, reply) => {
      const params = validate(spaceIdParamsSchema, request.params, reply);
      if (!params) return;
      const pubkey = requirePubkey(request, reply);
      if (!pubkey) return;
      if (!(await requireSpacePermission(params.spaceId, pubkey, "BAN_MEMBERS", reply))) return;

      const bansList = await moderationService.listBans(params.spaceId);
      return { data: bansList };
    },
  );

  /** POST /:spaceId/moderation/bans — Ban someone, for good or for a time. A
   *  second ban on the same person replaces the first. */
  server.post<{ Params: { spaceId: string } }>(
    "/:spaceId/moderation/bans",
    async (request, reply) => {
      const params = validate(spaceIdParamsSchema, request.params, reply);
      if (!params) return;
      const body = validate(banBodySchema, request.body, reply);
      if (!body) return;
      const authPubkey = requirePubkey(request, reply);
      if (!authPubkey) return;
      if (!(await requireSpacePermission(params.spaceId, authPubkey, "BAN_MEMBERS", reply))) return;
      if (!(await requireOutranks(params.spaceId, authPubkey, body.pubkey, reply))) return;
      const standing = await activeBanOf(params.spaceId, body.pubkey);
      if (!(await requireMayUndo(params.spaceId, authPubkey, "ban", standing?.bannedBy, reply))) return;
      const expiresAt = banEnd(body, reply);
      if (expiresAt === null) return;

      const inFeed = await isFeedSource(params.spaceId, body.pubkey);
      const ban = await moderationService.banMember(params.spaceId, {
        pubkey: body.pubkey,
        reason: body.reason,
        bannedBy: authPubkey,
        expiresAt,
      });
      notifySpaceChanged(params.spaceId, inFeed ? ["members", "moderation", "feed"] : ["members", "moderation"]);
      return { data: ban };
    },
  );

  /** DELETE /:spaceId/moderation/bans/:pubkey — Unban */
  server.delete<{ Params: { spaceId: string; pubkey: string } }>(
    "/:spaceId/moderation/bans/:pubkey",
    async (request, reply) => {
      const params = validate(spaceAndPubkeyParamsSchema, request.params, reply);
      if (!params) return;
      const authPubkey = requirePubkey(request, reply);
      if (!authPubkey) return;
      if (!(await requireSpacePermission(params.spaceId, authPubkey, "BAN_MEMBERS", reply))) return;
      const standing = await activeBanOf(params.spaceId, params.pubkey);
      if (!(await requireMayUndo(params.spaceId, authPubkey, "ban", standing?.bannedBy, reply))) return;

      const inFeed = await isFeedSource(params.spaceId, params.pubkey);
      await moderationService.unbanMember(params.spaceId, params.pubkey, authPubkey);
      notifySpaceChanged(params.spaceId, inFeed ? ["moderation", "feed"] : "moderation");
      return { data: { success: true } };
    },
  );

  // ── Mutes ──────────────────────────────────────────────────

  /** GET /:spaceId/moderation/mutes — List active mutes */
  server.get<{ Params: { spaceId: string } }>(
    "/:spaceId/moderation/mutes",
    async (request, reply) => {
      const params = validate(spaceIdParamsSchema, request.params, reply);
      if (!params) return;
      const pubkey = requirePubkey(request, reply);
      if (!pubkey) return;
      if (!(await requireSpacePermission(params.spaceId, pubkey, "MUTE_MEMBERS", reply))) return;

      const mutesList = await moderationService.listMutes(params.spaceId);
      return { data: mutesList };
    },
  );

  /** POST /:spaceId/moderation/mutes — Mute someone in the space, or in one
   *  channel of it. A second mute in the same place replaces the first. */
  server.post<{ Params: { spaceId: string } }>(
    "/:spaceId/moderation/mutes",
    async (request, reply) => {
      const params = validate(spaceIdParamsSchema, request.params, reply);
      if (!params) return;
      const body = validate(muteBodySchema, request.body, reply);
      if (!body) return;
      const authPubkey = requirePubkey(request, reply);
      if (!authPubkey) return;
      if (!(await requireSpacePermission(params.spaceId, authPubkey, "MUTE_MEMBERS", reply))) return;
      if (!(await requireOutranks(params.spaceId, authPubkey, body.pubkey, reply))) return;
      if (body.channelId) {
        // A channel the moderator can't see answers like one that isn't there.
        const view = await permissionService.check(params.spaceId, authPubkey, "VIEW_CHANNEL", body.channelId);
        if (!view.allowed) return reply.status(404).send({ error: "Channel not found", code: "NOT_FOUND" });
        const channel = await requireChannelInSpace(params.spaceId, body.channelId, reply);
        if (!channel) return;
        // It would answer "muted" and stop nothing.
        if (isEncryptedSpaceId(params.spaceId) && channel.type !== "voice" && channel.type !== "video") {
          return reply.status(409).send({
            error: "Posts in an encrypted space don't say which channel they are in. Mute them in the whole space instead.",
            code: "CHANNEL_SEALED",
          });
        }
      }
      const standing = await activeMutesOf(params.spaceId, body.pubkey);
      const replaced = standing.find((m) => m.channelId === (body.channelId ?? null));
      if (!(await requireMayUndo(params.spaceId, authPubkey, "mute", replaced?.mutedBy, reply))) return;

      const mute = await moderationService.muteMember(params.spaceId, {
        pubkey: body.pubkey,
        reason: body.reason,
        mutedBy: authPubkey,
        durationSeconds: body.durationSeconds,
        channelId: body.channelId ?? undefined,
      });
      notifySpaceChanged(params.spaceId, "moderation");
      return { data: mute };
    },
  );

  /** DELETE /:spaceId/moderation/mutes/:muteId — Unmute. Whoever could not
   *  have muted them can't lift it either: two moderators of the same rank
   *  would free each other from any mute. */
  server.delete<{ Params: { spaceId: string; muteId: string } }>(
    "/:spaceId/moderation/mutes/:muteId",
    async (request, reply) => {
      const params = validate(spaceAndMuteIdParamsSchema, request.params, reply);
      if (!params) return;
      const authPubkey = requirePubkey(request, reply);
      if (!authPubkey) return;
      if (!(await requireSpacePermission(params.spaceId, authPubkey, "MUTE_MEMBERS", reply))) return;

      const mute = await moderationService.getMute(params.spaceId, params.muteId);
      if (!mute) return reply.status(404).send({ error: "Mute not found", code: "NOT_FOUND" });
      if (mute.pubkey === authPubkey) {
        return reply.status(403).send({ error: "You can't lift your own mute", code: "FORBIDDEN" });
      }
      if (!(await requireOutranks(params.spaceId, authPubkey, mute.pubkey, reply))) return;
      const mutedBy = mute.expiresAt > nowSeconds() ? mute.mutedBy : undefined;
      if (!(await requireMayUndo(params.spaceId, authPubkey, "mute", mutedBy, reply))) return;

      await moderationService.unmuteMember(params.spaceId, params.muteId, authPubkey);
      notifySpaceChanged(params.spaceId, "moderation");
      return { data: { success: true } };
    },
  );

  // ── Kick ───────────────────────────────────────────────────

  /** POST /:spaceId/moderation/kick/:pubkey — Remove someone, who may come
   *  back. Body: { reason? } */
  server.post<{ Params: { spaceId: string; pubkey: string } }>(
    "/:spaceId/moderation/kick/:pubkey",
    async (request, reply) => {
      const params = validate(spaceAndPubkeyParamsSchema, request.params, reply);
      if (!params) return;
      const body = validate(kickBodySchema, request.body ?? {}, reply);
      if (!body) return;
      const authPubkey = requirePubkey(request, reply);
      if (!authPubkey) return;
      if (!(await requireSpacePermission(params.spaceId, authPubkey, "MANAGE_MEMBERS", reply))) return;
      if (!(await requireOutranks(params.spaceId, authPubkey, params.pubkey, reply))) return;

      await moderationService.kickMember(params.spaceId, params.pubkey, authPubkey, body.reason);
      notifySpaceChanged(params.spaceId, ["members", "moderation"]);
      return { data: { success: true } };
    },
  );

  // ── Reports ─────────────────────────────────────────────────

  /**
   * GET /:spaceId/moderation/reports — What was reported in this space and is
   * still open, the latest first, one entry per thing. For anyone who may
   * delete messages, mute, kick or ban here, and only what is about people they
   * outrank, in channels they see. Never who reported it. `?limit=&cursor=`;
   * `open` counts everything there is, `nextCursor` is null on the last page.
   */
  server.get<{ Params: { spaceId: string } }>(
    "/:spaceId/moderation/reports",
    async (request, reply) => {
      const params = validate(spaceIdParamsSchema, request.params, reply);
      if (!params) return;
      const query = validate(reportsQuerySchema, request.query ?? {}, reply);
      if (!query) return;
      const pubkey = requirePubkey(request, reply);
      if (!pubkey) return;
      const reviewer = await spaceReportService.reviewerOf(params.spaceId, pubkey);
      if (!reviewer) return reply.status(403).send({ error: "Missing permission", code: "FORBIDDEN" });

      const { reports, open, nextCursor } = await spaceReportService.list(params.spaceId, reviewer, query);
      return { data: reports, open, nextCursor };
    },
  );

  /**
   * POST /:spaceId/moderation/reports/:reportId/settle — Close it for the space.
   * Body: { outcome: "dismissed" | "deleted" | "muted" }, which has to be so. A
   * kick, a ban and a moderator's delete settle what they answer by themselves.
   * The platform admins' copy stays as it is.
   */
  server.post<{ Params: { spaceId: string; reportId: string } }>(
    "/:spaceId/moderation/reports/:reportId/settle",
    async (request, reply) => {
      const params = validate(spaceAndReportIdParamsSchema, request.params, reply);
      if (!params) return;
      const body = validate(settleBodySchema, request.body, reply);
      if (!body) return;
      const pubkey = requirePubkey(request, reply);
      if (!pubkey) return;
      const reviewer = await spaceReportService.reviewerOf(params.spaceId, pubkey);
      if (!reviewer) return reply.status(403).send({ error: "Missing permission", code: "FORBIDDEN" });

      const result = await spaceReportService.settle(params.spaceId, params.reportId, reviewer, body.outcome);
      if (!result.ok) return reply.status(result.status).send({ error: result.error, code: result.code });
      notifySpaceChanged(params.spaceId, "moderation");
      return { data: { settled: result.settled } };
    },
  );

  // ── Audit Log ───────────────────────────────────────────────

  /**
   * GET /:spaceId/moderation/audit-log — What moderators did, newest first. A
   * settled report shows only to those who could have seen it open.
   * `?limit=&cursor=&action=ban,mute&target=<pubkey>&actor=<pubkey>`.
   * `nextCursor` is null on the last page.
   */
  server.get<{ Params: { spaceId: string } }>(
    "/:spaceId/moderation/audit-log",
    async (request, reply) => {
      const params = validate(spaceIdParamsSchema, request.params, reply);
      if (!params) return;
      const pubkey = requirePubkey(request, reply);
      if (!pubkey) return;

      // Require BAN_MEMBERS or MANAGE_MEMBERS to view audit log
      const [ban, manage] = await Promise.all([
        permissionService.check(params.spaceId, pubkey, "BAN_MEMBERS"),
        permissionService.check(params.spaceId, pubkey, "MANAGE_MEMBERS"),
      ]);
      if (!ban.allowed && !manage.allowed) {
        return reply.status(403).send({ error: "Missing permission", code: "FORBIDDEN" });
      }
      const query = validate(auditQuerySchema, request.query ?? {}, reply);
      if (!query) return;

      const { entries, nextBefore } = await listSpaceAudit(params.spaceId, {
        viewer: pubkey,
        limit: query.limit,
        before: query.cursor,
        actions: query.action as SpaceAuditAction[] | undefined,
        target: query.target,
        actor: query.actor,
      });
      return { data: entries, nextCursor: nextBefore };
    },
  );
};
