import { z } from "zod";
import type { FastifyPluginAsync } from "fastify";
import { validate, hexId, limitParam } from "../lib/validation.js";
import { requireAdmin } from "../lib/authz.js";
import {
  REPORT_ACTIONS,
  REPORT_ID_PATTERN,
  reportService,
  serializeReports,
} from "../services/reportService.js";
import { liftSuspension, restoreEvent } from "../services/platformModeration.js";
import { config } from "../config.js";
import { nostrFeedStatus } from "../services/nostrFeed/read.js";
import { LEDGER_PAGE_MAX, listPlatformAudit, listRemovals, listSuspensions } from "../services/platformLedger.js";

/**
 * Platform admin routes (ADMIN_PUBKEYS, NIP-98). The minimum viable review
 * surface for reports — soot's in-app admin inbox and the `pnpm reports:*`
 * CLI both sit on the same service functions.
 *
 *   GET  /admin/reports?status=open|actioned|dismissed&target=&cursor=&limit=
 *        → { data: { reports: Report[], nextCursor: string | null } }
 *   GET  /admin/reports/:id
 *        → { data: { report, reporter?, target: { priorReports, distinctReporters, event?, presence?, removed?,
 *                    profile?, account?, space?, suspended?, suspensionMode? } } }
 *   POST /admin/reports/:id/resolve  { action, note?, all? } → { data: { report, closedSiblings } }
 *   GET  /admin/suspensions?mode=suspended|shadowed   (who is suspended or shadowed now)
 *   POST /admin/suspensions/:pubkey/lift  { note? }   (reverses suspend_pubkey / shadow_pubkey)
 *   GET  /admin/removals                              (posts taken down now)
 *   POST /admin/tombstones/:eventId/restore { note? } (reverses remove_event / remove_music)
 *   GET  /admin/audit-log?action=a,b&target=&actor=   (every platform action on record)
 *   GET  /admin/nostr-feed                            (how the ranked nostr feed is doing)
 *
 * The three lists take `limit` and `cursor` and answer `nextCursor`.
 */

const listQuery = z.object({
  status: z.enum(["open", "actioned", "dismissed"]).default("open"),
  /** Only the reports about this account, or about anything it posted. */
  target: hexId.optional(),
  cursor: z.string().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const idParams = z.object({ id: z.string().regex(REPORT_ID_PATTERN) });

const resolveBody = z.object({
  action: z.enum(REPORT_ACTIONS),
  note: z.string().max(1000).nullish(),
  /** With `dismiss`: every open report about the same account, not just this. */
  all: z.boolean().optional(),
});

const noteBody = z.object({ note: z.string().max(1000).nullish() }).default({});

const pageQuery = z.object({ cursor: z.string().max(128).optional(), limit: limitParam(50, LEDGER_PAGE_MAX) });
const suspensionsQuery = pageQuery.extend({ mode: z.enum(["suspended", "shadowed"]).optional() });
const auditQuery = pageQuery.extend({
  action: z
    .string()
    .max(400)
    .regex(/^[a-z_]+(,[a-z_]+)*$/)
    .transform((v) => v.split(","))
    .optional(),
  target: hexId.optional(),
  actor: hexId.optional(),
});

export const adminRoutes: FastifyPluginAsync = async (server) => {
  server.get("/reports", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const q = validate(listQuery, request.query, reply);
    if (!q) return;
    const page = await reportService.list({ status: q.status, target: q.target, cursor: q.cursor, limit: q.limit });
    if (!page) return reply.status(400).send({ error: "Invalid cursor", code: "INVALID_CURSOR" });
    return { data: { reports: await serializeReports(page.reports), nextCursor: page.nextCursor } };
  });

  server.get("/reports/:id", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const params = validate(idParams, request.params, reply);
    if (!params) return;
    const row = await reportService.get(params.id);
    if (!row) return reply.status(404).send({ error: "Report not found", code: "NOT_FOUND" });
    return { data: await reportService.detail(row) };
  });

  server.post("/reports/:id/resolve", async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) return;
    const params = validate(idParams, request.params, reply);
    if (!params) return;
    const body = validate(resolveBody, request.body ?? {}, reply);
    if (!body) return;
    const note = body.note?.trim() || null;
    const result = await reportService.resolve(params.id, body.action, admin, note, { all: body.all });
    if (!result.ok) return reply.status(result.status).send({ error: result.error, code: result.code });
    const [report] = await serializeReports([result.report]);
    return { data: { report, closedSiblings: result.siblings } };
  });

  server.get("/suspensions", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const q = validate(suspensionsQuery, request.query, reply);
    if (!q) return;
    const { suspensions, nextBefore } = await listSuspensions({ mode: q.mode, limit: q.limit, before: q.cursor });
    return { data: { suspensions, nextCursor: nextBefore } };
  });

  server.get("/removals", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const q = validate(pageQuery, request.query, reply);
    if (!q) return;
    const { removals, nextBefore } = await listRemovals({ limit: q.limit, before: q.cursor });
    return { data: { removals, nextCursor: nextBefore } };
  });

  server.get("/audit-log", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const q = validate(auditQuery, request.query, reply);
    if (!q) return;
    const { entries, nextBefore } = await listPlatformAudit({
      limit: q.limit,
      before: q.cursor,
      actions: q.action,
      target: q.target,
      actor: q.actor,
    });
    return { data: { entries, nextCursor: nextBefore } };
  });

  server.get("/nostr-feed", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    return { data: await nostrFeedStatus(config.nostrFeed) };
  });

  server.post("/suspensions/:pubkey/lift", async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) return;
    const params = validate(z.object({ pubkey: hexId }), request.params, reply);
    if (!params) return;
    const body = validate(noteBody, request.body ?? {}, reply);
    if (!body) return;
    const lifted = await liftSuspension(params.pubkey, admin, body.note?.trim() || null);
    if (!lifted) return reply.status(404).send({ error: "Not suspended", code: "NOT_SUSPENDED" });
    return { data: { lifted: true } };
  });

  server.post("/tombstones/:eventId/restore", async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) return;
    const params = validate(z.object({ eventId: hexId }), request.params, reply);
    if (!params) return;
    const body = validate(noteBody, request.body ?? {}, reply);
    if (!body) return;
    const result = await restoreEvent(params.eventId, admin, body.note?.trim() || null);
    if (!result.ok) {
      switch (result.code) {
        case "NOT_REMOVED":
          return reply.status(404).send({ error: "Not removed", code: result.code });
        case "NO_COPY":
          return reply.status(409).send({ error: "No copy was kept", code: result.code });
        case "RELAY_REFUSED":
          // The removal stays in force; nothing changed.
          return reply
            .status(502)
            .send({ error: `The relay did not take the event: ${result.message}`, code: result.code });
      }
    }
    return { data: { restored: true } };
  });
};
