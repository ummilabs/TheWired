/**
 * The Wired's design for the share pages: what thewired.app (and any host that
 * is not soot's) serves. The colours are the desktop app's Clean Dark and Clean
 * Light themes (client/src/lib/themePresets.ts, derived as themeEngine.ts
 * does), following `prefers-color-scheme`; the type is Geist, the app's own
 * face, and the wordmark is set as on the landing page.
 *
 * The page is the post and one action: no panel around the content, no
 * texture, one accent colour. Like the soot design it has no script, and
 * every value from an event, a profile or a space is escaped here.
 */
import { config } from "../../config.js";
import { SHARE_ASSET_PREFIX } from "./assets.js";
import {
  avatar,
  deepLink,
  durationLabel,
  escapeHtml,
  image,
  segsHtml,
  type SharePlatform,
  type DocumentTheme,
} from "./htmlBase.js";
import type {
  ArticlePage,
  AuthorView,
  Card,
  MusicPage,
  NotePage,
  Page,
  ProfilePage,
  SensitivePage,
  SpacePage,
} from "./model.js";

const e = escapeHtml;
const A = SHARE_ASSET_PREFIX;

/** The two page backgrounds, for the browser's own chrome. */
export const WIRED_THEME: DocumentTheme = {
  dark: "#0f1012",
  light: "#f8f8fa",
  icon: `${A}/img/wired-logo.png`,
  touchIcon: `${A}/img/wired-icon-180.png`,
};

// ── Styles ──────────────────────────────────────────────────────────────────
// --fg headings and the post itself · --body running text · --soft labels and
// times · --line hairlines · --fill quiet blocks · --accent links · --btn the
// one button. Every text colour clears 4.5:1 on its background in both modes.

