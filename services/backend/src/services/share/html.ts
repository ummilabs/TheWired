/**
 * The share pages' HTML: one template for soot.win and thewired.app, in the
 * soot design (tokens from the soot.win landing). Dark (soot) or light (bone)
 * follows `prefers-color-scheme`; there is no script at all. Every value that
 * comes from an event, a profile or a space is escaped here, and URLs are
 * https (images) or our own paths by the time they arrive.
 */
import { config } from "../../config.js";
import { SHARE_ASSET_PREFIX, fontsCover } from "./assets.js";
import type { Seg, ImageView } from "./content.js";
import type { ShareSite } from "./site.js";
import {
  describe,
  type ArticlePage,
  type AuthorView,
  type Card,
  type MusicPage,
  type NotePage,
  type Page,
  type ProfilePage,
  type SensitivePage,
  type SpacePage,
} from "./model.js";
import { shortEntity } from "./entity.js";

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

/** The CSP for every share page. No scripts, no framing, no forms; images
 *  from anywhere over http(s) (covers, avatars), fonts and grain same-origin. */
export const SHARE_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src https: http: 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** The embed card's CSP: the same, except anyone may frame it. */
export const SHARE_EMBED_CSP = SHARE_PAGE_CSP.replace("frame-ancestors 'none'", "frame-ancestors *");

// ── Styles ──────────────────────────────────────────────────────────────────

const A = SHARE_ASSET_PREFIX;

