/**
 * The share pages' own files, for both designs: the fonts (woff2 for browsers,
 * TTF copies for the preview-image renderer, which can't read woff2), soot's
 * grain tile and The Wired's mark. They live in services/backend/assets/share/
 * (copied from the two landing pages, see the NOTICE there) and are served by
 * routes/shareAssets.ts under one versioned path, so both hosts load them
 * from their own origin.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Bump when a file changes: the path is cached for a year. A new file under
 *  a new name needs no bump. The edge only passes lowercase names. */
export const SHARE_ASSET_VERSION = "v1";
export const SHARE_ASSET_PREFIX = `/_share/${SHARE_ASSET_VERSION}`;

// src/services/share → services/backend/assets/share (dist/services/share alike).
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../assets/share");

export const SHARE_ASSET_FILES: Record<string, { file: string; type: string }> = {
  "fonts/nunito-800.woff2": { file: "fonts/nunito-800.woff2", type: "font/woff2" },
  "fonts/nunito-sans-400.woff2": { file: "fonts/nunito-sans-400.woff2", type: "font/woff2" },
  "fonts/nunito-sans-700.woff2": { file: "fonts/nunito-sans-700.woff2", type: "font/woff2" },
  "fonts/jetbrains-mono.woff2": { file: "fonts/jetbrains-mono.woff2", type: "font/woff2" },
  "img/grain.png": { file: "img/grain.png", type: "image/png" },
  // soot.win's site icons.
  "img/soot-icon-64.png": { file: "img/soot-icon-64.png", type: "image/png" },
  "img/soot-icon-180.png": { file: "img/soot-icon-180.png", type: "image/png" },
  // The Wired's design (wiredHtml.ts).
  "fonts/geist.woff2": { file: "fonts/geist.woff2", type: "font/woff2" },
  "fonts/wired-wordmark.woff2": { file: "fonts/wired-wordmark.woff2", type: "font/woff2" },
  "img/wired-logo.png": { file: "img/wired-logo.png", type: "image/png" },
  "img/wired-icon-180.png": { file: "img/wired-icon-180.png", type: "image/png" },
};

const loaded = new Map<string, Buffer>();

/** A share asset's bytes (read once, kept in memory). */
export function shareAsset(name: string): Buffer {
  let buf = loaded.get(name);
  if (!buf) {
    buf = readFileSync(resolve(ROOT, name));
    loaded.set(name, buf);
  }
  return buf;
}

export const OG_FONTS = {
  title: "fonts/nunito-800.ttf",
  body: "fonts/nunito-sans-400.ttf",
  bold: "fonts/nunito-sans-700.ttf",
  mono: "fonts/jetbrains-mono.ttf",
} as const;

/** The Wired's preview-image fonts. Geist draws every character the soot
 *  fonts do (bar the invisible soft hyphen), so `fontsCover` holds for both. */
export const WIRED_OG_FONTS = {
  body: "fonts/geist-400.ttf",
  bold: "fonts/geist-600.ttf",
  wordmark: "fonts/wired-wordmark.ttf",
} as const;

// ── cmap coverage ───────────────────────────────────────────────────────────
// The fonts are Latin subsets. The preview image is only used for text they
// can draw; anything else falls back to the author's avatar.

function readCmap(font: Buffer): Set<number> {
  const covered = new Set<number>();
  const numTables = font.readUInt16BE(4);
  let cmapOffset = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (font.toString("latin1", rec, rec + 4) === "cmap") cmapOffset = font.readUInt32BE(rec + 8);
  }
  if (cmapOffset < 0) return covered;
  const subtables = font.readUInt16BE(cmapOffset + 2);
  for (let i = 0; i < subtables; i++) {
    const rec = cmapOffset + 4 + i * 8;
    const platform = font.readUInt16BE(rec);
    const encoding = font.readUInt16BE(rec + 2);
    const off = cmapOffset + font.readUInt32BE(rec + 4);
    const format = font.readUInt16BE(off);
    if (format === 4 && platform === 3 && encoding === 1) {
      const segX2 = font.readUInt16BE(off + 6);
      const ends = off + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const end = font.readUInt16BE(ends + s * 2);
        const start = font.readUInt16BE(starts + s * 2);
        const delta = font.readInt16BE(deltas + s * 2);
        const rangeOffset = font.readUInt16BE(ranges + s * 2);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          let glyph: number;
          if (rangeOffset === 0) {
            glyph = (c + delta) & 0xffff;
          } else {
            const at = ranges + s * 2 + rangeOffset + (c - start) * 2;
            glyph = font.readUInt16BE(at);
            if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
          }
          if (glyph !== 0) covered.add(c);
        }
      }
    } else if (format === 12 && platform === 3 && encoding === 10) {
      const groups = font.readUInt32BE(off + 12);
      for (let g = 0; g < groups; g++) {
        const at = off + 16 + g * 12;
        const start = font.readUInt32BE(at);
        const end = font.readUInt32BE(at + 4);
        for (let c = start; c <= end && c - start < 0x10000; c++) covered.add(c);
      }
    }
  }
  return covered;
}

let coverage: Set<number> | null = null;

/** Code points the body font (Nunito Sans 700) can draw. */
function bodyCoverage(): Set<number> {
  if (!coverage) {
    try {
      coverage = readCmap(shareAsset(OG_FONTS.bold));
    } catch {
      coverage = new Set();
    }
  }
  return coverage;
}

/** Can the preview-image fonts draw every character of `text`? */
export function fontsCover(text: string): boolean {
  const cov = bodyCoverage();
  if (cov.size === 0) return false;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x0a || cp === 0x20) continue;
    if (!cov.has(cp)) return false;
  }
  return true;
}

// Emoji, and the joiners and selectors that build them. The preview fonts have
// none of these, and a card without its emoji still reads; a card that falls
// back to a bare avatar does not.
const EMOJI = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\u200d\ufe0e\ufe0f\u20e3]/gu;

/**
 * `text` as the preview cards can draw it: emoji taken out, spaces tidied.
 * Null when nothing is left or the fonts still miss a character (another
 * script, say); the card then leaves the text out.
 */
export function drawable(text: string | null | undefined): string | null {
  if (!text) return null;
  const out = text
    .replace(EMOJI, "")
    // Invisible, and missing from The Wired's card font.
    .replace(/\u00ad/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.!?;:])/g, "$1")
    .replace(/ *\n */g, "\n")
    .trim();
  return out.length > 0 && fontsCover(out) ? out : null;
}