export const WIRED_CSS = `@font-face{font-family:"Geist";src:url("${A}/fonts/geist.woff2") format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:"Wired Wordmark";src:url("${A}/fonts/wired-wordmark.woff2") format("woff2");font-weight:500;font-display:swap}
:root{color-scheme:dark;--bg:hsl(228 10% 6.5%);--fg:hsl(220 12% 93%);--body:hsl(220 12% 80%);--soft:hsl(220 12% 67%);--line:hsl(220 12% 93% / .1);--fill:hsl(220 12% 93% / .06);--accent:hsl(236 62% 73%);--btn:hsl(236 62% 60%)}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:hsl(220 16% 97.5%);--fg:hsl(224 14% 10%);--body:hsl(224 14% 23%);--soft:hsl(224 14% 36%);--line:hsl(224 14% 10% / .13);--fill:hsl(224 14% 10% / .05);--accent:hsl(236 58% 52%);--btn:hsl(236 58% 52%)}}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--body);font-family:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;font-size:16px;line-height:1.55;letter-spacing:-.006em;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}
a{color:inherit}
a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:4px}
.wrap{max-width:560px;min-height:100vh;margin:0 auto;padding:0 20px;display:flex;flex-direction:column}
.top{padding:28px 0 40px}
.brand{display:inline-flex;align-items:center;gap:10px;color:var(--fg);font-family:"Wired Wordmark","Geist",ui-sans-serif,system-ui,sans-serif;font-weight:500;font-size:13px;line-height:1;letter-spacing:.28em;text-transform:uppercase;text-decoration:none}
.brand img{display:block;width:26px;height:26px;border-radius:7px}
main{flex:1 0 auto;display:flex;flex-direction:column;gap:32px}
.post,.doc{display:flex;flex-direction:column;gap:14px}
.ctx,.meta{margin:0;font-size:13px;color:var(--soft)}
.ctx b{font-weight:500;color:var(--body)}
.who{display:flex;align-items:center;gap:12px;min-width:0}
.av{position:relative;width:40px;height:40px;border-radius:50%;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;color:#fff;font-weight:600;font-size:16px;line-height:1;text-transform:uppercase;overflow:hidden}
.av img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.names{display:flex;flex-direction:column;min-width:0}
.name{color:var(--fg);font-weight:600;font-size:15px;line-height:1.35;overflow-wrap:anywhere}
.sub{font-size:13px;line-height:1.4;color:var(--soft);overflow-wrap:anywhere}
.title{margin:0;color:var(--fg);font-weight:600;font-size:18px;line-height:1.35;overflow-wrap:anywhere}
.text{margin:0;color:var(--fg);font-size:18px;line-height:1.5;overflow-wrap:anywhere}
.mention,.link{color:var(--accent);text-decoration:none}
a.mention:hover,a.link:hover{text-decoration:underline;text-underline-offset:3px}
.tag,.ref{color:var(--soft)}
.ref{text-decoration:none}
.media,.cover{position:relative;border-radius:12px;overflow:hidden;line-height:0;background:var(--fill)}
.media img{display:block;width:100%;height:auto;max-height:560px;object-fit:cover}
.cover img{display:block;width:100%;height:auto;max-height:420px;object-fit:cover}
.cover.square{max-width:280px;aspect-ratio:1/1}
.cover.square img{height:100%;max-height:none}
.play{position:absolute;left:50%;top:50%;width:52px;height:52px;margin:-26px 0 0 -26px;border-radius:50%;background:rgba(15,16,18,.72)}
.play::after{content:"";position:absolute;left:21px;top:16px;border-style:solid;border-width:10px 0 10px 15px;border-color:transparent transparent transparent #fff}
.len{position:absolute;right:10px;bottom:10px;padding:3px 7px;border-radius:6px;background:rgba(15,16,18,.72);color:#fff;font-size:12px;line-height:1.4;font-variant-numeric:tabular-nums}
.quote{display:flex;flex-direction:column;gap:6px;padding:12px 14px;border:1px solid var(--line);border-radius:12px;text-decoration:none}
.quote .who{gap:8px}
.quote .av{width:20px;height:20px;font-size:10px}
.quote .name{font-size:14px}
.quote .text{color:var(--body);font-size:15px}
.quote .media img{max-height:220px}
.quote.gone{font-size:14px;color:var(--soft)}
.stub{margin:0;padding:14px 16px;border-radius:12px;background:var(--fill);font-size:15px}
h1{margin:0;color:var(--fg);font-weight:650;font-size:28px;line-height:1.15;letter-spacing:-.02em;overflow-wrap:anywhere;text-wrap:balance}
.lede{margin:0;font-size:17px;line-height:1.5}
.body{display:flex;flex-direction:column;gap:16px;padding-top:6px;font-size:17px;line-height:1.65}
.body p{margin:0;overflow-wrap:anywhere}
.tracks,.catalog{list-style:none;margin:0;padding:0}
.tracks li,.catalog a{display:flex;align-items:baseline;gap:14px;padding:10px 0;border-top:1px solid var(--line)}
.tracks .t,.catalog a{color:var(--fg);font-size:15px;text-decoration:none}
.tracks .t{flex:1;min-width:0;overflow-wrap:anywhere}
.tracks .n,.tracks .d,.catalog .k{font-size:13px;color:var(--soft);font-variant-numeric:tabular-nums}
.tracks .n{width:20px;text-align:right}
.catalog .k{min-width:48px}
.banner{height:120px;border-radius:12px;overflow:hidden;background:var(--fill)}
.banner img{display:block;width:100%;height:100%;object-fit:cover}
.av.big{width:64px;height:64px;font-size:26px}
.banner+.av.big{margin:-46px 0 0 16px;box-shadow:0 0 0 4px var(--bg)}
.about{margin:0;overflow-wrap:anywhere}
.icon{position:relative;width:56px;height:56px;border-radius:14px;background:var(--fill);color:var(--fg);display:flex;align-items:center;justify-content:center;font-weight:600;font-size:22px;text-transform:uppercase;overflow:hidden}
.icon img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.chan{margin:0;color:var(--fg);font-weight:500;font-size:15px;overflow-wrap:anywhere}
.chan span{margin-right:4px;color:var(--soft);font-weight:400}
.actions{display:flex;flex-direction:column;align-items:flex-start;gap:12px}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 20px;border-radius:8px;background:var(--btn);color:#fff;font-weight:500;font-size:15px;text-decoration:none}
.btn:hover{filter:brightness(1.1)}
.alt,.hint{margin:0;font-size:14px;color:var(--soft)}
.alt,.hint a{text-decoration:underline;text-decoration-color:var(--line);text-underline-offset:3px}
.alt:hover,.hint a:hover,.bottom a:hover{color:var(--fg)}
.nostr{font-size:13px;color:var(--soft)}
.nostr summary{width:fit-content;cursor:pointer}
.nostr code{display:block;margin-top:10px;padding:12px 14px;border-radius:8px;background:var(--fill);color:var(--body);font-family:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.5;overflow-wrap:anywhere;-webkit-user-select:all;user-select:all}
.bottom{margin-top:56px;padding:20px 0 32px;display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px;color:var(--soft)}
.bottom nav{display:flex;gap:18px}
.bottom a{text-decoration:none}
@media (max-width:480px){.actions{align-items:stretch}.btn{min-height:48px}.alt,.hint{text-align:center}}`;

