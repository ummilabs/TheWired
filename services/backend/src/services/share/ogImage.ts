/**
 * The 1200×630 preview images: what iMessage, Slack, Discord, X and the rest
 * show when a share link is pasted. One card per kind of link:
 *
 *   note / reply / repost   the words, large, with the author row
 *   article (no cover)      the title and summary, with the author row
 *   music                   the cover beside the title and artist
 *   profile                 the avatar, name, domain and bio
 *   space / invite          the icon, name, member count and about
 *   anything else           the brand card (also every denial)
 *
 * Each card comes in two looks, picked by the host like the page itself:
 * soot's (soot black, bone type, grain, the lurker peeking over the top edge,
 * the wordmark) and The Wired's (the desktop app's Clean Dark colours, Geist,
 * the mark and wordmark). Photos, videos and articles with a cover use their
 * own image instead (see html.ts ogFor).
 *
 * Rendered with satori (layout → SVG, glyphs as paths) and resvg (SVG → PNG)
 * from the TTF copies of the fonts. Pictures come only from this server's own
 * blob store (localImage.ts): no request is ever made to draw a card, so a
 * remote avatar becomes the letter avatar. So does one that isn't public, and
 * every picture is shrunk to the box it is drawn in before it is embedded.
 *
 * Rendered cards are cached, whole pages aren't: a page is built, through the
 * public gate, for every request, and so is the question whether the card's
 * picture is public. A card is found by what it says and which picture it
 * draws, so one that must no longer be shown is never asked for again.
 */
import satori from "satori";
import { renderAsync } from "@resvg/resvg-js";
import { createByteCache } from "../../lib/byteCache.js";
import { noteStopgap } from "../../lib/stopgap.js";
import { OG_FONTS, WIRED_OG_FONTS, drawable, shareAsset } from "./assets.js";
import { drawPicture, publicPicture } from "./localImage.js";
import { shortNpub, type AuthorView, type Page } from "./model.js";
import type { ShareBrand } from "./site.js";

const W = 1200;
const H = 630;
/** Side margin, and the inner box's top and bottom edges. The bottom one is
 *  deeper: X lays the domain over a large card's bottom-left corner. */
const X = 72;
const TOP = 66;
const BOTTOM = 86;

type Node = { type: string; props: Record<string, unknown> & { style?: Record<string, unknown>; children?: unknown } };
type Fonts = Parameters<typeof satori>[1]["fonts"];

function el(type: string, style: Record<string, unknown>, children?: unknown): Node {
  return { type, props: { style, ...(children === undefined ? {} : { children }) } };
}

function picture(src: string, size: number, radius: number): Node {
  return {
    type: "img",
    props: { src, width: size, height: size, style: { width: size, height: size, borderRadius: radius, objectFit: "cover", flexShrink: 0 } },
  };
}

function dataUrl(name: string): () => string {
  let url: string | null = null;
  return () => (url ??= `data:image/png;base64,${shareAsset(name).toString("base64")}`);
}

const grain = dataUrl("img/grain.png");
const wiredLogo = dataUrl("img/wired-icon-180.png");

function circle(left: number, top: number, d: number, color: string): Node {
  return el("div", { position: "absolute", left, top, width: d, height: d, borderRadius: d / 2, backgroundColor: color });
}

// ── Looks ───────────────────────────────────────────────────────────────────

interface Look {
  bg: string;
  fg: string;
  muted: string;
  /** Empty tiles and the channel chip's outline. */
  panel: string;
  /** The letter on an avatar's own colour. */
  onColor: string;
  body: string;
  bold: number;
  /** Tracking for the big words of a note. */
  wordsTracking: string;
  /** Headlines: names, titles. */
  display: Record<string, unknown>;
  /** Labels, domains, counts. */
  meta: Record<string, unknown>;
  months: readonly string[];
  /** A label in the brand's voice: soot is lowercase, The Wired starts with a capital. */
  voice: (text: string) => string;
  initial: (name: string) => string;
  fonts: () => Fonts;
  /** Drawn over the content (soot: grain and the lurker). */
  decor: () => Node[];
  /** The brand in the bottom corner of a card, and large on the brand card. */
  mark: (big: boolean) => Node;
  /** What fills a cover tile with no picture. */
  emptyTile: (size: number) => Node;
  site: string;
  tagline: string;
}

