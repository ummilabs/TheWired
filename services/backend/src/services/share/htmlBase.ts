/**
 * The pieces both share-page designs use (soot's in html.ts, The Wired's in
 * wiredHtml.ts): escaping, the phone/desktop sniff, and the markup that is the
 * same in both. Everything that comes from an event, a profile or a space is
 * escaped here or by the caller.
 */
import type { ImageView, Seg } from "./content.js";
import type { AuthorView } from "./model.js";

export type SharePlatform = "ios" | "android" | "desktop";

export function platformFromUserAgent(ua: string | undefined): SharePlatform {
  const s = (ua ?? "").toLowerCase();
  if (/iphone|ipad|ipod/.test(s)) return "ios";
  if (/android/.test(s)) return "android";
  return "desktop";
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const e = escapeHtml;

/** The letter circle, with the profile picture over it when there is one. */
export function avatar(a: AuthorView, cls = "av"): string {
  const img = a.picture ? `<img src="${e(a.picture)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : "";
  return `<span class="${cls}" style="background:${a.color}" aria-hidden="true">${e(a.initial)}${img}</span>`;
}

/** Text segments as HTML. `links` false renders mentions and refs as plain
 *  spans (inside a card that is itself a link). */
export function segsHtml(segs: Seg[], links = true): string {
  return segs
    .map((s) => {
      switch (s.t) {
        case "text":
          return e(s.v);
        case "br":
          return "<br>";
        case "tag":
          return `<span class="tag">${e(s.v)}</span>`;
        case "mention":
          return links
            ? `<a class="mention" href="${e(s.href)}">@${e(s.name)}</a>`
            : `<span class="mention">@${e(s.name)}</span>`;
        case "ref":
          return links ? `<a class="ref" href="${e(s.href)}">↗ post</a>` : `<span class="ref">↗ post</span>`;
        case "link":
          return links
            ? `<a class="link" href="${e(s.href)}" rel="nofollow ugc noopener">${e(s.label)}</a>`
            : `<span class="link">${e(s.label)}</span>`;
      }
    })
    .join("");
}

export function image(img: ImageView, cls = "media", extra = ""): string {
  const dims = img.width && img.height ? ` width="${img.width}" height="${img.height}"` : "";
  return `<div class="${cls}"><img src="${e(img.url)}" alt="${e(img.alt ?? "")}"${dims} loading="lazy" referrerpolicy="no-referrer">${extra}</div>`;
}

export function durationLabel(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** The app link for a share path: `soot://note/…`. */
export function deepLink(path: string): string {
  return `soot://${path.replace(/^\/+/, "")}`;
}

/** The two `theme-color` values a design declares (browser chrome). */
/** Every link in `html` opens in a new tab without handing the page that
 *  opened it over (embeds live in someone else's page). A link that already
 *  has a `rel` (outside links: "nofollow ugc noopener") keeps it: a second
 *  `rel` attribute would be ignored. */
export function newTab(html: string): string {
  return html.replace(/<a ([^>]*)>/g, (_, attrs: string) =>
    /(?:^|\s)rel="/.test(attrs) ? `<a target="_blank" ${attrs}>` : `<a target="_blank" rel="noopener" ${attrs}>`,
  );
}

/** What a page's head says about its host: the browser bar colours (dark and
 *  light) and the site icons link unfurls show. Constant per host, so each
 *  host's denial page stays one fixed page. */
export interface DocumentTheme {
  dark: string;
  light: string;
  /** 64 px PNG, `rel="icon"`. */
  icon: string;
  /** 180 px PNG, `rel="apple-touch-icon"`. */
  touchIcon: string;
}

export function documentHtml(head: string, body: string, css: string, theme: DocumentTheme): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="${theme.dark}" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="${theme.light}" media="(prefers-color-scheme: light)">
<meta name="referrer" content="strict-origin-when-cross-origin">
<link rel="icon" type="image/png" sizes="64x64" href="${theme.icon}">
<link rel="apple-touch-icon" href="${theme.touchIcon}">
${head}
<style>
${css}
</style>
</head>
<body>
${body}
</body>
</html>
`;
}