export const WIRED_EMBED_CSS = `${WIRED_CSS}
.embed{padding:12px}
.card{display:flex;flex-direction:column;gap:12px;padding:16px;border:1px solid var(--line);border-radius:12px}
.card .text{font-size:16px}
.card .media img{max-height:320px}
.thumb{position:relative;width:64px;height:64px;border-radius:8px;flex-shrink:0;overflow:hidden;background:var(--fill)}
.thumb img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.by{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:12px;border-top:1px solid var(--line);font-size:13px;color:var(--soft)}
.by a{text-decoration:none}
.by .brand{gap:8px;font-size:11px}
.by .brand img{width:18px;height:18px;border-radius:5px}`;

// ── Small pieces ────────────────────────────────────────────────────────────

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function webBase(): string {
  return config.webBaseUrl.replace(/\/+$/, "");
}

function dayOf(sec: number): string {
  const d = new Date(sec * 1000);
  const year = d.getUTCFullYear() === new Date().getUTCFullYear() ? "" : `, ${d.getUTCFullYear()}`;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${year}`;
}

function timeOf(sec: number): string {
  const d = new Date(sec * 1000);
  return `<time datetime="${d.toISOString()}">${dayOf(sec)} · ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC</time>`;
}

function upperFirst(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** The mark and the wordmark. `target` opens it in a new tab (embed card). */
function brand(target = ""): string {
  return `<a class="brand" href="${e(webBase())}"${target}><img src="${A}/img/wired-logo.png" alt="" width="26" height="26"><span>The Wired</span></a>`;
}

/** Avatar, name, and one quiet line under it: the claimed nip05 domain and/or
 *  whatever the caller passes (a time, a date). */
function whoRow(a: AuthorView, detail: string | null, cls = "av"): string {
  const sub = [a.nip05Domain ? e(a.nip05Domain) : null, detail].filter(Boolean).join(" · ");
  return `<div class="who">${avatar(a, cls)}<div class="names"><span class="name">${e(a.name)}</span>${sub ? `<span class="sub">${sub}</span>` : ""}</div></div>`;
}

const GONE_CARD = `<p class="quote gone">This post is unavailable</p>`;

function cardHtml(card: Card): string {
  if (card.type === "unavailable") return GONE_CARD;
  if (card.type === "profile") {
    return `<a class="quote" href="${e(card.href)}"><span class="who">${avatar(card.author)}<span class="name">${e(card.author.name)}</span>${card.author.nip05Domain ? `<span class="sub">${e(card.author.nip05Domain)}</span>` : ""}</span></a>`;
  }
  if (card.type === "article") {
    return `<a class="quote" href="${e(card.href)}"><span class="sub">Article · ${e(card.author.name)}</span><span class="name">${e(card.title)}</span>${card.summary ? `<span class="text">${e(card.summary)}</span>` : ""}</a>`;
  }
  if (card.type === "music") {
    return `<a class="quote" href="${e(card.href)}"><span class="sub">${upperFirst(card.musicType)}</span><span class="name">${e(card.title)}</span>${card.artist ? `<span class="sub">${e(card.artist)}</span>` : ""}</a>`;
  }
  const body = card.sensitive
    ? `<span class="text">Sensitive post</span>`
    : `${card.segs.length ? `<span class="text">${segsHtml(card.segs, false)}</span>` : ""}${card.image ? image(card.image) : ""}`;
  return `<a class="quote" href="${e(card.href)}"><span class="who">${avatar(card.author)}<span class="name">${e(card.author.name)}</span><span class="sub">· ${dayOf(card.createdAt)}</span></span>${body}</a>`;
}

interface Actions {
  /** On a phone, which one is the button: the store ("get") or the app ("open"). */
  lead: "get" | "open";
  get?: string;
  open?: string;
  hint?: string;
}

/**
 * The one action. On a computer that is The Wired itself. A phone has no
 * build of The Wired, and these links open in soot there, so a phone gets
 * soot: one button, and the other way in as a plain link under it.
 */
function actions(platform: SharePlatform, path: string | null, a: Actions): string {
  if (platform === "desktop") {
    const desktop = config.desktopAppUrl || `${webBase()}/#download`;
    return `<div class="actions"><a class="btn" href="${e(desktop)}">Download The Wired</a><p class="hint">On a phone, this link opens in <a href="${e(config.sootWebBaseUrl)}">soot</a>.</p></div>`;
  }
  const ios = platform === "ios";
  const store = (ios ? config.iosAppUrl : config.androidAppUrl) || config.sootWebBaseUrl;
  const app = path ? deepLink(path) : "soot://";
  const getLabel = a.get ?? `Get soot for ${ios ? "iPhone" : "Android"}`;
  const button = (href: string, label: string) => `<a class="btn" href="${e(href)}">${e(label)}</a>`;
  const link = (href: string, label: string) => `<a class="alt" href="${e(href)}">${e(label)}</a>`;
  const pair =
    a.lead === "open"
      ? button(app, a.open ?? "Open in soot") + link(store, getLabel)
      : button(store, getLabel) + link(app, a.open ?? "Already have it? Open in soot");
  return `<div class="actions">${pair}${a.hint ? `<p class="hint">${e(a.hint)}</p>` : ""}</div>`;
}