let sootFonts: Fonts | null = null;
let wiredFonts: Fonts | null = null;

const SOOT_BG = "#0f0e0d";
const SOOT_FG = "#f4f1ea";
const SOOT_PANEL = "#1c1b19";

/** soot's lurker, 220×100, pupils down-left, peeking over the top edge. */
function lurker(): Node {
  return el("div", { position: "absolute", top: -46, left: W - X - 220, width: 220, height: 100, display: "flex" }, [
    circle(5, 5, 90, SOOT_FG),
    circle(17, 47, 36, SOOT_BG),
    circle(125, 5, 90, SOOT_FG),
    circle(137, 47, 36, SOOT_BG),
  ]);
}

/** Small eyes for an empty soot tile. */
function tileEyes(size: number): Node {
  const r = Math.round(size * 0.11);
  const p = Math.round(r * 0.42);
  const w = Math.round(r * 4.8);
  return el("div", { position: "relative", width: w, height: r * 2, display: "flex" }, [
    circle(0, 0, r * 2, SOOT_FG),
    circle(Math.round(r * 0.35), Math.round(r * 0.85), p * 2, SOOT_PANEL),
    circle(w - r * 2, 0, r * 2, SOOT_FG),
    circle(w - r * 2 + Math.round(r * 0.35), Math.round(r * 0.85), p * 2, SOOT_PANEL),
  ]);
}

const SOOT: Look = {
  bg: SOOT_BG,
  fg: SOOT_FG,
  muted: "#8a8680",
  panel: SOOT_PANEL,
  onColor: SOOT_FG,
  body: "Nunito Sans",
  bold: 700,
  wordsTracking: "-0.012em",
  display: { fontFamily: "Nunito", fontWeight: 800, letterSpacing: "-0.015em" },
  meta: { fontFamily: "JetBrains Mono", letterSpacing: "0.01em" },
  months: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
  voice: (text) => text,
  initial: (name) => [...name][0]?.toLowerCase() ?? "s",
  fonts: () =>
    (sootFonts ??= [
      { name: "Nunito", data: shareAsset(OG_FONTS.title), weight: 800, style: "normal" },
      { name: "Nunito Sans", data: shareAsset(OG_FONTS.body), weight: 400, style: "normal" },
      { name: "Nunito Sans", data: shareAsset(OG_FONTS.bold), weight: 700, style: "normal" },
      { name: "JetBrains Mono", data: shareAsset(OG_FONTS.mono), weight: 400, style: "normal" },
    ]),
  decor: () => [
    el("div", {
      position: "absolute",
      left: 0,
      top: 0,
      width: W,
      height: H,
      backgroundImage: `url(${grain()})`,
      backgroundRepeat: "repeat",
      backgroundSize: "128px 128px",
      opacity: 0.06,
    }),
    lurker(),
  ],
  mark: (big) =>
    el("span", { fontFamily: "Nunito", fontWeight: 800, fontSize: big ? 176 : 52, lineHeight: 1, letterSpacing: "-0.02em", color: SOOT_FG }, "soot"),
  emptyTile: tileEyes,
  site: "soot.win",
  tagline: "a home for underground music scenes",
};

// The desktop app's Clean Dark colours (wiredHtml.ts has the full set).
const WIRED_FG = "#ebecef";

/** The Wired's mark and wordmark, set as on the pages. The wordmark font holds
 *  only the letters of "THE WIRED". */
function wiredBrand(logo: number, size: number): Node {
  return el("div", { display: "flex", alignItems: "center", gap: Math.round(logo * 0.36), flexShrink: 0 }, [
    picture(wiredLogo(), logo, logo / 2),
    el(
      "span",
      { fontFamily: "Wired Wordmark", fontWeight: 500, fontSize: size, lineHeight: 1, letterSpacing: Math.round(size * 0.28), color: WIRED_FG },
      "THE WIRED",
    ),
  ]);
}

