import { z } from "zod";
import type { FastifyPluginAsync } from "fastify";
import { validate } from "../lib/validation.js";
import { hiddenAmong, hiddenSlots } from "../services/hiddenContent.js";

/**
 * What the apps leave out wherever they read it from (services/hiddenContent.ts).
 * No sign-in, and the same answers for everyone.
 *
 * GET /moderation/hidden?have=<version>: what needs no question.
 *   → { data: { version, bits, slots: number[] } }
 *   → { data: { version, unchanged: true } } when `have` is still the version.
 * POST /moderation/hidden/check { hashes }: the few things that do.
 *   → { data: { version, hidden: [Hash, until | null][] } }, those that are hidden.
 */
const HASHES_MAX = 20;
const query = z.object({ have: z.string().regex(/^[0-9a-f]{1,64}$/).optional() });
const question = z.object({ hashes: z.array(z.string().regex(/^[0-9a-f]{16}$/)).min(1).max(HASHES_MAX) });

export const hiddenRoutes: FastifyPluginAsync = async (server) => {
  server.get("/hidden", async (request, reply) => {
    const q = validate(query, request.query, reply);
    if (!q) return;
    const table = await hiddenSlots();
    reply.header("cache-control", "public, max-age=30");
    return { data: q.have === table.version ? { version: table.version, unchanged: true } : table };
  });

  // In the body and not in the address, which ends up in logs: it says what
  // somebody is looking at.
  server.post("/hidden/check", async (request, reply) => {
    const body = validate(question, request.body, reply);
    if (!body) return;
    reply.header("cache-control", "no-store");
    return { data: await hiddenAmong(body.hashes) };
  });
};
