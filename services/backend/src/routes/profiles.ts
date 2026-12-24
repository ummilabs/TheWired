import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { profileCacheService } from "../services/profileCacheService.js";
import { nip05CheckService } from "../services/nip05CheckService.js";
import { validate, hexId } from "../lib/validation.js";
import { suspensionService } from "../services/suspensionService.js";
import { callerPubkey } from "../lib/authz.js";

const pubkeyParams = z.object({
  pubkey: hexId,
});

const batchBody = z.object({
  pubkeys: z.array(hexId).min(1).max(50),
  /** Somebody has the NIP-05 addresses of these people on screen. */
  checkNip05: z.boolean().optional(),
});

/** Profiles as the API returns them, with what is known of their addresses. */
async function withNip05State<T extends { pubkey: string; nip05: string | null }>(profiles: T[]) {
  const known = await nip05CheckService.statesFor(profiles);
  return profiles.map((p) => {
    const { state = null, due = false } = known.get(p.pubkey) ?? {};
    return { ...p, nip05State: state, nip05Due: due };
  });
}

export const profilesRoutes: FastifyPluginAsync = async (server) => {
  server.get<{ Params: { pubkey: string } }>("/:pubkey", async (request, reply) => {
    const params = validate(pubkeyParams, request.params, reply);
    if (!params) return;

    // A suspended or shadowed account is hidden from API responses
    // (suspend_pubkey / shadow_pubkey) — except to itself, so a shadowed
    // account still sees its own profile and learns nothing.
    const caller = callerPubkey(request);
    const hidden = caller !== params.pubkey && (await suspensionService.isSuspended(params.pubkey));
    const profile = hidden ? null : await profileCacheService.getProfile(params.pubkey);
    if (!profile) {
      return reply.status(404).send({ error: "Profile not found", code: "NOT_FOUND", statusCode: 404 });
    }
    return { data: (await withNip05State([profile]))[0] };
  });

  server.post("/batch", async (request, reply) => {
    const body = validate(batchBody, request.body, reply);
    if (!body) return;

    const profiles = await suspensionService.withoutSuspended(
      await profileCacheService.getBatchProfiles(body.pubkeys),
      (p) => p.pubkey,
    );
    // A guest reads what is known, and no domain is asked because of it.
    if (body.checkNip05 && request.headers["x-auth-pubkey"]) await nip05CheckService.askAbout(profiles);
    return { data: await withNip05State(profiles) };
  });
};