const WIRED: Look = {
  bg: "#0f1012",
  fg: WIRED_FG,
  muted: "#a1a8b5",
  panel: "#1c1d20",
  onColor: "#ffffff",
  body: "Geist",
  bold: 600,
  wordsTracking: "-0.02em",
  display: { fontFamily: "Geist", fontWeight: 600, letterSpacing: "-0.025em" },
  meta: { fontFamily: "Geist" },
  months: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  voice: (text) => (text ? `${text[0].toUpperCase()}${text.slice(1)}` : text),
  initial: (name) => [...name][0]?.toUpperCase() ?? "W",
  fonts: () =>
    (wiredFonts ??= [
      { name: "Geist", data: shareAsset(WIRED_OG_FONTS.body), weight: 400, style: "normal" },
      { name: "Geist", data: shareAsset(WIRED_OG_FONTS.bold), weight: 600, style: "normal" },
      { name: "Wired Wordmark", data: shareAsset(WIRED_OG_FONTS.wordmark), weight: 500, style: "normal" },
    ]),
  decor: () => [],
  mark: (big) => (big ? wiredBrand(112, 46) : wiredBrand(46, 21)),
  emptyTile: (size) => picture(wiredLogo(), Math.round(size * 0.42), Math.round(size * 0.21)),
  site: "thewired.app",
  tagline: "Your community, all in one place.",
};

const LOOKS: Record<ShareBrand, Look> = { soot: SOOT, wired: WIRED };

// ── Pieces ──────────────────────────────────────────────────────────────────

function label(L: Look, text: string): Node {
  return el("span", { ...L.meta, fontSize: 22, color: L.muted }, clip(L.voice(text), 60));
}

function metaLine(L: Look, text: string, size: number, max: number): Node {
  return el("span", { ...L.meta, fontSize: size, color: L.muted }, clip(text, max));
}

/** The card. satori sizes boxes content-box, so the margins are an inner box
 *  placed absolutely. */
function frame(L: Look, children: Node[]): Node {
  return el(
    "div",
    { position: "relative", width: W, height: H, backgroundColor: L.bg, color: L.fg, fontFamily: L.body, display: "flex", overflow: "hidden" },
    [
      el("div", { position: "absolute", left: X, top: TOP, width: W - 2 * X, height: H - TOP - BOTTOM, display: "flex", flexDirection: "column" }, children),
      ...L.decor(),
    ],
  );
}

interface CardAuthor {
  name: string;
  domain: string | null;
  color: string;
  picture: string | null;
}

/** A round avatar: the picture when we hold it, else the letter. */
function avatar(L: Look, a: CardAuthor, size: number, image: string | null): Node {
  if (image) return picture(image, size, size / 2);
  return el(
    "div",
    {
      ...L.display,
      width: size,
      height: size,
      borderRadius: size / 2,
      backgroundColor: a.color,
      color: L.onColor,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      letterSpacing: 0,
      fontSize: Math.round(size * 0.44),
      flexShrink: 0,
    },
    L.initial(a.name),
  );
}

/** A rounded square: a cover or a space icon, or a plain tile (a letter, or
 *  the brand's empty tile when there's no letter). */
function tile(L: Look, size: number, radius: number, image: string | null, letterOf: string | null): Node {
  if (image) return picture(image, size, radius);
  return el(
    "div",
    {
      ...L.display,
      width: size,
      height: size,
      borderRadius: radius,
      backgroundColor: L.panel,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
      letterSpacing: 0,
      fontSize: Math.round(size * 0.42),
      color: L.fg,
    },
    letterOf ? L.initial(letterOf) : [L.emptyTile(size)],
  );
}

function authorRow(L: Look, a: CardAuthor, image: string | null): Node {
  return el("div", { display: "flex", alignItems: "center", gap: 18, flexGrow: 1, minWidth: 0 }, [
    avatar(L, a, 60, image),
    el("div", { display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }, [
      el("span", { fontWeight: L.bold, fontSize: 28, lineHeight: 1.2 }, clip(a.name, 36)),
      ...(a.domain ? [metaLine(L, a.domain, 20, 44)] : []),
    ]),
  ]);
}

/** The space between the label and the bottom row, its content centred
 *  (nudged up a little: optical centre). */
function middle(children: Node[]): Node {
  return el("div", { flexGrow: 1, display: "flex", flexDirection: "column", justifyContent: "center", paddingBottom: 18 }, children);
}

/** The bottom row: whatever sits on the left, the brand on the right. */
function footer(L: Look, left: Node | null): Node {
  return el("div", { marginTop: "auto", display: "flex", alignItems: "flex-end", gap: 24 }, [left ?? el("div", { flexGrow: 1 }), L.mark(false)]);
}