/** The `nostr:` id for people on another client, folded away until asked for. */
function otherClient(nostrId: string | null): string {
  if (!nostrId) return "";
  return `<details class="nostr"><summary>Open in another Nostr client</summary><code>nostr:${e(nostrId)}</code></details>`;
}

function header(): string {
  return `<header class="top">${brand()}</header>`;
}

function footer(): string {
  const base = webBase();
  let host = base;
  try {
    host = new URL(base).host;
  } catch {
    // keep the configured value
  }
  return `<footer class="bottom"><a href="${e(base)}">${e(host)}</a><nav><a href="${e(`${base}/privacy`)}">Privacy</a><a href="${e(`${base}/terms`)}">Terms</a></nav></footer>`;
}

function shell(main: string): string {
  return `<div class="wrap">\n${header()}\n<main>\n${main}\n</main>\n${footer()}\n</div>`;
}

function repostLine(by: AuthorView | null): string {
  return by ? `<p class="ctx">Reposted by <b>${e(by.name)}</b></p>` : "";
}

// ── Bodies per page type ────────────────────────────────────────────────────

function noteMedia(page: NotePage, all: boolean): string {
  if (page.variant === "video") {
    if (!page.poster) return "";
    const len = page.duration ? `<span class="len">${durationLabel(page.duration)}</span>` : "";
    return image(page.poster, "media", `<span class="play" aria-hidden="true"></span>${all ? len : ""}`);
  }
  return (all ? page.images : page.images.slice(0, 1)).map((img) => image(img)).join("\n");
}

function noteMain(page: NotePage, platform: SharePlatform): string {
  const reply = page.replyTo
    ? page.replyTo.type === "author"
      ? `<p class="ctx">Replying to <b>${e(page.replyTo.author.name)}</b></p>`
      : `<p class="ctx">Replying to a post that's unavailable</p>`
    : "";
  const replies = page.replyCount > 0 ? `<p class="meta">${page.replyCount > 999 ? "999+ replies" : count(page.replyCount, "reply", "replies")}</p>` : "";
  return `<article class="post">
${repostLine(page.repostedBy)}
${reply}
${whoRow(page.author, timeOf(page.createdAt))}
${page.title ? `<p class="title">${e(page.title)}</p>` : ""}
${page.segs.length ? `<p class="text">${segsHtml(page.segs)}</p>` : ""}
${noteMedia(page, true)}
${page.quote ? cardHtml(page.quote) : ""}
${replies}
</article>
${actions(platform, page.canonicalPath, { lead: "get", hint: "The rest of the thread is in the app." })}
${otherClient(page.nostrId)}`;
}

