import type { FastifyPluginAsync, onRequestHookHandler } from "fastify";
import { z } from "zod";
import { db } from "../db/connection.js";
import { nip05Identities } from "../db/schema/nip05.js";
import { eq, or } from "drizzle-orm";
import { validate, nonEmptyString } from "../lib/validation.js";
import { config } from "../config.js";
import { USERNAME_REGEX, isReservedUsername, nip05Addresses } from "../lib/nip05.js";

const nostrJsonQuery = z.object({
  name: z.string().optional(),
});

const checkUsernameParams = z.object({
  username: z.string().min(1).max(30).transform((s) => s.toLowerCase()),
});

const registerBody = z.object({
  username: nonEmptyString,
});

/**
 * A claimed name as the API returns it. `addresses` is the name on every
 * served domain (config.nip05Domains), in served order; `nip05` is the first
 * of them, kept for clients written when there was one domain. The address a
 * person shows is whichever one they put in their kind 0, so it is not stored
 * or returned here.
 */
function identity(username: string) {
  const addresses = nip05Addresses(username, config.nip05Domains);
  return { username, nip05: addresses[0], addresses };
}

function rateLimited(): Error {
  const err = new Error("rate limit exceeded") as Error & { statusCode: number; code: string };
  err.statusCode = 429;
  err.code = "RATE_LIMITED";
  return err;
}

export const nip05Routes: FastifyPluginAsync = async (server) => {
  // This path comes straight from the proxy, past the gateway's limiter, so it
  // gets the share pages' per-IP limit (routes/linkPreview.ts) in its own bucket.
  const limit = server.rateLimit({
    max: config.shareRateLimitPerMin,
    timeWindow: 60_000,
    errorResponseBuilder: () => rateLimited(),
  }) as onRequestHookHandler;

  /**
   * GET /.well-known/nostr.json?name=<username>
   * NIP-05 identity verification endpoint.
   * The proxy forwards this path here from the web root of every served
   * domain (config.nip05Domains). A name is the same on all of them, so the
   * answer does not depend on the Host.
   */
  server.get("/.well-known/nostr.json", { onRequest: limit }, async (request, reply) => {
    const query = validate(nostrJsonQuery, request.query, reply);
    if (!query) return;

    const { name } = query;

    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Content-Type", "application/json");

    // Nothing outside the name rules can be held, so it needs no lookup (and a
    // NUL byte would be a database error rather than an unknown name).
    const lower = name?.toLowerCase() ?? "";
    if (!USERNAME_REGEX.test(lower)) {
      return { names: {}, relays: {} };
    }

    const row = await db
      .select()
      .from(nip05Identities)
      .where(eq(nip05Identities.username, lower))
      .limit(1);

    if (row.length === 0) {
      return { names: {}, relays: {} };
    }

    const pubkey = row[0].pubkey;
    return {
      names: { [lower]: pubkey },
      relays: { [pubkey]: [config.publicRelayUrl] },
    };
  });
};