/** Big words, sized to their length so a one-liner reads like a poster. */
function words(L: Look, text: string): Node {
  const n = [...text].length;
  const [size, lh, lines]: [number, number, number] =
    n <= 40 ? [80, 1.12, 3] : n <= 90 ? [62, 1.18, 4] : n <= 160 ? [50, 1.24, 5] : [42, 1.3, 6];
  return el(
    "div",
    {
      display: "block",
      maxWidth: 1000,
      maxHeight: Math.round(size * lh * lines),
      overflow: "hidden",
      fontWeight: L.bold,
      fontSize: size,
      lineHeight: lh,
      letterSpacing: L.wordsTracking,
      lineClamp: lines,
      textWrap: "balance",
    },
    clip(text, 260),
  );
}

function headline(L: Look, text: string, sizes: [number, number], lines: number, marginTop = 0): Node {
  const size = [...text].length <= 22 ? sizes[0] : sizes[1];
  return el(
    "div",
    {
      ...L.display,
      display: "block",
      marginTop,
      maxHeight: Math.round(size * 1.12 * lines),
      overflow: "hidden",
      fontSize: size,
      lineHeight: 1.12,
      lineClamp: lines,
      textWrap: "balance",
    },
    clip(text, 120),
  );
}

function quiet(L: Look, text: string, size: number, lines: number, marginTop: number): Node {
  return el(
    "div",
    {
      display: "block",
      marginTop,
      maxWidth: 1000,
      maxHeight: Math.round(size * 1.35 * lines),
      overflow: "hidden",
      fontSize: size,
      lineHeight: 1.35,
      color: L.muted,
      lineClamp: lines,
    },
    clip(text, 200),
  );
}

/** A big avatar or tile beside a name and a meta line: profiles, spaces, and
 *  notes whose words can't be drawn. */
function hero(L: Look, art: Node, name: string, meta: string | null): Node {
  return el("div", { display: "flex", alignItems: "center", gap: 34 }, [
    art,
    el("div", { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }, [
      headline(L, name, [68, 54], 2),
      ...(meta ? [metaLine(L, meta, 24, 44)] : []),
    ]),
  ]);
}

// ── Cards ───────────────────────────────────────────────────────────────────

type CardInput =
  | { kind: "note"; label: string; text: string | null; author: CardAuthor }
  | { kind: "article"; label: string; title: string | null; summary: string | null; author: CardAuthor }
  | { kind: "music"; label: string; title: string | null; artist: string | null; cover: string | null }
  | { kind: "profile"; label: string; author: CardAuthor; about: string | null }
  | { kind: "space"; label: string; name: string; meta: string; about: string | null; channel: string | null; picture: string | null };

/** The side localImage sizes each picture to: the largest box cardTree draws
 *  it in. */
const AVATAR_PX = 150;
const MUSIC_COVER_PX = H - TOP - BOTTOM;
const SPACE_ICON_PX = 150;

/** The one picture a card has: where it is, and the side it is sized to. */
function pictureOf(c: CardInput): { url: string | null; size: number } {
  switch (c.kind) {
    case "note":
    case "article":
    case "profile":
      return { url: c.author.picture, size: AVATAR_PX };
    case "music":
      return { url: c.cover, size: MUSIC_COVER_PX };
    case "space":
      return { url: c.picture, size: SPACE_ICON_PX };
  }
}

