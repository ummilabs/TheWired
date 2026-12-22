/**
 * Resized cover-art variants. A cover is uploaded as-is (up to 10 MB) and
 * that original stays untouched for export; players draw it in 48 px tiles,
 * a mini-player and a lock screen, so the blob route serves a resized copy on
 * `GET /<sha>?w=<px>` (routes/blossom.ts) — same URL, same `?tk=` gate.
 *
 * Layout, beside the original `<blobDir>/<sha>`:
 *   <blobDir>/covers/<sha>/256.webp   256.jpg   1024.webp   1024.jpg
 *
 * Each width is written as WebP (served when the request's Accept names
 * image/webp) and JPEG (everyone else). Variants are rendered on upload, and
 * lazily for covers that predate them: one serial queue, deduped per sha.
 *
 * The upload is somebody else's file, and what it costs to decode is not its
 * size on disk (lib/rasterGuard.ts). So:
 *
 *  - Only JPEG and PNG are resized, and never from the bytes as stored: the
 *    header walk refuses what it can't place and hands back a copy made of the
 *    parts that draw the picture. No text chunk, second picture or stray
 *    marker reaches the decoder, and neither does a JPEG whose scans start
 *    the picture over or a PNG whose pixel stream runs on past its last row.
 *  - What a decode would hold is worked out from the header first, and a
 *    cover past the limits below is not opened at all.
 *  - The copy is decoded once, to the largest variant, with no colour profile
 *    and under a time limit. Every file written comes from those pixels.
 *  - The stored colour profile never reaches the colour engine. A plain
 *    profile (Display P3, Adobe RGB, a grey gamma) is rebuilt from its few
 *    values and applied to the small picture, so the variants keep the
 *    cover's colours (lib/colourProfile.ts); any other kind is left out, and
 *    the cover is drawn as if it had none. The one conversion left in the
 *    decode is a four-colour JPEG's, to RGB through the library's own
 *    profile: its cost follows the pixel count, which the limits bound.
 *
 * WebP and GIF are not resized. A header walk can't tell what they cost: a
 * lossless WebP of 1024 px square can make its decoder build 65536 sets of
 * tables, 380 MB, from 290 KB, and that count is inside the compressed data.
 * (Animated ones cost more: a 100-byte file a 1.6 GB canvas, many small frames
 * minutes of walking a list.) Such a cover is served as uploaded at every
 * `?w=`, as is any cover the rules here refuse; one that got its variants
 * while these types were still resized keeps them.
 */
