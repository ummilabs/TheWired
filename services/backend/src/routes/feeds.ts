import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { SEARCH_TYPE_KINDS, type SearchType } from "../lib/eventSearchDoc.js";
import { feedService } from "../services/feedService.js";
import { validate, limitParam, positiveInt } from "../lib/validation.js";
import { MAX_CHIP_CHARS } from "../lib/musicSearchDoc.js";
import { requirePubkey } from "../lib/authz.js";
import { config } from "../config.js";
import { CURSOR, readNostrFeed } from "../services/nostrFeed/read.js";

/** There is one window, the last day. A `period` some client still sends is
 *  ignored, like any other parameter this route does not know. */
const trendingQuery = z.object({
  /** Notes, articles or media, as in GET /search. */
  type: z.enum(Object.keys(SEARCH_TYPE_KINDS) as [SearchType, ...SearchType[]]).optional(),
  kind: z.coerce.number().int().min(0).max(65_535).optional(),
  limit: limitParam(50, 200),
  genre: z.string().max(MAX_CHIP_CHARS).optional(),
});

const personalizedQuery = z.object({
  page: positiveInt(1000).default(1),
  pageSize: positiveInt(100).default(20),
});

/** The same answer for everybody: who asks is not looked at. */
const nostrQuery = z.object({
  order: z.enum(["algorithm", "top"]).default("algorithm"),
  /** For `top`. */
  window: z.enum(["6h", "24h", "7d"]).default("24h"),
  cursor: z.string().regex(CURSOR).optional(),
  limit: limitParam(30, 100),
});

export const feedsRoutes: FastifyPluginAsync = async (server) => {
  server.get("/trending", async (request, reply) => {
    const query = validate(trendingQuery, request.query, reply);
    if (!query) return;

    const kinds = query.type ? SEARCH_TYPE_KINDS[query.type] : query.kind === undefined ? undefined : [query.kind];
    const results = await feedService.getTrending({ kinds, limit: query.limit, genre: query.genre });
    return { data: results };
  });

  // Notes from public relays, ranked (docs/NOSTR_FEED.md).
  server.get("/nostr", async (request, reply) => {
    const query = validate(nostrQuery, request.query, reply);
    if (!query) return;
    const unavailable = () => reply.status(503).send({ error: "This order is not available right now", code: "FEED_UNAVAILABLE" });
    if (config.nostrFeed !== "serve") return unavailable();

    const name = query.order === "top" ? (`top-${query.window}` as const) : "algorithm";
    const page = await readNostrFeed(name, query.limit, query.cursor);
    if (page === "unavailable") return unavailable();
    if (page === "gone") return reply.status(410).send({ error: "This list has ended, start again", code: "FEED_ENDED" });
    return { data: page };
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
