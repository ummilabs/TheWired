/**
 * Pictures for the preview cards, read from this server's own Blossom store
 * and never fetched: an avatar, cover or space icon whose URL is one of our
 * blob URLs (`https://<our host>/<sha256>[.ext]`) is on disk already. Anything
 * hosted elsewhere is left out of the card (the card draws the letter avatar
 * or a plain tile instead), so rendering a card never makes a request.
 *
 * Two rules, both because a card is public and anyone can ask for one:
 *
 *  - Only a blob the blob route would serve to anyone is drawn: it has a row,
 *    and the read gate (services/blobReadAccess.ts) calls it public for a
 *    request with no token and no viewer. A private or members-only picture is
 *    left out like a remote one. Naming its URL in a public profile or event
 *    must not publish it.
 *  - The stored bytes never reach the renderer. What a picture costs to draw
 *    is its decoded size, not its file size (a 31 KB PNG can be 16000 px
 *    square, over a gigabyte once decoded), so a picture with too many pixels
 *    is refused from its header, and the rest are re-encoded as a JPEG no
 *    larger than the box the card draws them in.
 */
import sharp from "sharp";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { config } from "../../config.js";
import { db } from "../../db/connection.js";
import { blobs } from "../../db/schema/blobs.js";
import { authorizeBlobRead } from "../blobReadAccess.js";

const BLOB_PATH = /^\/([0-9a-f]{64})(?:\.[a-z0-9]{1,5})?$/;
/** Larger originals are skipped rather than read into memory. */
const MAX_BYTES = 4 * 1024 * 1024;
/** 4096², for a baseline JPEG only: it is shrunk as it is read, so it is never
 *  held at full size. */
export const MAX_INPUT_PIXELS = 4096 * 4096;
/** Everything else is held whole while it is decoded, at up to 8 bytes a pixel
 *  (16-bit RGBA) and more when interlaced: every PNG, and a progressive JPEG. */
export const MAX_WHOLE_PIXELS = 2048 * 2048;
/** The largest box a card may ask for. */
const MAX_BOX = 1024;
/** A decode that takes longer than this is abandoned. */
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

/** Would `GET /<sha>` with no token and no viewer serve this blob, cacheably? */
async function servedToAnyone(sha: string): Promise<boolean> {
  const [row] = await db.select({ sha256: blobs.sha256 }).from(blobs).where(eq(blobs.sha256, sha)).limit(1);
  if (!row) return false;
  const access = await authorizeBlobRead(sha, {});
  // `gated` covers log mode too: the route serves such a read, but never to a
  // shared cache, and a card is one.
  return access.ok && !access.gated;
}

function isJpegOrPng(buf: Buffer): boolean {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  return buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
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

/** `buf` cropped to the box and re-encoded. Rejects on a picture that won't
 *  be decoded: too many pixels, damaged, or too slow. */
async function fitted(buf: Buffer, box: PictureBox): Promise<Buffer> {
  const size = Math.min(MAX_BOX, Math.max(1, Math.round(box.size)));
  const image = sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", sequentialRead: true });
  // Read from the header, before any pixel is decoded.
  const { width = 0, height = 0, format, isProgressive } = await image.metadata();
  const pixels = width * height;
  const limit = format === "jpeg" && !isProgressive ? MAX_INPUT_PIXELS : MAX_WHOLE_PIXELS;
  if (pixels <= 0 || pixels > limit) throw new Error("picture has too many pixels for a card");
  return image
    .autoOrient()
    .resize({ width: size, height: size, fit: "cover", withoutEnlargement: true })
    .flatten({ background: box.background })
    .jpeg({ quality: 88 })
    .timeout({ seconds: DECODE_TIMEOUT_S })
    .toBuffer();
}

/**
 * A data: URI for one of our blob URLs, sized for `box`, or null: not ours,
 * not public, missing, too big (bytes or pixels), or not a JPEG/PNG. Prefers
 * the 1024 px JPEG a music cover gets on upload. Never throws.
 */
export async function localImage(url: string | null | undefined, box: PictureBox): Promise<string | null> {
  const sha = ownBlobSha(url);
  if (!sha) return null;
  try {
    if (!(await servedToAnyone(sha))) return null;
    const dir = resolve(process.cwd(), config.blobDir);
    for (const path of [join(dir, "covers", sha, "1024.jpg"), join(dir, sha)]) {
      const buf = await readCapped(path);
      if (!buf || !isJpegOrPng(buf)) continue;
      try {
        return `data:image/jpeg;base64,${(await fitted(buf, box)).toString("base64")}`;
      } catch {
        // This copy can't be drawn; the other one may be.
      }
    }
  } catch {
    // The gate couldn't be asked: the card goes without the picture.
  }
  return null;
}