/** `image` is that picture, already read from the blob store. */
function cardTree(L: Look, c: CardInput, image: string | null): Node {
  switch (c.kind) {
    case "note":
    case "article": {
      const words_ = c.kind === "note" ? c.text : c.title;
      if (!words_) {
        // The words can't be drawn (another script, emoji only): the author.
        const art = avatar(L, c.author, 132, image);
        return frame(L, [label(L, c.label), middle([hero(L, art, c.author.name, c.author.domain)]), footer(L, null)]);
      }
      const body =
        c.kind === "note"
          ? [words(L, words_)]
          : [headline(L, words_, [76, 60], 3), ...(c.summary ? [quiet(L, c.summary, 30, 2, 22)] : [])];
      return frame(L, [label(L, c.label), middle(body), footer(L, authorRow(L, c.author, image))]);
    }
    case "music": {
      const side = MUSIC_COVER_PX;
      return frame(L, [
        el("div", { display: "flex", gap: 56, height: side }, [
          tile(L, side, 22, image, null),
          el("div", { display: "flex", flexDirection: "column", flexGrow: 1, minWidth: 0, paddingTop: 10 }, [
            label(L, c.label),
            ...(c.title ? [headline(L, c.title, [68, 54], 3, 26)] : []),
            ...(c.artist ? [el("span", { marginTop: 16, fontWeight: L.bold, fontSize: 32, color: L.muted }, clip(c.artist, 30))] : []),
            el("div", { marginTop: "auto", display: "flex", justifyContent: "flex-end" }, [L.mark(false)]),
          ]),
        ]),
      ]);
    }
    case "profile": {
      const art = avatar(L, c.author, AVATAR_PX, image);
      return frame(L, [
        label(L, c.label),
        middle([hero(L, art, c.author.name, c.author.domain), ...(c.about ? [quiet(L, c.about, 30, 2, 34)] : [])]),
        footer(L, null),
      ]);
    }
    case "space": {
      const art = tile(L, SPACE_ICON_PX, 38, image, image ? null : c.name);
      const chip = c.channel
        ? el("div", { display: "flex", flexGrow: 1 }, [
            el(
              "span",
              { ...L.meta, fontSize: 24, color: L.fg, padding: "10px 20px", border: `2px solid ${L.panel}`, borderRadius: 999 },
              `# ${clip(c.channel, 28)}`,
            ),
          ])
        : null;
      return frame(L, [
        label(L, c.label),
        middle([hero(L, art, c.name, c.meta), ...(c.about ? [quiet(L, c.about, 30, 2, 34)] : [])]),
        footer(L, chip),
      ]);
    }
  }
}

function genericTree(L: Look): Node {
  return frame(L, [
    // A domain: never capitalised.
    metaLine(L, L.site, 22, 60),
    el("div", { marginTop: "auto", display: "flex", flexDirection: "column", gap: 14 }, [
      el("span", { fontSize: 30, color: L.muted }, L.tagline),
      el("div", { display: "flex" }, [L.mark(true)]),
    ]),
  ]);
}

// ── Inputs per page ─────────────────────────────────────────────────────────

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : flat;
}

function dayOf(L: Look, sec: number): string {
  const d = new Date(sec * 1000);
  const year = d.getUTCFullYear() === new Date().getUTCFullYear() ? "" : ` ${d.getUTCFullYear()}`;
  return `${L.months[d.getUTCMonth()]} ${d.getUTCDate()}${year}`;
}

/** A name the fonts can draw, or the short npub. */
function nameOf(a: AuthorView): string {
  return drawable(a.name) ?? `${a.npub.slice(0, 10)}…${a.npub.slice(-4)}`;
}

