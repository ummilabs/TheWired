/**
 * The 1200×630 preview image (`/og/<entity>.png`) for text-only notes and
 * image-less articles, so iMessage and X show the words instead of a bare
 * avatar. The bone card from the share-page design: the text in Nunito Sans
 * 700, the author row, the wordmark, and the lurker peeking over the top edge.
 *
 * Rendered with satori (layout → SVG, glyphs as paths) and resvg (SVG → PNG)
 * from the TTF copies of the soot fonts. No remote fetches: the avatar is the
 * letter circle, never the author's picture URL.
 */
import satori from "satori";
import { renderAsync } from "@resvg/resvg-js";
import { OG_FONTS, fontsCover, shareAsset } from "./assets.js";
import type { Page } from "./model.js";

const W = 1200;
const H = 630;
const BONE = "#f4f1ea";
const SOOT = "#0f0e0d";
const MUTED = "#6b6862";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

type Node = { type: string; props: Record<string, unknown> & { style?: Record<string, unknown>; children?: unknown } };

function el(type: string, style: Record<string, unknown>, children?: unknown): Node {
  return { type, props: { style, ...(children === undefined ? {} : { children }) } };
}

let fonts: Parameters<typeof satori>[1]["fonts"] | null = null;
function loadFonts() {
  if (!fonts) {
    fonts = [
      { name: "Nunito", data: shareAsset(OG_FONTS.title), weight: 800, style: "normal" },
      { name: "Nunito Sans", data: shareAsset(OG_FONTS.body), weight: 400, style: "normal" },
      { name: "Nunito Sans", data: shareAsset(OG_FONTS.bold), weight: 700, style: "normal" },
      { name: "JetBrains Mono", data: shareAsset(OG_FONTS.mono), weight: 400, style: "normal" },
    ];
  }
  return fonts;
}

let grainUrl: string | null = null;
function grain(): string {
  if (!grainUrl) grainUrl = `data:image/png;base64,${shareAsset("img/grain.png").toString("base64")}`;
  return grainUrl;
}

/** Two eyes, 220×100, pupils down-left, overlapping the top edge. */
function eyes(): Node {
  const circle = (left: number, top: number, size: number, color: string) =>
    el("div", { position: "absolute", left, top, width: size, height: size, borderRadius: size / 2, backgroundColor: color });
  return el("div", { position: "absolute", top: -46, left: W - 72 - 220, width: 220, height: 100, display: "flex" }, [
    circle(5, 5, 90, SOOT),
    circle(17, 47, 36, BONE),
    circle(125, 5, 90, SOOT),
    circle(137, 47, 36, BONE),
  ]);
}

function wordmark(size: number): Node {
  return el(
    "span",
    { fontFamily: "Nunito", fontWeight: 800, fontSize: size, lineHeight: 1, letterSpacing: "-0.02em", color: SOOT },
    "soot",
  );
}

/** The bone card. satori sizes boxes content-box, so the padding is an inner
 *  box placed absolutely instead of padding on the frame. */
