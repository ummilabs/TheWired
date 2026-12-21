/**
 * Pictures for the preview cards, read from this server's own Blossom store
 * and never fetched: an avatar, cover or space icon whose URL is one of our
 * blob URLs (`https://<our host>/<sha256>[.ext]`) is on disk already. Anything
 * hosted elsewhere is left out of the card (the card draws the letter avatar
 * or a plain tile instead), so rendering a card never makes a request.
 */
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { config } from "../../config.js";

const BLOB_PATH = /^\/([0-9a-f]{64})(?:\.[a-z0-9]{1,5})?$/;
/** Larger originals are skipped: resvg would spend too long on them. */
const MAX_BYTES = 4 * 1024 * 1024;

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

function mimeOf(buf: Buffer): string | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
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

/**
 * A data: URI for one of our blob URLs, or null (not ours, missing, too big,
 * or not a JPEG/PNG). Prefers the 1024 px JPEG a music cover gets on upload.
 */
export async function localImage(url: string | null | undefined): Promise<string | null> {
  const sha = ownBlobSha(url);
  if (!sha) return null;
  const dir = resolve(process.cwd(), config.blobDir);
  for (const path of [join(dir, "covers", sha, "1024.jpg"), join(dir, sha)]) {
    const buf = await readCapped(path);
    const mime = buf ? mimeOf(buf) : null;
    if (buf && mime) return `data:${mime};base64,${buf.toString("base64")}`;
  }
  return null;
}
