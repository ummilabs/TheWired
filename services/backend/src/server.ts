import Fastify, { type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import { config } from "./config.js";
import { blossomRoutes } from "./routes/blossom.js";
import { healthRoutes } from "./routes/health.js";
import { spacesRoutes } from "./routes/spaces.js";
import { spaceRelaysRoutes } from "./routes/spaceRelays.js";
import { spaceEmojiRoutes } from "./routes/spaceEmoji.js";
import { relayTunnelRoutes } from "./routes/relayTunnels.js";
import { invitesRoutes } from "./routes/invites.js";
import { membersRoutes } from "./routes/members.js";
import { permissionsRoutes } from "./routes/permissions.js";
import { searchRoutes } from "./routes/search.js";
import { feedsRoutes } from "./routes/feeds.js";
import { pushRoutes } from "./routes/push.js";
import { analyticsRoutes } from "./routes/analytics.js";
import { contentRoutes } from "./routes/content.js";
import { profilesRoutes } from "./routes/profiles.js";
import { musicRoutes } from "./routes/music.js";
import { insightsRoutes } from "./routes/insights.js";
import { revisionRoutes } from "./routes/revisions.js";
import { proposalRoutes } from "./routes/proposals.js";
import { hlsRoutes } from "./routes/hls.js";
import { channelsRoutes } from "./routes/channels.js";
import { rolesRoutes } from "./routes/roles.js";
import { moderationRoutes } from "./routes/moderation.js";
import { notificationsRoutes } from "./routes/notifications.js";
import { voiceRoutes } from "./routes/voice.js";
import { gifRoutes } from "./routes/gif.js";
import { discoveryRoutes } from "./routes/discovery.js";
import { onboardingRoutes } from "./routes/onboarding.js";
import { nip05Routes, nip05ApiRoutes } from "./routes/nip05.js";
import { wellKnownRoutes } from "./routes/wellKnown.js";
import { linkPreviewRoutes } from "./routes/linkPreview.js";
import { shareAssetRoutes } from "./routes/shareAssets.js";
import { reportsRoutes } from "./routes/reports.js";
import { adminRoutes } from "./routes/admin.js";
import { accountRoutes } from "./routes/account.js";
import { mediaGrantRoutes } from "./routes/mediaGrant.js";
import { authContext } from "./middleware/authContext.js";
import { suspendedWriteGuard } from "./middleware/suspendedWriteGuard.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { registerHttpMetrics } from "./middleware/httpMetrics.js";
import { registerSignedInNoStore } from "./middleware/noStore.js";

export async function createServer() {
  const server = Fastify({
    // Behind Caddy (share pages) and Caddy → gateway (API) both on the Docker
    // network: resolve request.ip from X-Forwarded-For across those hops only,
    // so per-IP logic (report hashes, logs) sees the client, not the proxy,
    // while a direct client cannot spoof it. See config.trustProxy.
    trustProxy: config.trustProxy,
    // The default of 100 is less than the `d` tag of a release can have.
    routerOptions: { maxParamLength: 1000 },
    logger: {
      level: config.logLevel,
      serializers: {
        // Redact media capability tokens (?tk=) so they never land in request logs.
        req(request: FastifyRequest) {
          const url =
            typeof request.url === "string"
              ? request.url.replace(/([?&]tk=)[^&#]*/gi, "$1REDACTED")
              : request.url;
          return {
            method: request.method,
            url,
            hostname: request.hostname,
            remoteAddress: request.ip,
            remotePort: request.socket?.remotePort,
          };
        },
      },
    },
  });

  await server.register(cors, {
    origin:
      config.allowedOrigins.length > 0
        ? (origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => {
            if (!origin) return cb(null, true);
            if (config.allowedOrigins.includes(origin)) return cb(null, true);
            // tauri-plugin-localhost uses a random port each launch
            if (config.allowedOrigins.includes("http://localhost") && origin.startsWith("http://localhost:")) {
              return cb(null, true);
            }
            cb(null, false);
          }
        : true,
  });
  await server.register(helmet, {
    // No global CSP: this is a JSON API (a CSP is meaningless there) and the
    // HTML the backend does serve — the share pages in routes/linkPreview.ts —
    // sets its own strict policy per response.
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  });
  // One byte over the limit: at its own limit the parser cuts the file off and
  // ends it like a whole one. The extra byte is how the upload routes see that
  // it was too large, instead of keeping the first part of it.
  await server.register(multipart, { limits: { fileSize: config.maxBlobSize + 1 } });
  // Per-IP limits for the share pages, which the edge sends here past the
  // gateway (routes/linkPreview.ts). Off everywhere else: the gateway limits
  // the API.
  await server.register(rateLimit, { global: false });

  // Global hooks
  server.addHook("onRequest", authContext);
  // Suspended accounts read but don't write (after authContext: needs the pubkey).
  server.addHook("onRequest", suspendedWriteGuard);
  // Request counters and timings. The metrics themselves are served by the
  // internal listener (metricsServer.ts), never by this server.
  registerHttpMetrics(server);
  registerSignedInNoStore(server);
  server.setErrorHandler(errorHandler);

  // Register routes
  await server.register(healthRoutes);
  await server.register(spacesRoutes, { prefix: "/spaces" });
  await server.register(spaceRelaysRoutes, { prefix: "/spaces" });
  await server.register(spaceEmojiRoutes, { prefix: "/spaces" });
  await server.register(relayTunnelRoutes, { prefix: "/relays" });
  await server.register(invitesRoutes, { prefix: "/invites" });
  await server.register(membersRoutes, { prefix: "/spaces" });
  await server.register(permissionsRoutes, { prefix: "/permissions" });
  await server.register(searchRoutes, { prefix: "/search" });
  await server.register(feedsRoutes, { prefix: "/feeds" });
  await server.register(pushRoutes, { prefix: "/push" });
  await server.register(analyticsRoutes, { prefix: "/analytics" });
  await server.register(contentRoutes, { prefix: "/content" });
  await server.register(profilesRoutes, { prefix: "/profiles" });
  await server.register(musicRoutes, { prefix: "/music" });
  await server.register(insightsRoutes, { prefix: "/music" });
  await server.register(revisionRoutes, { prefix: "/music" });
  await server.register(proposalRoutes, { prefix: "/music" });
  await server.register(channelsRoutes, { prefix: "/spaces" });
  await server.register(rolesRoutes, { prefix: "/spaces" });
  await server.register(moderationRoutes, { prefix: "/spaces" });
  await server.register(notificationsRoutes, { prefix: "/notifications" });
  await server.register(voiceRoutes, { prefix: "/voice" });
  await server.register(gifRoutes, { prefix: "/gif" });
  await server.register(discoveryRoutes, { prefix: "/discovery" });
  await server.register(onboardingRoutes, { prefix: "/spaces" });
  await server.register(nip05Routes);
  await server.register(nip05ApiRoutes, { prefix: "/nip05" });
  // App Store submission: user reports (1.2), the admin review surface, and
  // account deletion (5.1.1(v)).
  await server.register(reportsRoutes, { prefix: "/reports" });
  await server.register(adminRoutes, { prefix: "/admin" });
  await server.register(accountRoutes, { prefix: "/account" });
  // Viewer grants for gated space media (docs/MEDIA_STORAGE.md §4).
  await server.register(mediaGrantRoutes, { prefix: "/media-grant" });
  // Web-root paths on soot.win and thewired.app (proxied by Caddy): the
  // universal-links association files, the share pages with their preview
  // image, embed card and oEmbed, and the pages' fonts and grain.
  await server.register(wellKnownRoutes);
  await server.register(linkPreviewRoutes);
  await server.register(shareAssetRoutes);

  // HLS routes (must register before blossomRoutes so /hls/:sha/… doesn't get
  // swallowed by the blob /:filename wildcard)
  await server.register(hlsRoutes, { prefix: "/hls" });

  // Blossom routes (root-level: GET /<sha256>, PUT /upload, DELETE /<sha256>, GET /list/<pubkey>)
  // Registered last so /:filename catch-all doesn't shadow named routes
  await server.register(blossomRoutes);

  return server;
}