import sharp, { type Sharp } from "sharp";
import { mkdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { plainProfile, tagPng } from "./colourProfile.js";
import { nanoid } from "./id.js";
import { decodeBytes, inspectRaster, pixelStreamFits } from "./rasterGuard.js";

export const COVER_WIDTHS = [256, 1024] as const;
export type CoverWidth = (typeof COVER_WIDTHS)[number];
export type CoverFormat = "webp" | "jpeg";

/** Raster types we resize. */
const SOURCE_TYPES = new Set(["image/jpeg", "image/jpg", "image/png"]);
/** Types that were resized once and no longer are. A variant made then is one
 *  of our own files, and is still served. */
const EARLIER_SOURCE_TYPES = new Set(["image/webp", "image/gif"]);

/** The largest cover the upload route takes. A larger file is not read. */
export const MAX_COVER_BYTES = 10 * 1024 * 1024;
/** 8192²: no picture with more pixels is opened. Only one that is cheap for
 *  its size gets this far: a JPEG in one sequential scan, shrunk as it is
 *  read, or a PNG of one or two bytes a pixel. */
export const MAX_INPUT_PIXELS = 8192 * 8192;
/** What decoding one cover may hold, by its header (rasterGuard's
 *  `decodeBytes`, which counts a picture as cropped to a square: never less
 *  than this resize needs). It lets through any JPEG or PNG up to 3000²,
 *  8-bit PNG up to about 5800² with transparency and 6700² without, and a
 *  progressive JPEG up to about 4700² with colour at full size. Measured,
 *  the costliest pictures at this limit (interlaced PNGs of noise) peak 245 MB
 *  over an idle process and take a second; a grey progressive JPEG of 8192²
 *  in 99 scans, all the scan limit allows, takes 0.9 s. One cost no header
 *  shows: empty compressed blocks between a PNG's rows. Each is a few bytes
 *  that an inflater sets up for and gets nothing from, about 0.1 µs a byte, so
 *  a 10 MB cover padded with them takes a second more. */
export const MAX_DECODE_BYTES = 128 * 1024 * 1024;
/** Longer or taller than this is refused. A decoder holds whole rows, so a
 *  strip costs far more than its header says: 33 million pixels in one row
 *  peaked at 2.5 GB, and in one column took 15 s. */
export const MAX_ASPECT = 4;
/** Stops a slow PNG decode or resize. It can't interrupt a JPEG's scans, which
 *  is why rasterGuard counts them and checks their order. */
const DECODE_TIMEOUT_S = 10;
/** Backlog cap for lazy renders; past it a request just gets the original. */
const MAX_PENDING = 200;
/** A source that failed to render is not retried for this long. */
const FAILURE_RETRY_MS = 60 * 60 * 1000;
/** How many failed and how many refused sources are remembered. */
const MAX_REMEMBERED = 1000;

// The libvips operation cache only helps repeated work on the same input,
// which a render-once pipeline never does.
sharp.cache(false);

/** Is this a type variants are rendered from? */
export function isCoverSourceType(mime: string | null | undefined): boolean {
  return mime != null && SOURCE_TYPES.has(mime.toLowerCase());
}

/** May a blob of this type have variants on disk? Anything else (svg, audio, …) ignores `?w=`. */
export function mayHaveCoverVariants(mime: string | null | undefined): boolean {
  return isCoverSourceType(mime) || (mime != null && EARLIER_SOURCE_TYPES.has(mime.toLowerCase()));
}

/** `?w=` → the variant to serve: the smallest width at least as large as the
 *  request (never upscale on the client), else the largest. Null when absent
 *  or not a positive integer — the caller serves the original. */
export function pickCoverWidth(raw: unknown): CoverWidth | null {
  if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw)) return null;
  const w = parseInt(raw, 10);
  if (w <= 0) return null;
  return COVER_WIDTHS.find((c) => c >= w) ?? COVER_WIDTHS[COVER_WIDTHS.length - 1];
}

export function negotiateCoverFormat(accept: string | undefined): CoverFormat {
  return accept && /\bimage\/webp\b/i.test(accept) ? "webp" : "jpeg";
}

export function coverVariantPath(blobDir: string, sha256: string, width: CoverWidth, format: CoverFormat): string {
  return join(blobDir, "covers", sha256, `${width}.${format === "webp" ? "webp" : "jpg"}`);
}

/** Drop every variant of a blob; called wherever the original is deleted. */
export async function removeCoverVariants(blobDir: string, sha256: string): Promise<void> {
  await rm(join(blobDir, "covers", sha256), { recursive: true, force: true }).catch(() => {});
}

async function variantsComplete(blobDir: string, sha256: string): Promise<boolean> {
  for (const width of COVER_WIDTHS) {
    for (const format of ["webp", "jpeg"] as const) {
      try {
        await stat(coverVariantPath(blobDir, sha256, width, format));
      } catch {
        return false;
      }
    }
  }
  return true;
}