const CSS = `@font-face{font-family:"Nunito";src:url("${A}/fonts/nunito-800.woff2") format("woff2");font-weight:800;font-display:swap}
@font-face{font-family:"Nunito Sans";src:url("${A}/fonts/nunito-sans-400.woff2") format("woff2");font-weight:400;font-display:swap}
@font-face{font-family:"Nunito Sans";src:url("${A}/fonts/nunito-sans-700.woff2") format("woff2");font-weight:700;font-display:swap}
@font-face{font-family:"JetBrains Mono";src:url("${A}/fonts/jetbrains-mono.woff2") format("woff2");font-weight:400;font-display:swap}
:root{color-scheme:dark;--bg:#0f0e0d;--fg:#f4f1ea;--muted:#8a8680;--panel:#181716;--line:rgba(244,241,234,.12);--inv-bg:#f4f1ea;--inv-fg:#0f0e0d;--grain:.05}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f4f1ea;--fg:#0f0e0d;--muted:#6b6862;--panel:#ebe7df;--line:rgba(15,14,13,.12);--inv-bg:#0f0e0d;--inv-fg:#f4f1ea;--grain:.035}}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--fg);font-family:"Nunito Sans",system-ui,sans-serif;font-size:17px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}
body::after{content:"";position:fixed;inset:0;background:url("${A}/img/grain.png") repeat;background-size:128px 128px;opacity:var(--grain);pointer-events:none}
a{color:inherit}
.wrap{max-width:560px;min-height:100vh;margin:0 auto;padding:0 20px;display:flex;flex-direction:column}
.top{display:flex;align-items:center;justify-content:space-between;padding:22px 0 18px}
.wordmark{font-family:"Nunito",system-ui,sans-serif;font-weight:800;font-size:28px;letter-spacing:-.02em;line-height:1;text-decoration:none}
.eye{fill:var(--fg)}.pupil{fill:var(--bg)}
main{flex:1 0 auto;display:flex;flex-direction:column}
.mono,.ctx,.sub,.time,.foot,.meta,.other-label{font-family:"JetBrains Mono",ui-monospace,monospace}
.card{background:var(--panel);border:1px solid var(--line);border-radius:20px;padding:18px;display:flex;flex-direction:column;gap:14px}
.ctx{margin:0;font-size:12px;color:var(--muted)}
.ctx b{color:var(--fg);font-weight:400}
.who{display:flex;align-items:center;gap:12px;min-width:0}
.av{position:relative;width:44px;height:44px;border-radius:50%;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;color:#f4f1ea;font-family:"Nunito",system-ui,sans-serif;font-weight:800;font-size:19px;line-height:1;overflow:hidden}
.av img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.names{display:flex;flex-direction:column;min-width:0;flex:1}
.name{font-weight:700;font-size:16px;line-height:1.3;overflow-wrap:anywhere}
.sub{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
.time{font-size:12px;color:var(--muted);align-self:flex-start;padding-top:2px;white-space:nowrap}
.title{margin:0;font-weight:700;font-size:18px;line-height:1.35;overflow-wrap:anywhere}
.text{margin:0;font-size:17px;line-height:1.5;overflow-wrap:anywhere}
.mention{font-weight:700;text-decoration:none}
.tag{color:var(--muted)}
.link{text-decoration:underline;text-decoration-color:var(--line);text-underline-offset:3px}
.ref{text-decoration:none;color:var(--muted)}
.media{position:relative;border-radius:14px;overflow:hidden;line-height:0;background:var(--line)}
.media img{display:block;width:100%;height:auto;max-height:560px;object-fit:cover}
.play{position:absolute;left:50%;top:50%;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;background:rgba(15,14,13,.72)}
.play::after{content:"";position:absolute;left:22px;top:17px;border-style:solid;border-width:11px 0 11px 17px;border-color:transparent transparent transparent #f4f1ea}
.len{position:absolute;right:10px;bottom:10px;padding:3px 7px;border-radius:6px;background:rgba(15,14,13,.72);color:#f4f1ea;font-family:"JetBrains Mono",ui-monospace,monospace;font-size:11px;line-height:1.4}
.quote{border:1px solid var(--line);border-radius:14px;padding:12px 14px;display:flex;flex-direction:column;gap:6px;text-decoration:none}
.quote .who{gap:8px}
.quote .av{width:22px;height:22px;font-size:11px}
.quote .name{font-size:14px}
.quote .sub{font-size:11px}
.quote .text{font-size:15px;line-height:1.45}
.quote .media img{max-height:220px}
.quote.gone{flex-direction:row;align-items:center;gap:12px}
.quote.gone p{margin:0;font-size:14px;color:var(--muted)}
.stub{padding:18px;border:1px dashed var(--line);border-radius:16px;display:flex;align-items:center;gap:14px}
.stub p{margin:0;font-size:15px;line-height:1.45}
.foot{display:flex;justify-content:space-between;gap:12px;font-size:11px;color:var(--muted)}
.cover{border-radius:16px;overflow:hidden;line-height:0;background:var(--line)}
.cover img{display:block;width:100%;height:auto;max-height:420px;object-fit:cover}
.cover.square{border:1px solid var(--line);aspect-ratio:1/1}
.cover.square img{height:100%;max-height:none}
.head{display:flex;flex-direction:column;gap:10px;padding:22px 0 18px}
.meta{font-size:12px;color:var(--muted)}
h1{margin:0;font-family:"Nunito",system-ui,sans-serif;font-weight:800;font-size:30px;line-height:1.12;letter-spacing:-.015em;overflow-wrap:anywhere}
.lede{margin:0;font-size:17px;line-height:1.5;color:var(--muted)}
.byline{display:flex;align-items:center;gap:12px;padding:14px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.byline .av{width:40px;height:40px;font-size:17px}
.body{display:flex;flex-direction:column;gap:16px;padding-top:22px;font-size:17px;line-height:1.6}
.body p{margin:0;overflow-wrap:anywhere}
.more{margin-top:22px;padding-top:18px;border-top:1px dashed var(--line);display:flex;flex-direction:column;gap:12px}
.more .meta{text-align:center}
.artist{display:flex;align-items:center;gap:10px;padding-top:4px}
.artist .av{width:28px;height:28px;font-size:13px}
.tracks{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
.tracks li{display:flex;align-items:center;gap:14px;min-height:48px;border-bottom:1px solid var(--line)}
.tracks .n{width:20px;font-family:"JetBrains Mono",ui-monospace,monospace;font-size:12px;color:var(--muted);text-align:right}
.tracks .t{flex:1;font-size:16px;min-width:0;overflow-wrap:anywhere;text-decoration:none}
.tracks .d{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:12px;color:var(--muted)}
.space{background:var(--panel);border:1px solid var(--line);border-radius:20px;overflow:hidden}
.space .banner{height:72px;background:var(--line)}
.space .inner{padding:0 18px 18px;display:flex;flex-direction:column;gap:6px}
.icon{position:relative;width:56px;height:56px;margin-top:-30px;border-radius:16px;border:3px solid var(--panel);background:#0f0e0d;color:#f4f1ea;display:flex;align-items:center;justify-content:center;font-family:"Nunito",system-ui,sans-serif;font-weight:800;font-size:22px;overflow:hidden}
.icon img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.space h1{margin-top:6px;font-size:24px;line-height:1.15;letter-spacing:-.01em}
.space .about{margin:6px 0 0;font-size:15px;line-height:1.45;overflow-wrap:anywhere}
.chan{margin-top:10px;display:flex;align-items:center;gap:8px;padding:10px 12px;border:1px solid var(--line);border-radius:12px}
.chan .hash{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:14px;color:var(--muted)}
.chan .label{font-weight:700;font-size:15px;flex:1;overflow-wrap:anywhere}
.chan .kind{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:11px;color:var(--muted)}
.profile .banner{height:120px;margin:-18px -18px 0;background:var(--line);overflow:hidden}
.profile .banner img{display:block;width:100%;height:100%;object-fit:cover}
.profile .av.big{width:72px;height:72px;font-size:30px;border:3px solid var(--panel)}
.profile .banner+.who .av.big{margin-top:-36px}
.catalog{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
.catalog a{display:flex;gap:12px;align-items:baseline;padding:12px 0;border-bottom:1px solid var(--line);text-decoration:none}
.catalog .k{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:11px;color:var(--muted);min-width:44px}
.ctas{display:flex;flex-direction:column;gap:12px;margin-top:24px}
.cta{display:flex;align-items:center;justify-content:center;min-height:48px;padding:0 20px;border-radius:999px;border:1px solid var(--line);font-weight:700;font-size:15px;text-align:center;text-decoration:none}
.cta.primary{min-height:52px;background:var(--inv-bg);color:var(--inv-fg);border-color:transparent;font-size:16px}
.cta:focus-visible{outline:2px solid currentColor;outline-offset:3px}
.hint{margin:4px 0 0;text-align:center;font-size:14px;color:var(--muted)}
.other{margin-top:28px;display:flex;flex-direction:column;gap:8px}
.other-label{font-size:11px;color:var(--muted)}
.other code{display:block;padding:12px 14px;border:1px dashed var(--line);border-radius:12px;font-family:"JetBrains Mono",ui-monospace,monospace;font-size:12px;overflow-wrap:anywhere;line-height:1.5;-webkit-user-select:all;user-select:all}
.gone-main{flex:1 0 auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;text-align:center;padding:24px 0}
.gone-main h1{margin-top:8px}
.gone-main p{margin:0;max-width:300px;font-size:16px;line-height:1.5;color:var(--muted)}
.bottom{margin-top:32px;padding:20px 0 32px;border-top:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:12px;font-family:"JetBrains Mono",ui-monospace,monospace;font-size:12px;color:var(--muted)}
.bottom nav{display:flex;gap:16px}
.bottom a{text-decoration:none}
.spark{display:inline-block;width:7px;height:7px;border-radius:50%;background:#ff4d00;margin-right:9px;vertical-align:1px}`;

