import type { FastifyInstance } from "fastify";

/**
 * The answer to a signed-in request belongs to that account, so no cache on
 * the way may keep it. Signed in means an identity the gateway checked, or an
 * Authorization header a route checks itself (Blossom tokens).
 *
 * A route whose answer is the same for everyone and worth caching (media,
 * share pages, transcode lookups) sets its own Cache-Control, and that stays.
 */
export function registerSignedInNoStore(server: FastifyInstance): void {
  server.addHook("onSend", (request, reply, payload, done) => {
    const signedIn = (request as any).pubkey !== undefined || request.headers.authorization !== undefined;
    if (signedIn && !reply.hasHeader("cache-control")) {
      reply.header("cache-control", "no-store");
    }
    done(null, payload);
  });
}
