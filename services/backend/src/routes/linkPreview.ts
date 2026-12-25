import type { FastifyPluginAsync, FastifyReply, FastifyRequest, onRequestHookHandler } from "fastify";
import { config } from "../config.js";
import { naddrFor, npubFor, parseShareEntity } from "../services/share/entity.js";
import { buildPage, describe, UNAVAILABLE, type Page, type ShareTarget, type MusicType } from "../services/share/model.js";
import {
  SHARE_EMBED_CSP,
  SHARE_PAGE_CSP,
  ogFor,
  platformFromUserAgent,
  renderEmbed,
  renderPage,
  renderUnavailable,
} from "../services/share/html.js";
import { siteFor, siteForUrl, sootSite, type ShareSite } from "../services/share/site.js";
import { renderOgImage } from "../services/share/ogImage.js";
import { relaysBusy } from "../services/share/relayFetch.js";
import { noteStopgap, stopgapsGiven } from "../lib/stopgap.js";

export { platformFromUserAgent, SHARE_PAGE_CSP };

/**
 * Server-rendered share pages for soot.win and thewired.app, each in its own
 * design (services/share/site.ts picks by Host): every path soot claims as a
 * universal link (routes/wellKnown.ts) answers here, past the gateway, when
 * the app isn't there to open it. Plus the preview image
 * (/og), the iframe card (/embed), oEmbed discovery (/oembed) and the public
 * JSON preview (/public/events, through the gateway as /api/public/events).
 *
 * Privacy: everything shown goes through the public gate
 * (services/publicEvents.ts). Private, encrypted, deleted, expired, suspended
 * and missing content all get ONE generic page, byte for byte the same, so
 * the page is no oracle for whether something exists.
 */

const MUSIC_TYPES = new Set<MusicType>(["track", "album", "playlist"]);
/** How long browsers and link previews may keep an answer, in seconds. */
const PAGE_MAX_AGE = 300;
/** One that says "not available": as long as a relay lookup that found nothing
 *  is remembered, so a link opened too early works a minute later. */
const UNAVAILABLE_MAX_AGE = 60;
/** The preview image, a card and a denial alike. */
const OG_MAX_AGE = 3600;
const HEX64 = /^[0-9a-f]{64}$/;
const SPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A single path segment (no `/`), at most 2000 characters, or null. These
 *  routes take wildcards rather than `:params`: an nevent with an author,
 *  kind and relay hints is longer than Fastify's 100-character param limit. */
function oneSegment(raw: string): string | null {
  return raw && !raw.includes("/") && raw.length <= 2000 ? raw : null;
}

/** The request path without its query string. */
function pathOf(url: string): string {
  return url.split("?")[0];
}

function rateLimited(): Error {
  const err = new Error("rate limit exceeded") as Error & { statusCode: number; code: string };
  err.statusCode = 429;
  err.code = "RATE_LIMITED";
  return err;
}

async function pageFor(request: FastifyRequest, target: ShareTarget | null): Promise<Page> {
  if (!target) return UNAVAILABLE;
  try {
    return await buildPage(target);
  } catch (err) {
    request.log.warn({ err }, "share page lookup failed");
    noteStopgap();
    return UNAVAILABLE;
  }
}

/**
 * Call before an answer is built. The function it returns gives the seconds the
 * answer may be cached for: `seconds`, or 0 when something had to be left out
 * because it couldn't be looked up (lib/stopgap.ts). Also 0 while relay lookups
 * are being turned away, whether or not this answer needed one: a page refused
 * without a lookup must not stand out by its header.
 */
function cacheTime(): (seconds: number) => number {
  const before = stopgapsGiven();
  const busy = relaysBusy();
  return (seconds) => (busy || relaysBusy() || stopgapsGiven() !== before ? 0 : seconds);
}

const cacheControl = (seconds: number): string => (seconds > 0 ? `public, max-age=${seconds}` : "no-store");
const maxAgeOf = (page: Page): number => (page.type === "unavailable" ? UNAVAILABLE_MAX_AGE : PAGE_MAX_AGE);

async function sendPage(request: FastifyRequest, reply: FastifyReply, target: ShareTarget | null) {
  const site = siteFor(request);
  const platform = platformFromUserAgent(request.headers["user-agent"]);
  const cacheFor = cacheTime();
  const page = await pageFor(request, target);
  const html = page.type === "unavailable" ? renderUnavailable(site, platform) : renderPage(page, site, platform);
  return reply
    .header("Content-Type", "text/html; charset=utf-8")
    .header("Content-Security-Policy", SHARE_PAGE_CSP)
    .header("Cache-Control", cacheControl(cacheFor(maxAgeOf(page))))
    .header("Vary", "User-Agent")
    .send(html);
}