const EMBED_CSS = `${CSS}
body{font-size:16px}
body::after{position:absolute}
.embed{position:relative;padding:12px}
.embed .card{gap:12px}
.embed .brand{display:flex;justify-content:space-between;align-items:center;font-family:"JetBrains Mono",ui-monospace,monospace;font-size:11px;color:var(--muted)}
.embed .brand a{text-decoration:none}
.embed .wm{font-family:"Nunito",system-ui,sans-serif;font-weight:800;font-size:18px;letter-spacing:-.02em;color:var(--fg)}
.embed .media img{max-height:320px}`;

// ── Small pieces ────────────────────────────────────────────────────────────

type Look = "rd" | "r" | "ld" | "ru" | "lu";
const PUPILS: Record<Look, [number, number, number, number]> = {
  rd: [13, 12.5, 37, 12.5],
  r: [12.5, 13, 36.5, 13],
  ld: [7, 12.5, 31, 12.5],
  ru: [13, 7.5, 37, 7.5],
  lu: [6.5, 7, 30.5, 7],
};

/** The lurker: two eyes, pupils looking the same way. */
function lurker(look: Look, width = 44, height = 20): string {
  const [x1, y1, x2, y2] = PUPILS[look];
  return `<svg width="${width}" height="${height}" viewBox="0 0 44 20" aria-hidden="true"><circle class="eye" cx="10" cy="10" r="9"/><circle class="pupil" cx="${x1}" cy="${y1}" r="3.6"/><circle class="eye" cx="34" cy="10" r="9"/><circle class="pupil" cx="${x2}" cy="${y2}" r="3.6"/></svg>`;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function dayOf(sec: number): string {
  const d = new Date(sec * 1000);
  const year = d.getUTCFullYear() === new Date().getUTCFullYear() ? "" : ` ${d.getUTCFullYear()}`;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${year}`;
}

function timeOf(sec: number): string {
  const d = new Date(sec * 1000);
  return `<time datetime="${d.toISOString()}">${dayOf(sec)} · ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} utc</time>`;
}

function avatar(a: AuthorView, cls = "av"): string {
  const img = a.picture ? `<img src="${e(a.picture)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : "";
  return `<span class="${cls}" style="background:${a.color}" aria-hidden="true">${e(a.initial)}${img}</span>`;
}

/** Text segments as HTML. `links` false renders mentions and refs as plain
 *  spans (inside a card that is itself a link). */
