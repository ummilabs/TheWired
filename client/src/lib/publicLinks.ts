import { isUnsafeHost } from "./security/ssrfGuard";

/**
 * Links people share outside the app (space invites, music, posts) must open
 * everywhere, so they are built on the public web origin, never on the
 * runtime one: that is `tauri://localhost` in the packaged desktop app and
 * `http://localhost:1420` in dev, which no phone or browser can open.
 *
 * soot builds the same `https://thewired.app/...` links, and the backend
 * serves the universal-link files for them (routes/wellKnown.ts), so a link
 * from either client opens soot on a phone that has it and the web preview
 * page everywhere else.
 */

const DEFAULT_PUBLIC_WEB_ORIGIN = "https://thewired.app";

/**
 * The origin of `raw` when it is an http(s) URL; the default otherwise.
 * Exported for tests.
 */
export function resolvePublicWebOrigin(raw: string | undefined): string {
  if (!raw) return DEFAULT_PUBLIC_WEB_ORIGIN;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return DEFAULT_PUBLIC_WEB_ORIGIN;
    return url.origin;
  } catch {
    return DEFAULT_PUBLIC_WEB_ORIGIN;
  }
}

/** Overridable for a dev stack that serves its own share pages (`VITE_PUBLIC_WEB_URL`). */
export const PUBLIC_WEB_ORIGIN = resolvePublicWebOrigin(import.meta.env.VITE_PUBLIC_WEB_URL);

/** `path` on the public web origin. */
export function publicWebUrl(path: string, origin: string = PUBLIC_WEB_ORIGIN): string {
  return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * The web hosts that serve the platform's share pages. thewired.app is The
 * Wired's own; soot shares on soot.win. Both answer every share path, so a
 * link to either is in-app content (see `lib/content/platformLinks.ts`).
 */
export const PLATFORM_WEB_HOSTS: readonly string[] = ["thewired.app", "soot.win"];

const DEFAULT_PUBLIC_RELAY = "wss://relay.thewired.app";

/**
 * A relay URL in one spelling (lowercase scheme and host, no trailing slash on
 * an empty path), or null when it isn't a URL.
 */
export function normalizeRelayUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    const path = url.pathname === "/" ? "" : url.pathname;
    return `${url.protocol}//${url.host}${path}${url.search}`;
  } catch {
    return null;
  }
}

/**
 * Can anyone who gets a shared link dial this relay? Only `wss://` on a public
 * host: never a `ws://` dev relay, a LAN address or a dotless name.
 */
export function isPublicWssRelay(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "wss:") return false;
  const host = url.hostname.toLowerCase();
  return host.includes(".") && !isUnsafeHost(host);
}

/**
 * `raw` as a relay hint for a link that leaves the app: `wss://host[:port]`
 * when anyone can dial it (see `isPublicWssRelay`), null otherwise. A relay URL
 * with a path, a query or credentials is refused rather than cut down: those
 * parts can carry a token or the user's own key (a personal filter relay),
 * and the bare host may not be the same relay.
 */
export function publicRelayHint(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "wss:" || url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || isUnsafeHost(host)) return null;
  return `wss://${url.host}`;
}

/**
 * The relay hint every shared link carries: `raw` when it is a public wss
 * relay, the platform relay otherwise. Exported for tests.
 */
export function resolvePublicRelayHint(raw: string | undefined): string {
  if (!raw || !isPublicWssRelay(raw)) return DEFAULT_PUBLIC_RELAY;
  return normalizeRelayUrl(raw) ?? DEFAULT_PUBLIC_RELAY;
}

/** Overridable for a stack with its own public relay (`VITE_PUBLIC_RELAY_URL`).
 *  Not `VITE_RELAY_URL`: in development that is a `ws://` host no one else can reach. */
export const PUBLIC_RELAY_HINT = resolvePublicRelayHint(import.meta.env.VITE_PUBLIC_RELAY_URL);
