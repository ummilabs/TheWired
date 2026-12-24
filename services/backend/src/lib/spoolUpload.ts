import { createHash } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { nanoid } from "./id.js";

export interface SpooledUpload {
  /** The finished file. The caller moves it into place or deletes it. */
  tempPath: string;
  sha256: string;
  size: number;
}

class OverLimit extends Error {}

/**
 * Write an upload to a temp file in `dir` and hash it on the way. Null when it
 * has more than `maxBytes`; throws when it breaks off or can't be written.
 *
 * In both cases no file stays behind: only a finished upload counts toward its
 * sender's daily quota, so a leftover is disk space anyone could fill for free.
 */
export async function spoolUpload(body: Readable, dir: string, maxBytes: number): Promise<SpooledUpload | null> {
  const tempPath = join(dir, `.tmp_${nanoid(16)}`);
  const hash = createHash("sha256");
  let size = 0;
  try {
    // Opened here and not by the stream, which could still be opening it, and
    // so create it, after the unlink below.
    const file = await open(tempPath, "wx");
    await pipeline(
      // Left open when refused, so that the rest can be read past below.
      body.iterator({ destroyOnReturn: false }),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > maxBytes) throw new OverLimit();
          hash.update(chunk);
          yield chunk;
        }
      },
      file.createWriteStream(),
    );
  } catch (err) {
    await unlink(tempPath).catch(() => {});
    // Node reads past a body nobody asked for, but not past one that was left
    // half way: a client that sends all of it before it looks for an answer
    // would wait for good.
    body.resume();
    if (err instanceof OverLimit) return null;
    throw err;
  }
  return { tempPath, sha256: hash.digest("hex"), size };
}