function segsHtml(segs: Seg[], links = true): string {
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

function image(img: ImageView, cls = "media", extra = ""): string {
  const dims = img.width && img.height ? ` width="${img.width}" height="${img.height}"` : "";
  return `<div class="${cls}"><img src="${e(img.url)}" alt="${e(img.alt ?? "")}"${dims} loading="lazy" referrerpolicy="no-referrer">${extra}</div>`;
}

const GONE_CARD = `<div class="quote gone">${lurker("lu", 30, 14)}<p>this post is unavailable</p></div>`;

function cardHtml(card: Card): string {
  if (card.type === "unavailable") return GONE_CARD;
  if (card.type === "profile") {
    return `<a class="quote" href="${e(card.href)}"><span class="who">${avatar(card.author)}<span class="name">${e(card.author.name)}</span>${card.author.nip05Domain ? `<span class="sub">${e(card.author.nip05Domain)}</span>` : ""}</span></a>`;
  }
  if (card.type === "article") {
    return `<a class="quote" href="${e(card.href)}"><span class="sub">article · ${e(card.author.name)}</span><span class="name">${e(card.title)}</span>${card.summary ? `<p class="text">${e(card.summary)}</p>` : ""}</a>`;
  }
  if (card.type === "music") {
    return `<a class="quote" href="${e(card.href)}"><span class="sub">${card.musicType}</span><span class="name">${e(card.title)}</span>${card.artist ? `<span class="sub">${e(card.artist)}</span>` : ""}</a>`;
  }
  const body = card.sensitive
    ? `<p class="text"><span class="tag">sensitive post</span></p>`
    : `${card.segs.length ? `<p class="text">${segsHtml(card.segs, false)}</p>` : ""}${card.image ? image(card.image) : ""}`;
  return `<a class="quote" href="${e(card.href)}"><span class="who">${avatar(card.author)}<span class="name">${e(card.author.name)}</span><span class="sub">· ${dayOf(card.createdAt)}</span></span>${body}</a>`;
}

function whoRow(a: AuthorView, createdAt: number | null): string {
  return `<div class="who">${avatar(a)}<div class="names"><span class="name">${e(a.name)}</span>${a.nip05Domain ? `<span class="sub">${e(a.nip05Domain)}</span>` : ""}</div>${createdAt ? `<span class="time">${timeOf(createdAt)}</span>` : ""}</div>`;
}

function deepLink(path: string): string {
  return `soot://${path.replace(/^\/+/, "")}`;
}

interface CtaLabels {
  /** Shown first on a phone: "get" (store) or "open" (the app). */
  lead: "get" | "open";
  get?: string;
  open?: string;
  hint?: string;
}

function ctas(platform: SharePlatform, path: string | null, labels: CtaLabels): string {
  if (platform === "desktop") {
    const desktop = config.desktopAppUrl || `${config.webBaseUrl.replace(/\/+$/, "")}/#download`;
    return `<div class="ctas"><a class="cta primary" href="${e(config.sootWebBaseUrl)}">get soot</a><a class="cta" href="${e(desktop)}">get the wired for desktop</a><p class="hint">Open this link on your phone to view it in soot.</p></div>`;
  }
  const store = (platform === "ios" ? config.iosAppUrl : config.androidAppUrl) || config.sootWebBaseUrl;
  const phone = platform === "ios" ? "iphone" : "android";
  const getLabel = labels.get ?? `get soot for ${phone}`;
  const openLabel = labels.open ?? "already have it? open in soot";
  const get = (primary: boolean) => `<a class="cta${primary ? " primary" : ""}" href="${e(store)}">${e(getLabel)}</a>`;
  const open = (primary: boolean) =>
    `<a class="cta${primary ? " primary" : ""}" href="${e(path ? deepLink(path) : "soot://")}">${e(openLabel)}</a>`;
  const pair = labels.lead === "open" ? open(true) + get(false) : get(true) + open(false);
  return `<div class="ctas">${pair}${labels.hint ? `<p class="hint">${e(labels.hint)}</p>` : ""}</div>`;
}

function otherClient(nostrId: string | null): string {
  if (!nostrId) return "";
  return `<div class="other"><span class="other-label">on another nostr client?</span><code>nostr:${e(nostrId)}</code></div>`;
}

const FOOTER = `<footer class="bottom"><span><span class="spark"></span>soot.win</span><nav><a href="${e(`${config.sootWebBaseUrl.replace(/\/+$/, "")}/privacy`)}">privacy</a><a href="${e(`${config.sootWebBaseUrl.replace(/\/+$/, "")}/terms`)}">terms</a></nav></footer>`;

function header(look: Look | null): string {
  return `<header class="top"><a class="wordmark" href="${e(config.sootWebBaseUrl)}">soot</a>${look ? lurker(look) : ""}</header>`;
}

// ── OpenGraph ───────────────────────────────────────────────────────────────

interface OgImage {
  url: string;
  width: number | null;
  height: number | null;
  alt: string | null;
  large: boolean;
}

interface Og {
  title: string;
  description: string;
  type: string;
  image: OgImage | null;
  extra: Array<[string, string]>;
}

function absolute(site: ShareSite, path: string): string {
  return `${site.origin}${path.startsWith("/") ? path : `/${path}`}`;
}

/** The generated preview image for a page, or null. */
export function ogImagePath(page: Page): string | null {
  if (page.type === "note" && page.ogText && page.entity) return `/og/${page.entity}.png`;
  if (page.type === "article" && !page.image && page.entity && fontsCover(page.title) && fontsCover(page.author.name)) {
    return `/og/${page.entity}.png`;
  }
  return null;
}

function fromView(img: ImageView | null, large = true): OgImage | null {
  return img ? { url: img.url, width: img.width, height: img.height, alt: img.alt, large } : null;
}

function avatarImage(a: AuthorView): OgImage | null {
  return a.picture ? { url: a.picture, width: null, height: null, alt: null, large: false } : null;
}

export function ogFor(page: Exclude<Page, { type: "unavailable" }>, site: ShareSite): Og {
  const generated = ogImagePath(page);
  const card = generated
    ? { url: absolute(site, generated), width: 1200, height: 630, alt: null, large: true }
    : null;
  const description = describe(page);
  switch (page.type) {
    case "note":
      return {
        title: `${page.author.name} on ${site.name}`,
        description,
        type: page.variant === "video" ? "video.other" : "article",
        image: fromView(page.images[0] ?? page.poster) ?? card ?? avatarImage(page.author),
        extra: [["article:published_time", new Date(page.createdAt * 1000).toISOString()]],
      };
    case "sensitive":
      return { title: `${page.author.name} on ${site.name}`, description, type: "article", image: null, extra: [] };
    case "article":
      return {
        title: page.title,
        description,
        type: "article",
        image: fromView(page.image) ?? card ?? avatarImage(page.author),
        extra: [["article:published_time", new Date(page.publishedAt * 1000).toISOString()]],
      };
    case "music":
      return {
        title: page.artist ? `${page.title} — ${page.artist}` : page.title,
        description: `Listen on ${site.name} · ${page.meta}`,
        type: { track: "music.song", album: "music.album", playlist: "music.playlist" }[page.musicType],
        image: page.image ? { url: page.image, width: null, height: null, alt: null, large: true } : null,
        extra: [],
      };
    case "profile": {
      let desc = description === page.author.name ? `${page.author.name} on ${site.name}` : description;
      if (page.catalog) {
        const tracks = page.catalog.filter((c) => c.type === "track").length;
        const albums = page.catalog.length - tracks;
        const counts = [
          tracks > 0 ? `${tracks} ${tracks === 1 ? "track" : "tracks"}` : null,
          albums > 0 ? `${albums} ${albums === 1 ? "album" : "albums"}` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        desc = `Music by ${page.author.name} on ${site.name}${counts ? ` · ${counts}` : ""}`;
      }
      return { title: page.author.name, description: desc, type: "profile", image: avatarImage(page.author), extra: [] };
    }
    case "space": {
      const title =
        page.mode === "invite"
          ? `join ${page.name} on ${site.name}`
          : page.channel
            ? `#${page.channel} · ${page.name}`
            : page.name;
      return {
        title,
        description,
        type: "website",
        image: page.picture ? { url: page.picture, width: null, height: null, alt: null, large: false } : null,
        extra: [],
      };
    }
  }
}

function metaTags(og: Og, site: ShareSite, canonicalUrl: string, withOembed: boolean): string {
  const lines = [
    `<title>${e(og.title)}</title>`,
    `<meta name="description" content="${e(og.description)}">`,
    `<link rel="canonical" href="${e(canonicalUrl)}">`,
    withOembed
      ? `<link rel="alternate" type="application/json+oembed" href="${e(`${site.origin}/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`)}" title="${e(og.title)}">`
      : "",
    `<meta property="og:site_name" content="${e(site.name)}">`,
    `<meta property="og:type" content="${e(og.type)}">`,
    `<meta property="og:title" content="${e(og.title)}">`,
    `<meta property="og:description" content="${e(og.description)}">`,
    `<meta property="og:url" content="${e(canonicalUrl)}">`,
  ];
  if (og.image) {
    lines.push(`<meta property="og:image" content="${e(og.image.url)}">`);
    if (og.image.width && og.image.height) {
      lines.push(`<meta property="og:image:width" content="${og.image.width}">`);
      lines.push(`<meta property="og:image:height" content="${og.image.height}">`);
    }
    if (og.image.alt) lines.push(`<meta property="og:image:alt" content="${e(og.image.alt)}">`);
  }
  for (const [prop, content] of og.extra) lines.push(`<meta property="${e(prop)}" content="${e(content)}">`);
  lines.push(`<meta name="twitter:card" content="${og.image?.large ? "summary_large_image" : "summary"}">`);
  lines.push(`<meta name="twitter:title" content="${e(og.title)}">`);
  lines.push(`<meta name="twitter:description" content="${e(og.description)}">`);
  if (og.image) lines.push(`<meta name="twitter:image" content="${e(og.image.url)}">`);
  if (config.iosAppId) {
    lines.push(`<meta name="apple-itunes-app" content="${e(`app-id=${config.iosAppId}, app-argument=${canonicalUrl}`)}">`);
  }
  return lines.filter(Boolean).join("\n");
}

function documentHtml(head: string, body: string, css = CSS): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="#0f0e0d" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#f4f1ea" media="(prefers-color-scheme: light)">
<meta name="referrer" content="strict-origin-when-cross-origin">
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

// ── Bodies per page type ────────────────────────────────────────────────────

function noteBody(page: NotePage, platform: SharePlatform): string {
  const ctx: string[] = [];
  if (page.repostedBy) ctx.push(`<p class="ctx">reposted by <b>${e(page.repostedBy.name)}</b></p>`);
  if (page.replyTo) {
    ctx.push(
      page.replyTo.type === "author"
        ? `<p class="ctx">replying to <b>${e(page.replyTo.author.name)}</b></p>`
        : `<p class="ctx">replying to a post that's unavailable</p>`,
    );
  }
  const media =
    page.variant === "video"
      ? page.poster
        ? image(page.poster, "media", `<span class="play" aria-hidden="true"></span>${page.duration ? `<span class="len">${durationLabel(page.duration)}</span>` : ""}`)
        : ""
      : page.images.map((img) => image(img)).join("");
  const label = page.variant === "note" ? (page.replyTo ? "reply" : "note") : page.variant;
  const replies = page.replyCount > 0 ? ` · ${page.replyCount > 999 ? "999+" : page.replyCount} ${page.replyCount === 1 ? "reply" : "replies"}` : "";
  const article = `<article class="card">
${ctx.join("\n")}
${whoRow(page.author, page.createdAt)}
${page.title ? `<p class="title">${e(page.title)}</p>` : ""}
${page.segs.length ? `<p class="text">${segsHtml(page.segs)}</p>` : ""}
${media}
${page.quote ? cardHtml(page.quote) : ""}
<div class="foot"><span>${label}${replies}</span><span>${e(shortEntity(page.nostrId ?? ""))}</span></div>
</article>`;
  return `${header("rd")}
<main>
${article}
${ctas(platform, page.canonicalPath, { lead: "get", hint: "The rest of the thread lives in the app." })}
${otherClient(page.nostrId)}
</main>`;
}

function durationLabel(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function sensitiveBody(page: SensitivePage, platform: SharePlatform): string {
  return `${header("rd")}
<main>
<article class="card">
${page.repostedBy ? `<p class="ctx">reposted by <b>${e(page.repostedBy.name)}</b></p>` : ""}
${whoRow(page.author, page.createdAt)}
<div class="stub">${lurker("lu", 36, 16)}<p>sensitive post</p></div>
</article>
${ctas(platform, page.canonicalPath, { lead: "get" })}
${otherClient(page.nostrId)}
</main>`;
}

function articleBody(page: ArticlePage, platform: SharePlatform): string {
  const more =
    page.moreWords > 0
      ? `<span class="meta">${page.moreWords.toLocaleString("en-US")} more ${page.moreWords === 1 ? "word" : "words"} in the app</span>`
      : "";
  const buttons =
    platform === "desktop"
      ? ctas(platform, page.canonicalPath, { lead: "get" })
      : ctas(platform, page.canonicalPath, { lead: "open", open: "keep reading in soot" });
  return `${header("r")}
<main>
${page.image ? image(page.image, "cover") : ""}
<div class="head">
<span class="meta">${page.repostedBy ? `reposted by ${e(page.repostedBy.name)} · ` : ""}article · ${page.readMinutes} min read</span>
<h1>${e(page.title)}</h1>
${page.summary ? `<p class="lede">${e(page.summary)}</p>` : ""}
</div>
<div class="byline">${avatar(page.author)}<div class="names"><span class="name">${e(page.author.name)}</span><span class="sub">${page.author.nip05Domain ? `${e(page.author.nip05Domain)} · ` : ""}${dayOf(page.publishedAt)}</span></div></div>
<div class="body">
${page.paragraphs.map((p) => `<p>${segsHtml(p)}</p>`).join("\n")}
</div>
<div class="more">
${more}
${buttons.replace('<div class="ctas">', '<div class="ctas" style="margin-top:0">')}
</div>
${otherClient(page.nostrId)}
</main>`;
}

function musicBody(page: MusicPage, platform: SharePlatform): string {
  const tracks = page.tracks.length
    ? `<ol class="tracks">
${page.tracks.map((t) => `<li><span class="n">${t.n}</span><a class="t" href="${e(t.href)}">${e(t.title)}</a>${t.duration ? `<span class="d">${t.duration}</span>` : ""}</li>`).join("\n")}
</ol>`
    : "";
  return `${header("ld")}
<main>
${page.image ? `<div class="cover square"><img src="${e(page.image)}" alt="" referrerpolicy="no-referrer"></div>` : ""}
<div class="head">
<span class="meta">${page.repostedBy ? `reposted by ${e(page.repostedBy.name)} · ` : ""}${e(page.meta)}</span>
<h1>${e(page.title)}</h1>
<div class="artist">${avatar(page.author)}<span class="name">${e(page.artist ?? page.author.name)}</span>${page.author.nip05Domain ? `<span class="sub">${e(page.author.nip05Domain)}</span>` : ""}</div>
</div>
${tracks}
${ctas(platform, page.canonicalPath, { lead: "get", get: platform === "desktop" ? undefined : "get soot to listen" })}
${otherClient(page.nostrId)}
</main>`;
}

function profileBody(page: ProfilePage, platform: SharePlatform): string {
  const catalog = page.catalog
    ? page.catalog.length
      ? `<ul class="catalog">
${page.catalog.map((c) => `<li><a href="${e(c.path)}"><span class="k">${c.type}</span><span>${e(c.title)}</span></a></li>`).join("\n")}
</ul>`
      : `<p class="hint">Nothing public here yet.</p>`
    : "";
  return `${header("rd")}
<main>
<section class="card profile">
${page.banner ? `<div class="banner"><img src="${e(page.banner)}" alt="" referrerpolicy="no-referrer"></div>` : ""}
<div class="who">${avatar(page.author, "av big")}<div class="names"><span class="name">${e(page.author.name)}</span>${page.author.nip05Domain ? `<span class="sub">${e(page.author.nip05Domain)}</span>` : ""}</div></div>
${page.about.length ? `<p class="text">${segsHtml(page.about)}</p>` : ""}
</section>
${catalog ? `<div style="margin-top:20px">${catalog}</div>` : ""}
${ctas(platform, page.canonicalPath, { lead: "get" })}
${otherClient(page.nostrId)}
</main>`;
}

function spaceBody(page: SpacePage, platform: SharePlatform): string {
  const icon = `<div class="icon" aria-hidden="true">${e([...page.name][0]?.toLowerCase() ?? "s")}${page.picture ? `<img src="${e(page.picture)}" alt="" referrerpolicy="no-referrer">` : ""}</div>`;
  const metaBits = [
    page.mode === "invite" ? "invite" : "space",
    `${page.memberCount} ${page.memberCount === 1 ? "member" : "members"}`,
    page.channelCount > 0 ? `${page.channelCount} ${page.channelCount === 1 ? "channel" : "channels"}` : null,
  ].filter(Boolean);
  const chan = page.channel
    ? `<div class="chan"><span class="hash">#</span><span class="label">${e(page.channel)}</span><span class="kind">channel</span></div>`
    : "";
  const stub =
    page.mode === "message"
      ? `<div class="stub" style="margin-top:16px">${lurker("ru", 36, 16)}<p>This message is for members. Join the space to read it.</p></div>`
      : "";
  const buttons =
    page.mode === "invite"
      ? ctas(platform, page.canonicalPath, { lead: "get", open: "already have it? join in soot" })
      : ctas(platform, page.canonicalPath, { lead: "open", open: "open the space in soot" });
  return `${header("ru")}
<main>
<section class="space">
<div class="banner"></div>
<div class="inner">
${icon}
<h1>${e(page.name)}</h1>
<span class="meta">${metaBits.join(" · ")}</span>
${page.about ? `<p class="about">${e(page.about)}</p>` : ""}
${chan}
</div>
</section>
${stub}
${buttons}
</main>`;
}

// ── Public renderers ────────────────────────────────────────────────────────

/** A share page. `page` must not be `unavailable` (see renderUnavailable). */
export function renderPage(page: Exclude<Page, { type: "unavailable" }>, site: ShareSite, platform: SharePlatform): string {
  const canonicalUrl = absolute(site, page.canonicalPath);
  const og = ogFor(page, site);
  const head = metaTags(og, site, canonicalUrl, page.entity !== null);
  let body: string;
  switch (page.type) {
    case "note":
      body = noteBody(page, platform);
      break;
    case "sensitive":
      body = sensitiveBody(page, platform);
      break;
    case "article":
      body = articleBody(page, platform);
      break;
    case "music":
      body = musicBody(page, platform);
      break;
    case "profile":
      body = profileBody(page, platform);
      break;
    case "space":
      body = spaceBody(page, platform);
      break;
  }
  return documentHtml(head, `<div class="wrap">\n${body}\n${FOOTER}\n</div>`);
}

const unavailableCache = new Map<string, string>();

/**
 * The one page for every denial: private, encrypted, deleted, expired,
 * suspended and missing all look exactly like this, byte for byte (per host
 * and per phone/desktop). Nothing from the request is in it.
 */
export function renderUnavailable(site: ShareSite, platform: SharePlatform): string {
  const key = `${site.origin}|${site.name}|${platform}`;
  const cached = unavailableCache.get(key);
  if (cached) return cached;
  const og: Og = {
    title: site.name,
    description: "This one is private, encrypted, deleted or never existed.",
    type: "website",
    image: null,
    extra: [],
  };
  const head = [
    `<title>nothing to see here.</title>`,
    `<meta name="robots" content="noindex">`,
    `<meta name="description" content="${e(og.description)}">`,
    `<meta property="og:site_name" content="${e(site.name)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${e(og.title)}">`,
    `<meta property="og:description" content="${e(og.description)}">`,
    `<meta property="og:url" content="${e(`${site.origin}/`)}">`,
    `<meta name="twitter:card" content="summary">`,
    `<meta name="twitter:title" content="${e(og.title)}">`,
    `<meta name="twitter:description" content="${e(og.description)}">`,
    config.iosAppId ? `<meta name="apple-itunes-app" content="${e(`app-id=${config.iosAppId}`)}">` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const body = `<div class="wrap">
${header(null)}
<main class="gone-main">
${lurker("lu", 132, 60)}
<h1>nothing to see here.</h1>
<p>This one is private, encrypted, deleted or never existed. We don't want to say which.</p>
</main>
${ctas(platform, null, { lead: "get", open: "have access? open in soot" })}
${FOOTER}
</div>`;
  const html = documentHtml(head, body);
  unavailableCache.set(key, html);
  return html;
}

// ── Embed card ──────────────────────────────────────────────────────────────

function embedInner(page: Page): string {
  switch (page.type) {
    case "unavailable":
      return `<div class="stub">${lurker("lu", 36, 16)}<p>nothing to see here.</p></div>`;
    case "note":
      return `${page.repostedBy ? `<p class="ctx">reposted by <b>${e(page.repostedBy.name)}</b></p>` : ""}${whoRow(page.author, page.createdAt)}${page.title ? `<p class="title">${e(page.title)}</p>` : ""}${page.segs.length ? `<p class="text">${segsHtml(page.segs).replace(/<a /g, '<a target="_blank" ')}</p>` : ""}${page.variant === "video" ? (page.poster ? image(page.poster, "media", '<span class="play" aria-hidden="true"></span>') : "") : page.images[0] ? image(page.images[0]) : ""}${page.quote ? cardHtml(page.quote).replace(/<a /g, '<a target="_blank" ') : ""}`;
    case "sensitive":
      return `${whoRow(page.author, page.createdAt)}<div class="stub">${lurker("lu", 36, 16)}<p>sensitive post</p></div>`;
    case "article":
      return `${page.image ? image(page.image, "cover") : ""}<span class="meta">article · ${page.readMinutes} min read</span><p class="title">${e(page.title)}</p>${page.summary ? `<p class="text">${e(page.summary)}</p>` : ""}${whoRow(page.author, null)}`;
    case "music":
      return `<div class="who">${page.image ? `<span class="av" style="border-radius:10px;width:64px;height:64px"><img src="${e(page.image)}" alt="" referrerpolicy="no-referrer"></span>` : avatar(page.author)}<div class="names"><span class="meta">${e(page.meta)}</span><span class="name">${e(page.title)}</span><span class="sub">${e(page.artist ?? page.author.name)}</span></div></div>${page.tracks.length ? `<ol class="tracks">${page.tracks.slice(0, 10).map((t) => `<li><span class="n">${t.n}</span><span class="t">${e(t.title)}</span>${t.duration ? `<span class="d">${t.duration}</span>` : ""}</li>`).join("")}</ol>` : ""}`;
    case "profile":
      return `<div class="who">${avatar(page.author)}<div class="names"><span class="name">${e(page.author.name)}</span>${page.author.nip05Domain ? `<span class="sub">${e(page.author.nip05Domain)}</span>` : ""}</div></div>${page.about.length ? `<p class="text">${segsHtml(page.about, false)}</p>` : ""}`;
    case "space":
      return `<p class="title">${e(page.name)}</p><span class="meta">${page.memberCount} members</span>`;
  }
}

/** The compact card for iframes (oEmbed). Links open in a new tab. */
export function renderEmbed(page: Page, site: ShareSite): string {
  const href = page.type === "unavailable" ? site.origin : absolute(site, page.canonicalPath);
  const head = `<title>${e(page.type === "unavailable" ? "nothing to see here." : ogFor(page, site).title)}</title>\n<meta name="robots" content="noindex">`;
  const body = `<div class="embed"><article class="card">
${embedInner(page)}
<div class="brand"><a class="wm" href="${e(config.sootWebBaseUrl)}" target="_blank" rel="noopener">soot</a><a href="${e(href)}" target="_blank" rel="noopener">${page.type === "unavailable" ? "soot.win" : "view on soot ↗"}</a></div>
</article></div>`;
  return documentHtml(head, body, EMBED_CSS);
}
