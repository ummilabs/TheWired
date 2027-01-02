import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requirePubkey, requireSpace, requireSpacePermission } from "../lib/authz.js";
import { gateSpaceRead } from "../lib/spaceReadGate.js";
import { hexId, nonEmptyString, validate } from "../lib/validation.js";
import { spaceEmojiService, type AddEmojiRefusal } from "../services/spaceEmojiService.js";
import { notifySpaceChanged } from "../services/spaceSignalService.js";

/** NIP-30: letters, digits and underscores. */
const shortcode = z.string().regex(/^[A-Za-z0-9_]{2,32}$/, "2 to 32 letters, digits or underscores");
const spaceParams = z.object({ id: nonEmptyString });
const emojiParams = z.object({ id: nonEmptyString, shortcode });
const addBody = z.object({
  // soot_ names the built-in pack.
  shortcode: shortcode.refine((s) => !s.toLowerCase().startsWith("soot_"), "soot_ is taken by the built-in emoji"),
  sha256: hexId,
});

const REFUSALS: Record<AddEmojiRefusal, [status: number, error: string]> = {
  NO_IMAGE: [404, "Upload the image to this server first"],
  NOT_AN_IMAGE: [400, "An emoji is a PNG, GIF, WebP or JPEG image"],
  TOO_LARGE: [413, "An emoji can be 256 KB at most"],
  NAME_TAKEN: [409, "This space has an emoji by that name"],
  FULL: [409, "This space has as many emoji as it can hold"],
};

/** A space's own emoji. Mounted under `/spaces` → `/spaces/:id/emoji`. */
export const spaceEmojiRoutes: FastifyPluginAsync = async (server) => {
  server.get<{ Params: { id: string } }>("/:id/emoji", async (request, reply) => {
    const params = validate(spaceParams, request.params, reply);
    if (!params) return;
    if (!(await gateSpaceRead(request, reply, params.id, "emoji"))) return;
    return { data: await spaceEmojiService.list(params.id) };
  });

  server.post<{ Params: { id: string } }>("/:id/emoji", async (request, reply) => {
    const params = validate(spaceParams, request.params, reply);
    if (!params) return;
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;
    const body = validate(addBody, request.body, reply);
    if (!body) return;
    if (!(await requireSpace(params.id, reply))) return;
    if (!(await requireSpacePermission(params.id, pubkey, "MANAGE_SPACE", reply))) return;

    const result = await spaceEmojiService.add(params.id, body, pubkey);
    if (!result.ok) {
      const [status, error] = REFUSALS[result.code];
      return reply.status(status).send({ error, code: result.code });
    }
    notifySpaceChanged(params.id, "emoji");
    return { data: result.emoji };
  });

  server.delete<{ Params: { id: string; shortcode: string } }>("/:id/emoji/:shortcode", async (request, reply) => {
    const params = validate(emojiParams, request.params, reply);
    if (!params) return;
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;
    if (!(await requireSpacePermission(params.id, pubkey, "MANAGE_SPACE", reply))) return;

    if (!(await spaceEmojiService.remove(params.id, params.shortcode))) {
      return reply.status(404).send({ error: "No emoji by that name", code: "NOT_FOUND" });
    }
    notifySpaceChanged(params.id, "emoji");
    return { data: { removed: true } };
  });
};