/** Write through a temp name so a reader never sees a half-written variant. */
async function writeAtomic(pipeline: Sharp, dest: string): Promise<void> {
  const tmp = `${dest}.tmp_${nanoid(8)}`;
  try {
    await pipeline.toFile(tmp);
    await rename(tmp, dest);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** A cover's pixels, no larger than the largest variant. */
interface CoverPixels {
  data: Buffer;
  raw: { width: number; height: number; channels: 1 | 2 | 3 | 4 };
}

/**
 * The cover at the size of the largest variant, EXIF orientation applied, 8
 * bits a channel, in sRGB. Null for a source we don't resize (not a JPEG or
 * PNG the header walk accepts, or past the limits above). Rejects when the
 * decode fails: damaged, or too slow.
 */
async function coverPixels(srcPath: string): Promise<CoverPixels | null> {
  if ((await stat(srcPath)).size > MAX_COVER_BYTES) return null;
  const info = inspectRaster(await readFile(srcPath));
  if (!info) return null;
  const { width, height } = info;
  const largest = COVER_WIDTHS[COVER_WIDTHS.length - 1];
  if (width * height > MAX_INPUT_PIXELS) return null;
  if (Math.max(width, height) > MAX_ASPECT * Math.min(width, height)) return null;
  if (decodeBytes(info, largest) > MAX_DECODE_BYTES) return null;
  if (!(await pixelStreamFits(info))) return null;
  // The one decode of the uploaded bytes, and no colour profile of the
  // upload's takes part in it. rasterGuard has left the stored one out;
  // `ignoreIcc` is the second lock, should one ever get past it.
  let small = sharp(info.data, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", sequentialRead: true, ignoreIcc: true })
    .autoOrient()
    .resize({ width: largest, height: largest, fit: "inside", withoutEnlargement: true })
    .timeout({ seconds: DECODE_TIMEOUT_S });
  const profile = info.profile && info.colour !== "other" ? plainProfile(info.profile, info.colour) : null;
  if (profile) {
    // The small picture as its numbers are stored, at the depth they are
    // stored in, then read again through the rebuilt profile: the colour
    // engine's work is for a million pixels, whatever the upload had.
    if (info.depth === 16) small = small.toColourspace("rgb16");
    small = sharp(tagPng(await small.png({ compressionLevel: 0 }).toBuffer(), profile));
  }
  const { data, info: out } = await small.raw().toBuffer({ resolveWithObject: true });
  return { data, raw: { width: out.width, height: out.height, channels: out.channels } };
}

/** Writes the variants. False for a source we don't resize; nothing is written for it. */
async function renderCoverVariants(srcPath: string, blobDir: string, sha256: string): Promise<boolean> {
  const cover = await coverPixels(srcPath);
  if (!cover) return false;
  await mkdir(join(blobDir, "covers", sha256), { recursive: true });
  for (const width of COVER_WIDTHS) {
    const resized = sharp(cover.data, { raw: cover.raw }).resize({ width, height: width, fit: "inside", withoutEnlargement: true });
    await Promise.all([
      writeAtomic(resized.clone().webp({ quality: 80 }), coverVariantPath(blobDir, sha256, width, "webp")),
      writeAtomic(
        resized.clone().flatten({ background: "#000000" }).jpeg({ quality: 82, mozjpeg: true }),
        coverVariantPath(blobDir, sha256, width, "jpeg"),
      ),
    ]);
  }
  return true;
}

const inflight = new Map<string, Promise<boolean>>();
const failedAt = new Map<string, number>();
/** Sources the rules above refuse. The same bytes are refused every time, so
 *  one is never read twice by this process. */
const refused = new Set<string>();
let tail: Promise<unknown> = Promise.resolve();

function rememberFailure(sha256: string): void {
  if (failedAt.size >= MAX_REMEMBERED) failedAt.clear();
  failedAt.set(sha256, Date.now());
}

/**
 * Has this blob been found to be one we don't resize? Then nothing is on its
 * way to replace the original, and a sized request for it can be cached like
 * the original. False until something has asked for its variants.
 */
export function isCoverRefused(sha256: string): boolean {
  return refused.has(sha256);
}

/**
 * Render a blob's variants unless they already exist. Serial (one render at a
 * time — libvips already uses every core per image) and deduped: concurrent
 * calls for the same sha share one job. Resolves true when the variants are
 * on disk, false when the source is one we don't resize (`isCoverRefused`
 * then says so), the render failed or did so recently, or the backlog is
 * full. Never rejects.
 */
export function ensureCoverVariants(sha256: string, srcPath: string, blobDir: string): Promise<boolean> {
  const pending = inflight.get(sha256);
  if (pending) return pending;
  if (refused.has(sha256)) return Promise.resolve(false);
  const failed = failedAt.get(sha256);
  if (failed !== undefined && Date.now() - failed < FAILURE_RETRY_MS) return Promise.resolve(false);
  if (inflight.size >= MAX_PENDING) return Promise.resolve(false);

  const job = tail
    .then(async () => {
      if (!(await variantsComplete(blobDir, sha256)) && !(await renderCoverVariants(srcPath, blobDir, sha256))) {
        // Not a fault, so no log line.
        if (refused.size >= MAX_REMEMBERED) refused.clear();
        refused.add(sha256);
        return false;
      }
      failedAt.delete(sha256);
      return true;
    })
    .catch((err: unknown) => {
      console.warn(`[covers] variants for ${sha256} failed:`, (err as Error).message);
      rememberFailure(sha256);
      return false;
    })
    .finally(() => inflight.delete(sha256));
  tail = job;
  inflight.set(sha256, job);
  return job;
}

/** Resolves once every render queued so far has settled (tests, CLI). */
export function coverVariantsIdle(): Promise<void> {
  return tail.then(() => undefined);
}