/** A share target from an entity string (bech32 or hex). */
function entityTarget(raw: string, path: string, hexAs: "event" | "profile" = "event"): ShareTarget | null {
  const ref = parseShareEntity(raw, hexAs);
  return ref ? { type: "entity", ref, path } : null;
}

/** `parts` are the segments after /space/, decoded. */
function spaceTarget(parts: string[], query: Record<string, unknown>, path: string): ShareTarget | null {
  const spaceId = parts[0] ?? "";
  if (!SPACE_ID.test(spaceId)) return null;
  let channelId: string | null = null;
  if (parts[1] === "channel" && parts[2]) channelId = parts[2];
  else if (parts[1] === "feed" && parts[3]) channelId = parts[3];
  const m = typeof query.m === "string" ? query.m.toLowerCase() : null;
  const messageId = channelId && m && HEX64.test(m) ? m : null;
  return {
    type: "space",
    spaceId,
    channelId: channelId && channelId.length <= 128 ? channelId : null,
    messageId,
    path: messageId ? `${path}?m=${messageId}` : path,
  };
}

/**
 * What a share URL (on either host) points at — for oEmbed, which gets the
 * page URL, and the embed route. Same shapes the edge routes to the pages.
 */
export function targetForPath(rawPath: string, query: URLSearchParams = new URLSearchParams()): ShareTarget | null {
  // Split as typed, then decode each segment once: a slug can hold an escaped
  // slash, `?` or `#`. The page's own path keeps the segments as typed.
  const typed = rawPath.split("/").filter(Boolean);
  let parts: string[];
  try {
    parts = typed.map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
  if (parts.length === 0) return null;
  const path = `/${typed.join("/")}`;
  const [head, ...rest] = parts;
  if (parts.length === 1) return entityTarget(head, path);
  switch (head) {
    case "e":
      return rest.length === 1 ? entityTarget(rest[0], `/${typed[1]}`) : null;
    case "note":
    case "article":
      return rest.length === 1 ? entityTarget(rest[0], path) : null;
    case "profile":
      if (rest.length !== 1 || !HEX64.test(rest[0])) return null;
      return { type: "profile", pubkey: rest[0], section: query.get("section") === "music" ? "music" : null };
    case "music": {
      const [type, pubkey, slug] = rest;
      if (rest.length !== 3 || !MUSIC_TYPES.has(type as MusicType) || !HEX64.test(pubkey)) return null;
      return { type: "music", musicType: type as MusicType, pubkey, slug };
    }
    case "space":
      return spaceTarget(rest, Object.fromEntries(query), path);
    case "invite":
      if (rest.length > 2) return null;
      return { type: "invite", code: rest[0], spaceId: rest[1] ?? null, path };
    default:
      return null;
  }
}

/** The JSON form of a page: what the share page shows, as data. */
function pageJson(page: Exclude<Page, { type: "unavailable" }>, site: ShareSite) {
  const og = ogFor(page, site);
  const url = `${site.origin}${page.canonicalPath}`;
  const base = { url, nostr: page.nostrId, title: og.title, description: describe(page), image: og.image?.url ?? null };
  return { ...page, ...base };
}

export const linkPreviewRoutes: FastifyPluginAsync = async (server) => {
  // One bucket per client IP for every page, embed, oEmbed and JSON request
  // (they skip the gateway's limiter); a tighter one for rendered images.
  const pageLimit = server.rateLimit({
    max: config.shareRateLimitPerMin,
    timeWindow: 60_000,
    errorResponseBuilder: () => rateLimited(),
  }) as onRequestHookHandler;
  const imageLimit = server.rateLimit({
    max: config.shareOgRateLimitPerMin,
    timeWindow: 60_000,
    errorResponseBuilder: () => rateLimited(),
  }) as onRequestHookHandler;
  const limited = { onRequest: pageLimit };

  // GET /music/:type/:pubkey/:slug — a track, album or playlist.
  server.get<{ Params: { type: string; pubkey: string; slug: string } }>(
    "/music/:type/:pubkey/:slug",
    limited,
    async (request, reply) => {
      const { type, pubkey, slug } = request.params;
      const ok = MUSIC_TYPES.has(type as MusicType) && HEX64.test(pubkey);
      return sendPage(request, reply, ok ? { type: "music", musicType: type as MusicType, pubkey, slug } : null);
    },
  );

  // GET /profile/:pubkey[?section=music]
  server.get<{ Params: { pubkey: string }; Querystring: { section?: string } }>(
    "/profile/:pubkey",
    limited,
    async (request, reply) => {
      const pk = request.params.pubkey.toLowerCase();
      if (HEX64.test(pk)) {
        const section = request.query.section === "music" ? "music" : null;
        return sendPage(request, reply, { type: "profile", pubkey: pk, section });
      }
      const ref = parseShareEntity(request.params.pubkey, "profile");
      return sendPage(
        request,
        reply,
        ref?.type === "profile" ? { type: "profile", pubkey: ref.pubkey, section: null } : null,
      );
    },
  );

  // GET /space/<id>[/channel/<cid>|/feed/<type>/<cid>][?m=<event id>] — a
  // listed space, plus the channel. A chat message is member-only: the page
  // names the space and channel, never the message.
  server.get<{ Params: { "*": string }; Querystring: Record<string, unknown> }>(
    "/space/*",
    limited,
    async (request, reply) =>
      sendPage(
        request,
        reply,
        spaceTarget(request.params["*"].split("/").filter(Boolean), request.query ?? {}, pathOf(request.url)),
      ),
  );

  // GET /invite/<code>[/<spaceId>] — the space an invite opens.
  server.get<{ Params: { "*": string } }>("/invite/*", limited, async (request, reply) => {
    const parts = request.params["*"].split("/").filter(Boolean);
    const target: ShareTarget | null =
      parts.length >= 1 && parts.length <= 2
        ? { type: "invite", code: parts[0], spaceId: parts[1] ?? null, path: pathOf(request.url) }
        : null;
    return sendPage(request, reply, target);
  });

  // GET /note/<id|note1|nevent1|naddr1> and /article/<naddr1|nevent1|id>.
  for (const prefix of ["note", "article"] as const) {
    server.get<{ Params: { "*": string } }>(`/${prefix}/*`, limited, async (request, reply) => {
      const raw = request.params["*"];
      const target = raw.includes("/") ? null : entityTarget(raw, pathOf(request.url));
      return sendPage(request, reply, target);
    });
  }

  // DMs are never public.
  server.get("/dm/*", limited, async (request, reply) => sendPage(request, reply, null));

  // Bare nostr entities at the web root (soot.win/nevent1…). The edge rewrites
  // them to /e/<entity> so the backend needs no root catch-all (Blossom owns
  // /<sha256>); the canonical URL stays the original path.
  server.get<{ Params: { "*": string } }>("/e/*", limited, async (request, reply) => {
    const entity = oneSegment(request.params["*"]);
    if (!entity) return sendPage(request, reply, null);
    return sendPage(request, reply, entityTarget(entity, `/${encodeURIComponent(entity)}`));
  });

  // GET /og/<entity>.png and /og/page.png?path=<share page path> — the
  // preview card (services/share/ogImage.ts), in the design of the host it
  // is asked on: notes and articles by entity;
  // music, profiles and spaces by their page path (the edge only routes
  // `/og/<word>.png`, so the path rides in the query). The gate applies;
  // anything else (denied, missing, no card of its own) gets the same brand
  // card, with the same headers (a different header would be an oracle).
  // Cached for an hour, not for good: a note its author deletes must drop out
  // of caches, and a card served before a note reached this server must not
  // stick.
  server.get<{ Params: { "*": string }; Querystring: { path?: unknown } }>("/og/*", { onRequest: imageLimit }, async (request, reply) => {
    const file = oneSegment(request.params["*"]) ?? "";
    const name = file.endsWith(".png") ? file.slice(0, -4) : "";
    let target: ShareTarget | null = null;
    if (name === "page") {
      const raw = typeof request.query.path === "string" ? request.query.path : "";
      const at = raw.indexOf("?");
      const path = at < 0 ? raw : raw.slice(0, at);
      const query = new URLSearchParams(at < 0 ? "" : raw.slice(at + 1));
      target = path.startsWith("/") && path.length <= 2000 ? targetForPath(path, query) : null;
    } else if (name) {
      target = entityTarget(name, `/${name}`);
    }
    const cacheFor = cacheTime();
    const page = await pageFor(request, target);
    const png = await renderOgImage(page, siteFor(request).brand);
    return reply
      .header("Content-Type", "image/png")
      .header("Cache-Control", cacheControl(cacheFor(OG_MAX_AGE)))
      .header("Content-Security-Policy", "default-src 'none'")
      .send(png);
  });

  // GET /embed/<entity> — the compact card the oEmbed iframe shows. Its own
  // CSP lets any site frame it; still no script.
  server.get<{ Params: { "*": string } }>("/embed/*", limited, async (request, reply) => {
    const site = siteFor(request);
    const raw = oneSegment(request.params["*"]);
    const target = raw ? entityTarget(raw, `/${raw}`) : null;
    const cacheFor = cacheTime();
    const page = await pageFor(request, target);
    reply.removeHeader("X-Frame-Options");
    return reply
      .header("Content-Type", "text/html; charset=utf-8")
      .header("Content-Security-Policy", SHARE_EMBED_CSP)
      .header("Cache-Control", cacheControl(cacheFor(maxAgeOf(page))))
      .send(renderEmbed(page, site));
  });

  // GET /oembed?url=<share page URL>[&maxwidth=…][&format=json] — oEmbed 1.0
  // (rich). Any share URL on soot.win or thewired.app whose page has an
  // entity is embeddable; a denied one embeds the generic card (no oracle).
  server.get<{ Querystring: { url?: string; format?: string; maxwidth?: string } }>(
    "/oembed",
    limited,
    async (request, reply) => {
      if (request.query.format && request.query.format !== "json") {
        return reply.status(501).send({ error: "Only JSON is supported", code: "NOT_IMPLEMENTED" });
      }
      let url: URL;
      try {
        url = new URL(String(request.query.url ?? ""));
      } catch {
        return reply.status(404).send({ error: "Not found", code: "NOT_FOUND" });
      }
      const site = siteForUrl(url);
      const target = site ? targetForPath(url.pathname, url.searchParams) : null;
      if (!site || !target || (target.type !== "entity" && target.type !== "music" && target.type !== "profile")) {
        return reply.status(404).send({ error: "Not found", code: "NOT_FOUND" });
      }
      const cacheFor = cacheTime();
      const page = await pageFor(request, target);
      const maxAge = cacheFor(maxAgeOf(page));
      const entity = page.type === "unavailable" ? embedEntityOf(target) : (page as { entity: string | null }).entity;
      if (!entity) return reply.status(404).send({ error: "Not found", code: "NOT_FOUND" });
      const maxwidth = Number(request.query.maxwidth);
      const width = Number.isFinite(maxwidth) && maxwidth >= 240 ? Math.min(560, Math.floor(maxwidth)) : 560;
      const height = page.type === "music" ? 420 : page.type === "note" && (page.images.length || page.poster) ? 560 : 320;
      const src = `${site.origin}/embed/${encodeURIComponent(entity)}`;
      const title = page.type === "unavailable" ? site.name : ogFor(page, site).title;
      const author =
        page.type === "unavailable" || page.type === "space"
          ? null
          : page.type === "profile"
            ? page.author
            : (page as { author: { name: string; pubkey: string } }).author;
      return reply.header("Cache-Control", cacheControl(maxAge)).send({
        version: "1.0",
        type: "rich",
        provider_name: site.name,
        provider_url: site.origin,
        title,
        ...(author ? { author_name: author.name, author_url: `${site.origin}/profile/${author.pubkey}` } : {}),
        html: `<iframe src="${src}" width="${width}" height="${height}" style="border:0;max-width:100%" loading="lazy" title="${title.replace(/[&<>"']/g, "")}"></iframe>`,
        width,
        height,
        cache_age: maxAge,
      });
    },
  );

  // GET /public/events/:entity (the gateway's /api/public/events/:entity) —
  // the share preview as JSON. Every denial is the same 404.
  server.get<{ Params: { "*": string } }>("/public/events/*", limited, async (request, reply) => {
    const raw = oneSegment(request.params["*"]);
    const target = raw ? entityTarget(raw, `/${raw}`) : null;
    const cacheFor = cacheTime();
    const page = await pageFor(request, target);
    reply.header("Cache-Control", cacheControl(cacheFor(maxAgeOf(page))));
    if (page.type === "unavailable") return reply.status(404).send({ error: "Not found", code: "NOT_FOUND" });
    return reply.send({ data: pageJson(page, sootSite()) });
  });
};

/** The entity an embed of a denied target uses (it renders the generic card),
 *  so a denied URL embeds exactly like a missing one. */
function embedEntityOf(target: ShareTarget): string | null {
  if (target.type === "entity") return target.path.replace(/^\/(?:note\/|article\/)?/, "");
  if (target.type === "music") {
    const kind = { track: 31683, album: 33123, playlist: 30119 }[target.musicType];
    return naddrFor(kind, target.pubkey, target.slug);
  }
  if (target.type === "profile") return npubFor(target.pubkey);
  return null;
}
