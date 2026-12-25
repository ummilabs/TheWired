import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { contentService } from "../services/contentService.js";
import { permissionService } from "../services/permissionService.js";
import { validate, hexId, nonEmptyString } from "../lib/validation.js";
import { requirePubkey } from "../lib/authz.js";

const contentParams = z.object({
  id: nonEmptyString.max(128),
});

const pinBody = z.object({
  eventId: hexId,
  channelId: nonEmptyString.max(128),
});

const scheduleBody = z.object({
  content: nonEmptyString.max(10_000),
  channelId: nonEmptyString.max(128),
  scheduledAt: z.number().int().positive(),
  kind: z.number().int().min(0).max(65535).optional(),
});

export const contentRoutes: FastifyPluginAsync = async (server) => {
  server.post<{ Params: { id: string } }>("/spaces/:id/pin", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const params = validate(contentParams, request.params, reply);
    if (!params) return;
    const body = validate(pinBody, request.body, reply);
    if (!body) return;

    const perm = await permissionService.check(params.id, pubkey, "PIN_MESSAGES", body.channelId);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason ?? "Forbidden", code: "FORBIDDEN" });
    }

    await contentService.pinMessage(params.id, body.channelId, body.eventId, pubkey);
    return { data: { success: true } };
  });

  server.post<{ Params: { id: string } }>("/spaces/:id/schedule", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const params = validate(contentParams, request.params, reply);
    if (!params) return;
    const body = validate(scheduleBody, request.body, reply);
    if (!body) return;

    const perm = await permissionService.check(params.id, pubkey, "MANAGE_MESSAGES", body.channelId);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason ?? "Forbidden", code: "FORBIDDEN" });
    }

    await contentService.scheduleMessage(params.id, body.channelId, body.content, body.scheduledAt, pubkey, body.kind);
    return { data: { success: true } };
  });
};
