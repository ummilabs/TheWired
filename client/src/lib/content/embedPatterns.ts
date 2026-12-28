export type EmbedPlatform = "youtube" | "twitter" | "spotify" | "tiktok" | "instagram" | "tenor";

export interface EmbedMatch {
  platform: EmbedPlatform;
  id: string;
  originalUrl: string;
  embedUrl: string | null; // null = link card only (no iframe)
  /** Subtype for Spotify (track, album, playlist) */
  subtype?: string;
}

interface EmbedPattern {
  platform: EmbedPlatform;
  /**
   * Matched against the URL's host, path and query, from the start of the
   * host. A card carries the platform's name and its "Open" link goes to the
   * URL, so a platform's address further on in some other site's URL must not
   * match.
   */
  pattern: RegExp;
  extract: (match: RegExpMatchArray, url: string) => EmbedMatch | null;
}

const patterns: EmbedPattern[] = [
  // YouTube: watch, shorts, youtu.be
  {
    platform: "youtube",
    pattern: /^(?:[\w-]+\.)*(?:youtube\.com\/(?:watch\?.*v=|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/,
    extract: (match, url) => ({
      platform: "youtube",
      id: match[1],
      originalUrl: url,
      embedUrl: `https://www.youtube-nocookie.com/embed/${match[1]}`,
    }),
  },
  // Twitter / X
  {
    platform: "twitter",
    pattern: /^(?:[\w-]+\.)*(?:twitter\.com|x\.com)\/\w+\/status\/(\d+)/,
    extract: (match, url) => ({
      platform: "twitter",
      id: match[1],
      originalUrl: url,
      embedUrl: `https://platform.twitter.com/embed/Tweet.html?id=${match[1]}&theme=dark`,
    }),
  },
  // Spotify
  {
    platform: "spotify",
    pattern: /^open\.spotify\.com\/(track|album|playlist)\/([a-zA-Z0-9]+)/,
    extract: (match, url) => ({
      platform: "spotify",
      id: match[2],
      subtype: match[1],
      originalUrl: url,
      embedUrl: `https://open.spotify.com/embed/${match[1]}/${match[2]}?theme=0`,
    }),
  },
  // TikTok
  {
    platform: "tiktok",
    pattern: /^(?:[\w-]+\.)*tiktok\.com\/@[^/]+\/video\/(\d+)/,
    extract: (match, url) => ({
      platform: "tiktok",
      id: match[1],
      originalUrl: url,
      embedUrl: `https://www.tiktok.com/embed/v2/${match[1]}`,
    }),
  },
  // Instagram — no iframe (blocked by Instagram), link card only
  {
    platform: "instagram",
    pattern: /^(?:[\w-]+\.)*instagram\.com\/(?:p|reel)\/([a-zA-Z0-9_-]+)/,
    extract: (match, url) => ({
      platform: "instagram",
      id: match[1],
      originalUrl: url,
      embedUrl: null,
    }),
  },
  // Tenor / Klipy GIF share links — link card only (GIF rendered inline)
  {
    platform: "tenor",
    pattern: /^(?:[\w-]+\.)*tenor\.com\/view\/[\w-]+-(\d+)/,
    extract: (match, url) => ({
      platform: "tenor",
      id: match[1],
      originalUrl: url,
      embedUrl: null,
    }),
  },
];

/** Match a URL against known embed platforms. Returns null if no match. */
export function matchEmbed(url: string): EmbedMatch | null {
  let address: string;
  try {
    const { protocol, hostname, pathname, search } = new URL(url);
    if (protocol !== "https:" && protocol !== "http:") return null;
    address = hostname + pathname + search;
  } catch {
    return null;
  }
  for (const { pattern, extract } of patterns) {
    const match = address.match(pattern);
    if (match) {
      return extract(match, url);
    }
  }
  return null;
}

/** The only hosts ever put in a frame. The app's CSP `frame-src` matches. */
const FRAME_HOSTS: readonly string[] = [
  "www.youtube-nocookie.com",
  "platform.twitter.com",
  "open.spotify.com",
  "www.tiktok.com",
];

/** May this URL go into an `<iframe>`? https, on a host from the list. */
export function isFrameUrl(url: string | null): url is string {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && FRAME_HOSTS.includes(u.host) && !u.username && !u.password;
  } catch {
    return false;
  }
}