export const nip05ApiRoutes: FastifyPluginAsync = async (server) => {
  /**
   * GET /domains — the domains a claimed name is valid on. Public. A client
   * offers a domain only when this lists it; a server that answers 404 here
   * predates the list and serves thewired.app alone.
   */
  server.get("/domains", async () => {
    return { data: { domains: config.nip05Domains } };
  });

  /**
   * GET /check/:username — Check if a username is available
   */
  server.get<{ Params: { username: string } }>("/check/:username", async (request, reply) => {
    const params = validate(checkUsernameParams, request.params, reply);
    if (!params) return;

    const username = params.username;

    if (!USERNAME_REGEX.test(username)) {
      return { data: { available: false, reason: "Invalid username. Use a-z, 0-9, _, ., - (1-30 chars)." } };
    }
    if (isReservedUsername(username)) {
      return { data: { available: false, reason: "This username is reserved." } };
    }

    const existing = await db
      .select({ username: nip05Identities.username })
      .from(nip05Identities)
      .where(eq(nip05Identities.username, username))
      .limit(1);

    return { data: { available: existing.length === 0 } };
  });

  /**
   * POST /register — Claim a username (requires auth)
   * Body: { username: string }
   * The name is claimed on every served domain at once. Claiming the name the
   * caller already holds succeeds again, so a retry after a lost response and
   * a client that registers on every profile save both get the identity back.
   */
  server.post("/register", async (request, reply) => {
    const pubkey = (request as any).pubkey as string | undefined;
    if (!pubkey) {
      return reply.status(401).send({ error: "Authentication required", code: "UNAUTHORIZED", statusCode: 401 });
    }

    const body = validate(registerBody, request.body, reply);
    if (!body) return;

    const { username } = body;

    const lower = username.toLowerCase();

    // The name the caller already holds comes first: one held since before it
    // became reserved is still its holder's. A different held name is reported
    // only after the name rules, because clients read ALREADY_REGISTERED as "go
    // on" and would publish a reserved or invalid name that never verifies.
    const existingForPubkey = await db
      .select({ username: nip05Identities.username })
      .from(nip05Identities)
      .where(eq(nip05Identities.pubkey, pubkey))
      .limit(1);

    const held = existingForPubkey[0]?.username;
    if (held === lower) return { data: identity(held) };

    if (!USERNAME_REGEX.test(lower)) {
      return reply.status(400).send({
        error: "Invalid username. Use a-z, 0-9, _, ., - (1-30 chars).",
        code: "INVALID_USERNAME", statusCode: 400,
      });
    }
    if (isReservedUsername(lower)) {
      return reply.status(400).send({
        error: "This username is reserved.",
        code: "RESERVED_USERNAME", statusCode: 400,
      });
    }
    if (held !== undefined) {
      return reply.status(409).send({
        error: `You already have the username "${held}" (${nip05Addresses(held, config.nip05Domains).join(", ")}). Release it first to claim a new one.`,
        code: "ALREADY_REGISTERED", statusCode: 409,
      });
    }

    // The unique constraints decide (username, and one name per pubkey): an
    // insert that conflicts with either writes nothing. Reading the result is
    // sturdier than matching the driver's 23505, which Drizzle wraps in a
    // `cause` — the old `err.code` test never matched and a taken name
    // answered 500.
    for (let attempt = 0; attempt < 2; attempt++) {
      const inserted = await db
        .insert(nip05Identities)
        .values({ username: lower, pubkey })
        .onConflictDoNothing()
        .returning({ username: nip05Identities.username });
      if (inserted.length > 0) return { data: identity(lower) };

      const rows = await db
        .select({ username: nip05Identities.username, pubkey: nip05Identities.pubkey })
        .from(nip05Identities)
        .where(or(eq(nip05Identities.username, lower), eq(nip05Identities.pubkey, pubkey)));
      const holder = rows.find((r) => r.username === lower);
      // The caller's own concurrent request for this name got there first.
      if (holder?.pubkey === pubkey) return { data: identity(lower) };
      if (holder) break;
      // Nobody holds the name but the caller has one: a concurrent request of
      // theirs claimed a different name.
      if (rows.length > 0) {
        return reply.status(409).send({
          error: "You already have a username. Release it first to claim a new one.",
          code: "ALREADY_REGISTERED", statusCode: 409,
        });
      }
      // Neither row is there any more: the holder released the name between
      // the insert and this read, so it is free. Try once more, and never say
      // ALREADY_REGISTERED to a caller who holds nothing.
    }

    return reply.status(409).send({
      error: "This username is already taken.",
      code: "USERNAME_TAKEN", statusCode: 409,
    });
  });

  /**
   * GET /me — Get the current user's NIP-05 identity
   */
  server.get("/me", async (request, reply) => {
    const pubkey = (request as any).pubkey as string | undefined;
    if (!pubkey) {
      return reply.status(401).send({ error: "Authentication required", code: "UNAUTHORIZED", statusCode: 401 });
    }

    const row = await db
      .select()
      .from(nip05Identities)
      .where(eq(nip05Identities.pubkey, pubkey))
      .limit(1);

    if (row.length === 0) {
      return { data: null };
    }

    return { data: identity(row[0].username) };
  });

  /**
   * DELETE /me — Release the current user's username
   */
  server.delete("/me", async (request, reply) => {
    const pubkey = (request as any).pubkey as string | undefined;
    if (!pubkey) {
      return reply.status(401).send({ error: "Authentication required", code: "UNAUTHORIZED", statusCode: 401 });
    }

    const result = await db
      .delete(nip05Identities)
      .where(eq(nip05Identities.pubkey, pubkey))
      .returning({ username: nip05Identities.username });

    if (result.length === 0) {
      return reply.status(404).send({ error: "No NIP-05 identity found", code: "NOT_FOUND", statusCode: 404 });
    }

    return { data: { released: result[0].username } };
  });
};
