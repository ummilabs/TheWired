/**
 * The cover render's second lock on colour profiles (no DB).
 *
 * lib/rasterGuard.ts keeps a stored profile out of the bytes the decoder
 * gets. Should it ever fail to, the render still tells the decoder to take no
 * profile from the upload: the only profile the colour engine is given is one
 * built here, on the small picture. Here the guard is made to fail on
 * purpose: it hands on the file as stored.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { coverVariantPath, ensureCoverVariants } from "../../src/lib/coverVariants.js";
import { displayP3Tags, iccGreyLut, iccProfile, iccpChunk, withPngChunks } from "../helpers/rasters.js";

/** What the failing guard says the file's profile was. */
const reported = vi.hoisted(() => ({ profile: null as Buffer | null }));

vi.mock("../../src/lib/rasterGuard.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/lib/rasterGuard.js")>();
  return {
    ...real,
    inspectRaster: (buf: Buffer) => {
      const info = real.inspectRaster(buf);
      return info && { ...info, data: buf, profile: reported.profile };
    },
  };
});

let blobDir: string;

beforeAll(async () => {
  blobDir = await mkdtemp(join(tmpdir(), "cover-variants-lock-"));
});

afterAll(async () => {
  await rm(blobDir, { recursive: true, force: true });
});

describe("a stored profile that reaches the decoder", () => {
  const stored: [number, number, number] = [234, 51, 35];
  let laden: Buffer;

  beforeAll(async () => {
    const plain = await sharp({ create: { width: 300, height: 300, channels: 3, background: { r: stored[0], g: stored[1], b: stored[2] } } }).png().toBuffer();
    // Read through this profile, every pixel is the same grey.
    laden = withPngChunks(plain, [iccpChunk(iccProfile([["A2B0", iccGreyLut()]]))]);
    expect([...(await sharp(laden).raw().toBuffer()).subarray(0, 3)]).toEqual([117, 117, 117]);
  });

  async function drawn(sha: string): Promise<number[]> {
    await writeFile(join(blobDir, sha), laden);
    expect(await ensureCoverVariants(sha, join(blobDir, sha), blobDir)).toBe(true);
    return [...(await sharp(coverVariantPath(blobDir, sha, 256, "webp")).raw().toBuffer()).subarray(0, 3)];
  }
  const off = (pixel: number[], want: number[]) => Math.max(...want.map((value, i) => Math.abs(value - pixel[i])));

  it("is not run: the cover is drawn as its numbers are stored", async () => {
    reported.profile = null;
    expect(off(await drawn("e1".repeat(32)), stored)).toBeLessThanOrEqual(10);
  });

  it("is not run beside a profile built here either: the cover is read through that one alone", async () => {
    // The guard reports a Display P3 profile, in which the stored numbers are red.
    reported.profile = iccProfile(displayP3Tags());
    expect(off(await drawn("e2".repeat(32)), [255, 0, 0])).toBeLessThanOrEqual(10);
  });
});
