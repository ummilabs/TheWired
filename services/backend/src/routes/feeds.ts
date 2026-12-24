import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { feedService } from "../services/feedService.js";
import { validate, limitParam, positiveInt } from "../lib/validation.js";
import { MAX_CHIP_CHARS } from "../lib/musicSearchDoc.js";
import { requirePubkey } from "../lib/authz.js";

const trendingQuery = z.object({
  period: z.enum(["1h", "6h", "24h", "7d"]).optional(),
  kind: z.coerce.number().int().min(0).max(65535).optional(),
  limit: limitParam(50, 200),
  genre: z.string().max(MAX_CHIP_CHARS).optional(),
});

const personalizedQuery = z.object({
  page: positiveInt(1000).default(1),
  pageSize: positiveInt(100).default(20),
});

export const feedsRoutes: FastifyPluginAsync = async (server) => {
  server.get("/trending", async (request, reply) => {
    const query = validate(trendingQuery, request.query, reply);
    if (!query) return;

    const results = await feedService.getTrending({
      period: query.period ?? "24h",
      kind: query.kind,
      limit: query.limit,
      genre: query.genre,
    });
    return { data: results };
  });

  server.get("/personalized", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const query = validate(personalizedQuery, request.query, reply);
    if (!query) return;

    const results = await feedService.getPersonalized(pubkey, {
      page: query.page,
      pageSize: query.pageSize,
    });
    return { data: results };
  });
};
