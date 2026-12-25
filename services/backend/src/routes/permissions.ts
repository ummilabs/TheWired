import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { permissionService } from "../services/permissionService.js";
import { validate, hexId, nonEmptyString } from "../lib/validation.js";
import { requirePubkey } from "../lib/authz.js";

const checkQuery = z.object({
  spaceId: nonEmptyString,
  pubkey: hexId,
  permission: nonEmptyString,
  channelId: z.string().optional(),
});

export const permissionsRoutes: FastifyPluginAsync = async (server) => {
  server.get("/check", async (request, reply) => {
    const callerPubkey = requirePubkey(request, reply);
    if (!callerPubkey) return;

    const query = validate(checkQuery, request.query, reply);
    if (!query) return;

    // Checking someone else is a moderation tool. It used to be open to any
    // caller (and could re-add a departed creator as a side effect).
    if (query.pubkey !== callerPubkey) {
      const manager = await permissionService.check(query.spaceId, callerPubkey, "MANAGE_MEMBERS");
      if (!manager.allowed) {
        return reply.status(403).send({ error: "Missing MANAGE_MEMBERS permission", code: "FORBIDDEN" });
      }
    }

    const result = await permissionService.check(query.spaceId, query.pubkey, query.permission, query.channelId);
    return { data: result };
  });
};
