/**
 * What rendering a cover's variants costs in memory, measured (no DB).
 *
 * A process's peak only ever rises, so these run in a file of their own, in
 * this order: a test that decodes something large first would hide the
 * growth the later ones look for.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { coverVariantPath, ensureCoverVariants } from "../../src/lib/coverVariants.js";
import { sparsePng, withPngChunks, ztxtChunk } from "../helpers/rasters.js";

let blobDir: string;

beforeAll(async () => {
  blobDir = await mkdtemp(join(tmpdir(), "cover-variants-memory-"));
  // The imaging library loaded and its threads started: not what is measured.
  await rendered("f0".repeat(32), await sharp({ create: { width: 64, height: 64, channels: 3, background: "#204060" } }).png().toBuffer());
});

afterAll(async () => {
  await rm(blobDir, { recursive: true, force: true });
});

/** Asks for the variants of `data`; how far the process's peak rose, in MB. */
async function rendered(sha: string, data: Buffer): Promise<{ ok: boolean; grownMb: number }> {
  const src = join(blobDir, sha);
  await writeFile(src, data);
  const peakBefore = process.resourceUsage().maxRSS;
  const ok = await ensureCoverVariants(sha, src, blobDir);
  return { ok, grownMb: (process.resourceUsage().maxRSS - peakBefore) / 1024 };
}

describe("rendering a cover's variants", () => {
  it("draws a PNG without the compressed text it carries, which never reaches the decoder", async () => {
    // 420 KB on disk; a decoder given the file as stored inflates 420 MB of
    // text, and peaked at 3.1 GB doing it.
    const text = ztxtChunk(7 * 1024 * 1024);
    const laden = withPngChunks(await sharp({ create: { width: 64, height: 64, channels: 3, background: "#c04020" } }).png().toBuffer(), Array.from({ length: 60 }, () => text));
    expect(laden.length).toBeLessThan(512 * 1024);
    const sha = "f1".repeat(32);

    const { ok, grownMb } = await rendered(sha, laden);

    expect(ok).toBe(true);
    const { data, info } = await sharp(coverVariantPath(blobDir, sha, 256, "jpeg")).raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([64, 64]);
    expect(data[0]).toBeGreaterThan(150);
    expect(grownMb).toBeLessThan(100);
  });

  it("doesn't open a strip, which a decoder holds far more of than its header says", async () => {
    // 67 million pixels in one row, one bit each: 8 MB by its header, under
    // every other limit, and 600 MB to decode.
    const sha = "f2".repeat(32);
    const { ok, grownMb } = await rendered(sha, sparsePng(8192 * 8192, 1));
    expect(ok).toBe(false);
    await expect(readdir(join(blobDir, "covers", sha))).rejects.toThrow();
    expect(grownMb).toBeLessThan(100);
  });
});
