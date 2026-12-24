import type { FastifyPluginAsync } from "fastify";
import { SHARE_ASSET_FILES, SHARE_ASSET_PREFIX, shareAsset } from "../services/share/assets.js";

/**
 * The share pages' fonts and grain tile, served same-origin on both share
 * hosts (soot.win, thewired.app) under one versioned path. The edge routes
 * /_share/* here. The files never change under a version, so they are cached
 * for a year.
 */
export const shareAssetRoutes: FastifyPluginAsync = async (server) => {
  server.get<{ Params: { "*": string } }>(`${SHARE_ASSET_PREFIX}/*`, async (request, reply) => {
    const name = request.params["*"];
    // Own keys only: `__proto__` or `constructor` must be a 404, not a 500.
    const entry = Object.prototype.hasOwnProperty.call(SHARE_ASSET_FILES, name) ? SHARE_ASSET_FILES[name] : undefined;
    if (!entry) return reply.status(404).send({ error: "Not found", code: "NOT_FOUND" });
    return reply
      .header("Content-Type", entry.type)
      .header("Cache-Control", "public, max-age=31536000, immutable")
      .send(shareAsset(entry.file));
  });
};