function cardAuthor(a: AuthorView): CardAuthor {
  return { name: nameOf(a), domain: a.nip05Domain, color: a.color, picture: a.picture };
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What a page's card shows. Labels are written lowercase here; label() puts
 *  them in the brand's voice. */
function inputFor(page: Page, L: Look): CardInput | null {
  switch (page.type) {
    case "note": {
      if (page.variant !== "note" || page.images.length > 0) return null;
      const what = page.repostedBy
        ? `reposted by ${nameOf(page.repostedBy)}`
        : page.replyTo
          ? page.replyTo.type === "author"
            ? `reply to ${nameOf(page.replyTo.author)}`
            : "reply"
          : "note";
      return { kind: "note", label: `${what} · ${dayOf(L, page.createdAt)}`, text: page.ogText, author: cardAuthor(page.author) };
    }
    case "article":
      if (page.image) return null;
      return {
        kind: "article",
        label: `article · ${page.readMinutes} min read`,
        title: drawable(page.title),
        summary: drawable(page.summary),
        author: cardAuthor(page.author),
      };
    case "music":
      return {
        kind: "music",
        label: drawable(page.meta) ?? page.musicType,
        title: drawable(page.title),
        artist: drawable(page.artist ?? page.author.name),
        cover: page.image,
      };
    case "profile": {
      let what = "profile";
      if (page.catalog && page.catalog.length > 0) {
        const tracks = page.catalog.filter((c) => c.type === "track").length;
        const albums = page.catalog.length - tracks;
        what = ["music", tracks > 0 ? count(tracks, "track", "tracks") : null, albums > 0 ? count(albums, "album", "albums") : null]
          .filter(Boolean)
          .join(" · ");
      }
      const { author, aboutPlain: about } = page;
      // Nothing to show but the key: a made-up one gets no card of its own.
      if (author.name === shortNpub(author.npub) && !author.picture && !author.nip05Domain && !about && !page.catalog?.length) return null;
      return { kind: "profile", label: what, author: cardAuthor(author), about: drawable(about) };
    }
    case "space": {
      const labels = { invite: "you're invited", message: "members only", channel: "channel", space: "space" } as const;
      return {
        kind: "space",
        label: labels[page.mode],
        name: drawable(page.name) ?? L.voice("a space"),
        meta: [count(page.memberCount, "member", "members"), page.channelCount > 0 ? count(page.channelCount, "channel", "channels") : null]
          .filter(Boolean)
          .join(" · "),
        about: page.mode === "message" ? "Join the space to read it." : drawable(page.about),
        channel: page.channel ? drawable(page.channel) : null,
        picture: page.picture,
      };
    }
    default:
      return null;
  }
}

async function render(L: Look, tree: Node): Promise<Buffer> {
  const svg = await satori(tree as unknown as Parameters<typeof satori>[0], { width: W, height: H, fonts: L.fonts() });
  // Rasterised off the event loop (libuv's thread pool); satori's layout above
  // still runs on it, which the concurrency cap and the rate limit bound.
  const image = await renderAsync(svg, { fitTo: { mode: "width", value: W }, font: { loadSystemFonts: false } });
  return Buffer.from(image.asPng());
}

// ── Cache and concurrency ───────────────────────────────────────────────────

/** Cards are 30 KB to 1 MB each, mostly by how busy their picture is. */
const CACHE_BYTES = 32 * 1024 * 1024;
/** A picture that couldn't be drawn this time (a decode that took too long)
 *  isn't left out of its card for longer than this. */
const CACHE_TTL_MS = 10 * 60_000;
const cache = createByteCache<Buffer>(CACHE_BYTES);
/** Renders under way, by cache key: requests for the same card share one. */
const rendering = new Map<string, Promise<Buffer>>();
const generic = new Map<ShareBrand, Promise<Buffer>>();

const MAX_CONCURRENT = 2;
let running = 0;
const waiting: Array<() => void> = [];

/** Run `fn` with at most MAX_CONCURRENT renders at once. A finishing render
 *  hands its slot straight to the next waiter (`running` stays put), so a
 *  newcomer can't slip in between and push the count over the cap. */
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) {
    await new Promise<void>((r) => waiting.push(r));
  } else {
    running += 1;
  }
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/** The brand card: every denial and every page without a card of its own. */
export function genericOgImage(brand: ShareBrand = "soot"): Promise<Buffer> {
  let image = generic.get(brand);
  if (!image) {
    const L = LOOKS[brand];
    image = withSlot(() => render(L, genericTree(L))).catch((err) => {
      generic.delete(brand);
      throw err;
    });
    generic.set(brand, image);
  }
  return image;
}

/** The PNG for a page in the host's look: its own card when it has one, else
 *  the brand card. */
export async function renderOgImage(page: Page, brand: ShareBrand = "soot"): Promise<Buffer> {
  const L = LOOKS[brand];
  const input = inputFor(page, L);
  if (!input) return genericOgImage(brand);
  const { url, size } = pictureOf(input);
  // Asked for every request, before the cache and outside the slots, which
  // are for work that takes the processor.
  const sha = await publicPicture(url).catch((err: unknown) => {
    console.warn("[share] card picture left out, the blob gate failed:", (err as Error).message);
    noteStopgap();
    return null;
  });
  const key = JSON.stringify([brand, input, sha]);
  const hit = cache.get(key);
  if (hit) return hit;
  let job = rendering.get(key);
  if (!job) {
    // The picture is decoded inside the slot too: that is the other half of
    // a render's memory, and the cap is what bounds it.
    job = withSlot(async () => {
      const image = sha ? await drawPicture(sha, { size, background: L.bg }) : null;
      const png = await render(L, cardTree(L, input, image));
      cache.set(key, png, png.length, CACHE_TTL_MS);
      return png;
    }).finally(() => rendering.delete(key));
    rendering.set(key, job);
  }
  try {
    return await job;
  } catch {
    noteStopgap();
    return genericOgImage(brand);
  }
}
