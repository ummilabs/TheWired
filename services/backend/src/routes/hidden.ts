import { z } from "zod";
import type { FastifyPluginAsync } from "fastify";
import { validate } from "../lib/validation.js";
import { hiddenContent } from "../services/hiddenContent.js";

/**
 * GET /moderation/hidden?have=<version>: what the apps leave out wherever they
 * read it from (services/hiddenContent.ts).
 *   → { data: { version, accounts: Hash[], posts: Hash[], addresses: [Hash, until][] } }
 *   → { data: { version, unchanged: true } } when `have` is still the version.
 * No sign-in, and the same for everyone.
 */
const query = z.object({ have: z.string().regex(/^[0-9a-f]{1,64}$/).optional() });

export const hiddenRoutes: FastifyPluginAsync = async (server) => {
  server.get("/hidden", async (request, reply) => {
    const q = validate(query, request.query, reply);
    if (!q) return;
    const content = await hiddenContent();
    reply.header("cache-control", "public, max-age=30");
    return { data: q.have === content.version ? { version: content.version, unchanged: true } : content };
  });
};