function sensitiveMain(page: SensitivePage, platform: SharePlatform): string {
  return `<article class="post">
${repostLine(page.repostedBy)}
${whoRow(page.author, timeOf(page.createdAt))}
<p class="stub">Sensitive post</p>
</article>
${actions(platform, page.canonicalPath, { lead: "get" })}
${otherClient(page.nostrId)}`;
}

function articleMain(page: ArticlePage, platform: SharePlatform): string {
  const more = page.moreWords > 0 ? `<p class="meta">${count(page.moreWords, "more word", "more words")} in the app</p>` : "";
  return `<article class="doc">
${page.image ? image(page.image, "cover") : ""}
<p class="meta">${page.repostedBy ? `Reposted by ${e(page.repostedBy.name)} · ` : ""}Article · ${page.readMinutes} min read</p>
<h1>${e(page.title)}</h1>
${page.summary ? `<p class="lede">${e(page.summary)}</p>` : ""}
${whoRow(page.author, dayOf(page.publishedAt))}
<div class="body">
${page.paragraphs.map((p) => `<p>${segsHtml(p)}</p>`).join("\n")}
</div>
${more}
</article>
${actions(platform, page.canonicalPath, { lead: "open", open: "Keep reading in soot" })}
${otherClient(page.nostrId)}`;
}

function musicMain(page: MusicPage, platform: SharePlatform): string {
  const tracks = page.tracks.length
    ? `<ol class="tracks">
${page.tracks.map((t) => `<li><span class="n">${t.n}</span><a class="t" href="${e(t.href)}">${e(t.title)}</a>${t.duration ? `<span class="d">${t.duration}</span>` : ""}</li>`).join("\n")}
</ol>`
    : "";
  const artist: AuthorView = { ...page.author, name: page.artist ?? page.author.name };
  return `<article class="doc">
${page.image ? `<div class="cover square"><img src="${e(page.image)}" alt="" referrerpolicy="no-referrer"></div>` : ""}
<p class="meta">${page.repostedBy ? `Reposted by ${e(page.repostedBy.name)} · ` : ""}${e(upperFirst(page.meta))}</p>
<h1>${e(page.title)}</h1>
${whoRow(artist, null)}
${tracks}
</article>
${actions(platform, page.canonicalPath, { lead: "get", get: "Get soot to listen" })}
${otherClient(page.nostrId)}`;
}

function profileMain(page: ProfilePage, platform: SharePlatform): string {
  const catalog = page.catalog
    ? page.catalog.length
      ? `<ul class="catalog">
${page.catalog.map((c) => `<li><a href="${e(c.path)}"><span class="k">${upperFirst(c.type)}</span><span>${e(c.title)}</span></a></li>`).join("\n")}
</ul>`
      : `<p class="hint">Nothing public here yet.</p>`
    : "";
  return `<section class="doc">
${page.banner ? `<div class="banner"><img src="${e(page.banner)}" alt="" referrerpolicy="no-referrer"></div>` : ""}
${avatar(page.author, "av big")}
<h1>${e(page.author.name)}</h1>
${page.author.nip05Domain ? `<p class="meta">${e(page.author.nip05Domain)}</p>` : ""}
${page.about.length ? `<p class="about">${segsHtml(page.about)}</p>` : ""}
</section>
${catalog}
${actions(platform, page.canonicalPath, { lead: "get" })}
${otherClient(page.nostrId)}`;
}

