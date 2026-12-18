/**
 * Which site a share page is served as. soot.win and thewired.app serve the
 * same paths with the same soot design; only the canonical origin and
 * `og:site_name` follow the Host the request came in on.
 */
import type { FastifyRequest } from "fastify";
import { config } from "../../config.js";

export interface ShareSite {
  /** Canonical origin, no trailing slash: `https://soot.win`. */
  origin: string;
  /** `og:site_name` and the "on …" in titles. */
  name: string;
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function sootSite(): ShareSite {
  return { origin: trimSlash(config.sootWebBaseUrl), name: "soot" };
}

export function wiredSite(): ShareSite {
  return { origin: trimSlash(config.webBaseUrl), name: "The Wired" };
}

/** Brand by Host: soot.win (and www.soot.win) is soot; anything else is The Wired. */
export function siteFor(request: Pick<FastifyRequest, "hostname">): ShareSite {
  const host = (request.hostname ?? "").toLowerCase().replace(/:\d+$/, "");
  const soot = hostnameOf(config.sootWebBaseUrl);
  if (host && soot && (host === soot || host === `www.${soot}`)) return sootSite();
  return wiredSite();
}

/** The site a canonical URL belongs to, for oEmbed (null: not ours). */
export function siteForUrl(url: URL): ShareSite | null {
  const host = url.hostname.toLowerCase();
  if (host === hostnameOf(config.sootWebBaseUrl) || host === `www.${hostnameOf(config.sootWebBaseUrl)}`) {
    return sootSite();
  }
  if (host === hostnameOf(config.webBaseUrl)) return wiredSite();
  return null;
}