function frame(children: Node[]): Node {
  return el(
    "div",
    {
      position: "relative",
      width: W,
      height: H,
      backgroundColor: BONE,
      color: SOOT,
      fontFamily: "Nunito Sans",
      display: "flex",
      overflow: "hidden",
    },
    [
      el(
        "div",
        { position: "absolute", left: 80, top: 72, width: W - 160, height: H - 72 - 64, display: "flex", flexDirection: "column" },
        children,
      ),
      el("div", {
        position: "absolute",
        left: 0,
        top: 0,
        width: W,
        height: H,
        backgroundImage: `url(${grain()})`,
        backgroundRepeat: "repeat",
        backgroundSize: "128px 128px",
        opacity: 0.035,
      }),
      eyes(),
    ],
  );
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function dayOf(sec: number): string {
  const d = new Date(sec * 1000);
  const year = d.getUTCFullYear() === new Date().getUTCFullYear() ? "" : ` ${d.getUTCFullYear()}`;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${year}`;
}

interface CardInput {
  label: string;
  text: string;
  titleFont: boolean;
  name: string;
  domain: string | null;
  initial: string;
  color: string;
}

function cardTree(c: CardInput): Node {
  const size = c.titleFont ? 54 : 46;
  return frame([
    el("span", { fontFamily: "JetBrains Mono", fontSize: 22, color: MUTED }, c.label),
    el(
      "div",
      {
        display: "block",
        marginTop: 28,
        maxWidth: 980,
        maxHeight: Math.round(size * 1.24 * 4),
        overflow: "hidden",
        fontFamily: c.titleFont ? "Nunito" : "Nunito Sans",
        fontWeight: c.titleFont ? 800 : 700,
        fontSize: size,
        lineHeight: 1.24,
        letterSpacing: c.titleFont ? "-0.015em" : "-0.01em",
        lineClamp: 4,
      },
      c.text,
    ),
    el("div", { marginTop: "auto", display: "flex", alignItems: "center", gap: 18 }, [
      el(
        "div",
        {
          width: 64,
          height: 64,
          borderRadius: 32,
          backgroundColor: c.color,
          color: BONE,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontFamily: "Nunito",
          fontWeight: 800,
          fontSize: 28,
          flexShrink: 0,
        },
        c.initial,
      ),
      el("div", { display: "flex", flexDirection: "column", flexGrow: 1, gap: 2 }, [
        el("span", { fontWeight: 700, fontSize: 28, lineHeight: 1.2 }, clip(c.name, 40)),
        ...(c.domain ? [el("span", { fontFamily: "JetBrains Mono", fontSize: 20, color: MUTED }, clip(c.domain, 48))] : []),
      ]),
      wordmark(56),
    ]),
  ]);
}

function genericTree(): Node {
  return frame([
    el("span", { fontFamily: "JetBrains Mono", fontSize: 22, color: MUTED }, "soot.win"),
    el("div", { marginTop: "auto", display: "flex", justifyContent: "flex-end" }, [wordmark(120)]),
  ]);
}

async function render(tree: Node): Promise<Buffer> {
  const svg = await satori(tree as unknown as Parameters<typeof satori>[0], { width: W, height: H, fonts: loadFonts() });
  // Rasterised off the event loop (libuv's thread pool); satori's layout above
  // still runs on it, which the concurrency cap and the rate limit bound.
  const image = await renderAsync(svg, { fitTo: { mode: "width", value: W }, font: { loadSystemFonts: false } });
  return Buffer.from(image.asPng());
}

// ── Cache and concurrency ───────────────────────────────────────────────────

const CACHE_MAX = 200;
const cache = new Map<string, Buffer>();
let generic: Promise<Buffer> | null = null;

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

/** The generic card: every denial and every page without a text card. */
export function genericOgImage(): Promise<Buffer> {
  if (!generic) {
    generic = withSlot(() => render(genericTree())).catch((err) => {
      generic = null;
      throw err;
    });
  }
  return generic;
}

function inputFor(page: Page): CardInput | null {
  if (page.type === "note" && page.ogText) {
    return {
      label: `${page.replyTo ? "reply" : "note"} · ${dayOf(page.createdAt)}`,
      text: clip(page.ogText, 180),
      titleFont: false,
      name: page.author.name,
      domain: page.author.nip05Domain,
      initial: page.author.initial,
      color: page.author.color,
    };
  }
  if (page.type === "article" && !page.image && fontsCover(page.title) && fontsCover(page.author.name)) {
    return {
      label: `article · ${dayOf(page.publishedAt)}`,
      text: clip(page.title, 120),
      titleFont: true,
      name: page.author.name,
      domain: page.author.nip05Domain,
      initial: page.author.initial,
      color: page.author.color,
    };
  }
  return null;
}

/** The PNG for a page: its text card when it has one, else the generic card. */
export async function renderOgImage(page: Page): Promise<Buffer> {
  const input = inputFor(page);
  if (!input) return genericOgImage();
  const key = JSON.stringify(input);
  const hit = cache.get(key);
  if (hit) return hit;
  try {
    const png = await withSlot(() => render(cardTree(input)));
    cache.set(key, png);
    while (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return png;
  } catch {
    return genericOgImage();
  }
}
