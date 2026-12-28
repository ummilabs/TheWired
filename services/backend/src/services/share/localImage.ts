/**
 * Pictures for the preview cards, read from this server's own Blossom store
 * and never fetched: an avatar, cover or space icon whose URL is one of our
 * blob URLs (`https://<our host>/<sha256>[.ext]`) is on disk already. Anything
 * hosted elsewhere is left out of the card (the card draws the letter avatar
 * or a plain tile instead), so rendering a card never makes a request.
 *
 * Two rules, both because a card is public and anyone can ask for one:
 *
 *  - Only a blob the blob route would serve to anyone is drawn: it has a row
 *    and a file, and the read gate (services/blobReadAccess.ts) calls it public
 *    for a request with no token and no viewer. A private or members-only
 *    picture is left out like a remote one. Naming its URL in a public profile
 *    or event must not publish it.
 *  - The stored bytes never reach the renderer, and only what makes the pixels
 *    reaches the decoder (lib/rasterGuard.ts). What a picture costs to draw is
 *    its decoded size, not its file size, so one that would cost too much is
 *    refused from its header, and the rest are re-encoded as a JPEG no larger
 *    than the box the card draws them in. A colour profile is not applied:
 *    the picture is drawn as if it were sRGB.
 */
import sharp from "sharp";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { config } from "../../config.js";
import { db } from "../../db/connection.js";
import { blobs } from "../../db/schema/blobs.js";
import { decodeBytes, inspectRaster, pixelStreamFits } from "../../lib/rasterGuard.js";
import { authorizeBlobRead } from "../blobReadAccess.js";

const BLOB_DIR = resolve(process.cwd(), config.blobDir);
const BLOB_PATH = /^\/([0-9a-f]{64})(?:\.[a-z0-9]{1,5})?$/;
/** Larger originals are skipped rather than read into memory. */
const MAX_BYTES = 4 * 1024 * 1024;
/** 4096²: no picture with more pixels is opened. */
export const MAX_INPUT_PIXELS = 4096 * 4096;
/** What decoding one picture may hold. Under the pixel limit it lets through
 *  every 8-bit PNG and baseline JPEG, a progressive JPEG up to about 3300²
 *  with colour at full size (any, with it halved), and a 16-bit RGBA PNG up
 *  to about 2300². Measured, a decode at this limit peaks 55 to 125 MB over
 *  an idle process, and takes up to a quarter of a second. */
export const MAX_DECODE_BYTES = 64 * 1024 * 1024;
/** Longer or taller than this is refused: a card shows a square, and a
 *  decoder's memory grows with the width of a row. */
export const MAX_ASPECT = 4;
/** The largest box a card may ask for. */
const MAX_BOX = 1024;
/** Stops a slow PNG decode or resize. It can't interrupt a JPEG's scans, which
 *  is why rasterGuard counts them. */
const DECODE_TIMEOUT_S = 5;

/** The box a card draws a picture in. */
export interface PictureBox {
  /** Side of the square, in px. */
  size: number;
  /** What shows through a transparent picture: the card's own colour. */
  background: string;
}

/** The sha256 of one of our own blob URLs, or null. */
export function ownBlobSha(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (!config.blossomServerNames.includes(u.hostname.toLowerCase())) return null;
  return BLOB_PATH.exec(u.pathname)?.[1] ?? null;
}

/** Would `GET /<sha>` with no token and no viewer serve this blob, cacheably?
 *  Rejects when the database can't be asked. */
async function servedToAnyone(sha: string): Promise<boolean> {
  const [row] = await db.select({ sha256: blobs.sha256 }).from(blobs).where(eq(blobs.sha256, sha)).limit(1);
  if (!row) return false;
  const access = await authorizeBlobRead(sha, {});
  // `gated` covers log mode too: the route serves such a read, but never to a
  // shared cache, and a card is one.
  if (!access.ok || access.gated) return false;
  // The route answers 404 without the original, whatever variants are left.
  return stat(join(BLOB_DIR, sha)).then((s) => s.isFile(), () => false);
}

async function readCapped(path: string): Promise<Buffer | null> {
  try {
    const s = await stat(path);
    if (!s.isFile() || s.size > MAX_BYTES) return null;
    return await readFile(path);
  } catch {
    return null;
  }
}

/** `buf` cropped to the box and re-encoded, or null for a picture that isn't
 *  a JPEG or PNG or would cost too much to decode. Rejects when the decode
 *  fails: damaged, or too slow. */
async function fitted(buf: Buffer, box: PictureBox): Promise<Buffer | null> {
  const size = Math.min(MAX_BOX, Math.max(1, Math.round(box.size)));
  const info = inspectRaster(buf);
  if (!info) return null;
  const { width, height } = info;
  if (width * height > MAX_INPUT_PIXELS) return null;
  if (Math.max(width, height) > MAX_ASPECT * Math.min(width, height)) return null;
  if (decodeBytes(info, size) > MAX_DECODE_BYTES) return null;
  if (!(await pixelStreamFits(info))) return null;
  // rasterGuard has left the colour profile out. `ignoreIcc` is the second
  // lock: should one ever get past it, the colour engine still isn't run.
  return sharp(info.data, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", sequentialRead: true, ignoreIcc: true })
    .autoOrient()
    .resize({ width: size, height: size, fit: "cover", withoutEnlargement: true })
    .flatten({ background: box.background })
    // Full-resolution chroma: at these sizes 4:2:0 smears a logo's edges.
    .jpeg({ quality: 88, chromaSubsampling: "4:4:4" })
    .timeout({ seconds: DECODE_TIMEOUT_S })
    .toBuffer();
}

/**
 * The sha256 of the picture `url` names, if it is one of our own blobs and the
 * blob route would serve it to anyone; otherwise null. Rejects when the
 * database can't be asked.
 */
export async function publicPicture(url: string | null | undefined): Promise<string | null> {
  const sha = ownBlobSha(url);
  return sha && (await servedToAnyone(sha)) ? sha : null;
}

/**
 * The blob `sha` as a data: URI sized for `box`, or null: missing, too big
 * (bytes or pixels), or not a JPEG/PNG. Prefers the 1024 px JPEG a music cover
 * gets on upload. Draws whatever it is given, so only a sha that
 * `publicPicture` has just answered belongs here.
 */
export async function drawPicture(sha: string, box: PictureBox): Promise<string | null> {
  for (const path of [join(BLOB_DIR, "covers", sha, "1024.jpg"), join(BLOB_DIR, sha)]) {
    const buf = await readCapped(path);
    if (!buf) continue;
    // A copy that fails to decode is skipped; the other one may be drawn.
    const out = await fitted(buf, box).catch(() => null);
    if (out) return `data:image/jpeg;base64,${out.toString("base64")}`;
  }
  return null;
}