function spaceMain(page: SpacePage, platform: SharePlatform): string {
  const icon = `<div class="icon" aria-hidden="true">${e([...page.name][0] ?? "s")}${page.picture ? `<img src="${e(page.picture)}" alt="" referrerpolicy="no-referrer">` : ""}</div>`;
  const meta = [
    page.mode === "invite" ? "Invite" : "Space",
    count(page.memberCount, "member", "members"),
    page.channelCount > 0 ? count(page.channelCount, "channel", "channels") : null,
  ].filter(Boolean);
  const stub = page.mode === "message" ? `<p class="stub">This message is for members. Join the space to read it.</p>` : "";
  const buttons =
    page.mode === "invite"
      ? actions(platform, page.canonicalPath, { lead: "get", open: "Already have it? Join in soot" })
      : actions(platform, page.canonicalPath, { lead: "open", open: "Open the space in soot" });
  return `<section class="doc">
${icon}
<h1>${e(page.name)}</h1>
<p class="meta">${meta.join(" · ")}</p>
${page.about ? `<p class="about">${e(page.about)}</p>` : ""}
${page.channel ? `<p class="chan"><span>#</span>${e(page.channel)}</p>` : ""}
</section>
${stub}
${buttons}`;
}

// ── What html.ts renders ────────────────────────────────────────────────────

/** The `<body>` of a share page in The Wired's design. */
export function wiredPageBody(page: Exclude<Page, { type: "unavailable" }>, platform: SharePlatform): string {
  switch (page.type) {
    case "note":
      return shell(noteMain(page, platform));
    case "sensitive":
      return shell(sensitiveMain(page, platform));
    case "article":
      return shell(articleMain(page, platform));
    case "music":
      return shell(musicMain(page, platform));
    case "profile":
      return shell(profileMain(page, platform));
    case "space":
      return shell(spaceMain(page, platform));
  }
}

/** The `<body>` of the one page every denial gets. Nothing from the request is in it. */
export function wiredUnavailableBody(platform: SharePlatform): string {
  return shell(`<section class="doc">
<h1>Nothing to see here</h1>
<p class="about">This one is private, encrypted, deleted or never existed. We don't want to say which.</p>
</section>
${actions(platform, null, { lead: "get", open: "Have access? Open in soot" })}`);
}

const NEW_TAB = ' target="_blank" rel="noopener"';

function newTab(html: string): string {
  return html.replace(/<a /g, '<a target="_blank" ');
}

function embedInner(page: Page): string {
  switch (page.type) {
    case "unavailable":
      return `<p class="stub">Nothing to see here</p>`;
    case "note":
      return `${repostLine(page.repostedBy)}${whoRow(page.author, timeOf(page.createdAt))}${page.title ? `<p class="title">${e(page.title)}</p>` : ""}${page.segs.length ? `<p class="text">${newTab(segsHtml(page.segs))}</p>` : ""}${noteMedia(page, false)}${page.quote ? newTab(cardHtml(page.quote)) : ""}`;
    case "sensitive":
      return `${whoRow(page.author, timeOf(page.createdAt))}<p class="stub">Sensitive post</p>`;
    case "article":
      return `${page.image ? image(page.image, "cover") : ""}<p class="meta">Article · ${page.readMinutes} min read</p><p class="title">${e(page.title)}</p>${page.summary ? `<p class="about">${e(page.summary)}</p>` : ""}${whoRow(page.author, null)}`;
    case "music": {
      const art = page.image ? `<span class="thumb"><img src="${e(page.image)}" alt="" referrerpolicy="no-referrer"></span>` : avatar(page.author);
      const tracks = page.tracks.length
        ? `<ol class="tracks">${page.tracks.slice(0, 10).map((t) => `<li><span class="n">${t.n}</span><span class="t">${e(t.title)}</span>${t.duration ? `<span class="d">${t.duration}</span>` : ""}</li>`).join("")}</ol>`
        : "";
      return `<div class="who">${art}<div class="names"><span class="sub">${e(upperFirst(page.meta))}</span><span class="name">${e(page.title)}</span><span class="sub">${e(page.artist ?? page.author.name)}</span></div></div>${tracks}`;
    }
    case "profile":
      return `${whoRow(page.author, null)}${page.about.length ? `<p class="about">${segsHtml(page.about, false)}</p>` : ""}`;
    case "space":
      return `<p class="title">${e(page.name)}</p><p class="meta">${count(page.memberCount, "member", "members")}</p>`;
  }
}

/** The `<body>` of the compact card for iframes (oEmbed). Links open in a new tab. */
export function wiredEmbedBody(page: Page, href: string): string {
  let host = href;
  try {
    host = new URL(webBase()).host;
  } catch {
    // keep the link itself
  }
  const link = page.type === "unavailable" ? e(host) : "View on The Wired ↗";
  return `<div class="embed"><article class="card">
${embedInner(page)}
<div class="by">${brand(NEW_TAB)}<a href="${e(href)}"${NEW_TAB}>${link}</a></div>
</article></div>`;
}
