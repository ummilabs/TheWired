import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { SEARCH_TYPE_KINDS, type SearchType } from "../lib/eventSearchDoc.js";
import { searchService } from "../services/searchService.js";
import { validate, nonEmptyString, limitParam, offsetParam } from "../lib/validation.js";

/** The start of what somebody typed: the engine reads only the first ten words.
 *  The cut can fall inside an emoji, and the engine refuses half of one. */
const cut = (q: string) => q.slice(0, 200).toWellFormed();
const searchText = nonEmptyString.transform(cut);

const searchQuery = z.object({
  q: searchText,
  /** Notes, articles or media. People, music and spaces have their own search. */
  type: z.enum(Object.keys(SEARCH_TYPE_KINDS) as [SearchType, ...SearchType[]]).optional(),
  kind: z.coerce.number().int().min(0).max(65_535).optional(),
  limit: limitParam(20, 100),
});

const musicSearchQuery = z.object({
  q: searchText,
  type: z.enum(["track", "album"]).optional(),
  limit: limitParam(20, 100),
  genre: z.string().optional(),
});

// `q` is optional here, unlike the other search routes: the q-less form is the
// default "people worth following" browse list, not a degenerate search.
const peopleSearchQuery = z.object({
  q: z.string().transform(cut).optional(),
  hasNip05: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
  sort: z.string().max(50).optional(),
  limit: limitParam(30, 100),
  offset: offsetParam,
});

export const searchRoutes: FastifyPluginAsync = async (server) => {
  server.get("/", async (request, reply) => {
    const query = validate(searchQuery, request.query, reply);
    if (!query) return;

    const kinds = query.type ? SEARCH_TYPE_KINDS[query.type] : query.kind === undefined ? undefined : [query.kind];
    const results = await searchService.search(query.q, { kinds, limit: query.limit });
    return { data: results };
  });

  // GET /search/people — search AND browse. Guest-readable (no NIP-98).
  server.get("/people", async (request, reply) => {
    const query = validate(peopleSearchQuery, request.query, reply);
    if (!query) return;

    const results = await searchService.searchPeople({
      q: query.q,
      hasNip05: query.hasNip05,
      sort: query.sort,
      limit: query.limit,
      offset: query.offset,
    });
    return { data: results };
  });

  server.get("/music", async (request, reply) => {
    const query = validate(musicSearchQuery, request.query, reply);
    if (!query) return;

    const results = await searchService.searchMusic(query.q, {
      type: query.type,
      genre: query.genre,
      limit: query.limit,
    });
    return { data: results };
  });
};
