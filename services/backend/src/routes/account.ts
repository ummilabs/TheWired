import { z } from "zod";
import type { FastifyPluginAsync } from "fastify";
import { validate, hexId } from "../lib/validation.js";
import { requirePubkey } from "../lib/authz.js";
import { suspensionService } from "../services/suspensionService.js";
import {
  accountDeletionService,
  undecidedSpaces,
  validateVanishEvent,
} from "../services/accountDeletionService.js";

/**
 * DELETE /account — delete everything this operator holds for the caller
 * (App Store 5.1.1(v), NIP-62).
 *   NIP-98 (gateway) + the signed kind 62 in the body: a second proof of
 *   intent, because the gateway's replay guard fails open on a Redis error
 *   and this cannot be undone.
 * GET /account/deletion — the current status, for polling.
 * GET /account/standing — { data: { suspended: { since, reason? } | null } }.
 *     A shadowed account gets null like anyone.
 *
 * 200 { data: { status: "complete", requestedAt, completedAt, deleted } }
 * 202 { data: { status: "pending", requestedAt, deleted } } — a step failed;
 *     the next call (or the next backend start) finishes the job.
 */
const deleteBody = z.object({
  confirm: z.literal("delete-account"),
  vanishEvent: z.object({
    id: hexId,
    pubkey: hexId,
    created_at: z.number().int(),
    kind: z.number().int(),
    // A kind 62 names relays; a few dozen tags is plenty, and each value is
    // compared as a URL.
    tags: z.array(z.array(z.string().max(2048)).max(8)).max(64),
    content: z.string().max(1000),
    sig: z.string().regex(/^[0-9a-f]{128}$/),
  }),
  ownedSpaces: z.enum(["delete", "orphan"]).optional(),
});

export const accountRoutes: FastifyPluginAsync = async (server) => {
  server.delete("/", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;
    const body = validate(deleteBody, request.body ?? {}, reply);
    if (!body) return;

    const existing = await accountDeletionService.get(pubkey);
    const nowSec = Math.floor(Date.now() / 1000);
    const rejection = validateVanishEvent(body.vanishEvent, pubkey, nowSec, {
      // A retry of the recorded request may arrive after the 10-minute window.
      checkFreshness: !existing || existing.vanishEventId !== body.vanishEvent.id,
    });
    if (rejection) return reply.status(rejection.status).send({ error: rejection.error, code: rejection.code });

    // Ask whenever the purge is going to meet spaces nobody has decided on. It
    // runs for a new request (one with a newer vanish) and again for one that
    // is pending, whose choice still holds.
    const pending = existing?.status === "pending" ? existing : null;
    const recorded = existing && body.vanishEvent.created_at <= existing.vanishCreatedAt ? existing : null;
    if (!body.ownedSpaces && (pending || !recorded)) {
      const owned = await undecidedSpaces(pubkey, {
        decided: pending?.ownedSpaces ? pending.requestedAt : undefined,
        until: recorded?.requestedAt,
      });
      if (owned.length > 0) {
        return reply.status(409).send({
          error: "You created spaces: choose ownedSpaces \"delete\" or \"orphan\"",
          code: "OWNS_SPACES",
          spaces: owned,
        });
      }
    }

    const result = await accountDeletionService.request(pubkey, body.vanishEvent, body.ownedSpaces ?? null);
    return reply.status(result.status === "complete" ? 200 : 202).send({ data: result });
  });

  server.get("/standing", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;
    return { data: { suspended: await suspensionService.ownStanding(pubkey) } };
  });

  server.get("/deletion", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;
    const row = await accountDeletionService.get(pubkey);
    if (!row) return { data: { status: "none" } };
    return { data: accountDeletionService.outcome(row) };
  });
};
