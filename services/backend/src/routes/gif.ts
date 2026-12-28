import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  getTrendingGifs,
  searchGifs,
  getAutocomplete,
  registerShare,
} from "../services/gifService.js";
import { validate, nonEmptyString, limitParam } from "../lib/validation.js";

/** What somebody typed: a long paste searches by its beginning. */
const MAX_SEARCH_LENGTH = 100;
const searchText = nonEmptyString.transform((text) => text.slice(0, MAX_SEARCH_LENGTH));
/** Opaque values the GIF service hands out: refused when longer, never cut. */
const cursorParam = z.string().max(512).optional();
const gifId = nonEmptyString.max(128);

const trendingQuerySchema = z.object({
  limit: limitParam(20, 50),
  pos: cursorParam,
});

const searchQuerySchema = z.object({
  q: searchText,
  limit: limitParam(20, 50),
  pos: cursorParam,
});

const autocompleteQuerySchema = z.object({
  q: searchText,
});

const registerShareBodySchema = z.object({
  id: gifId,
  searchTerm: z.string().transform((text) => text.slice(0, MAX_SEARCH_LENGTH)).optional(),
});

/** What failed goes to the log; the caller learns only that it did. */
function sendGifError(request: FastifyRequest, reply: FastifyReply, err: unknown, what: string) {
  request.log.error({ err }, what);
  return reply.status(502).send({ error: "GIFs are not available right now", code: "GIF_API_ERROR" });
}

export async function gifRoutes(app: FastifyInstance) {
  /** GET /gif/trending -- Fetch trending GIFs */
  app.get<{
    Querystring: { limit?: string; pos?: string };
  }>("/trending", async (request, reply) => {
    const query = validate(trendingQuerySchema, request.query, reply);
    if (!query) return;

    try {
      const result = await getTrendingGifs(query.limit, query.pos);
      return reply.send({ data: result });
    } catch (err) {
      return sendGifError(request, reply, err, "GIF trending fetch failed");
    }
  });

  /** GET /gif/search -- Search GIFs by query */
  app.get<{
    Querystring: { q: string; limit?: string; pos?: string };
  }>("/search", async (request, reply) => {
    const query = validate(searchQuerySchema, request.query, reply);
    if (!query) return;

    try {
      const result = await searchGifs(query.q, query.limit, query.pos);
      return reply.send({ data: result });
    } catch (err) {
      return sendGifError(request, reply, err, "GIF search failed");
    }
  });

  /** GET /gif/autocomplete -- Get search suggestions */
  app.get<{
    Querystring: { q: string };
  }>("/autocomplete", async (request, reply) => {
    const query = validate(autocompleteQuerySchema, request.query, reply);
    if (!query) return;

    try {
      const results = await getAutocomplete(query.q);
      return reply.send({ data: results });
    } catch (err) {
      return sendGifError(request, reply, err, "GIF autocomplete failed");
    }
  });

  /** POST /gif/register-share -- Record a share event (API TOS) */
  app.post<{
    Body: { id: string; searchTerm?: string };
  }>("/register-share", async (request, reply) => {
    const body = validate(registerShareBodySchema, request.body, reply);
    if (!body) return;

    await registerShare(body.id, body.searchTerm);
    return reply.status(204).send();
  });
}
