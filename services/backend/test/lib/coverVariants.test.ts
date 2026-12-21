/**
 * Cover variant rules (no DB): which width a `?w=` maps to, which format an
 * Accept header gets, the render queue (sizes, dedupe, failure backoff), and
 * what the render does with somebody else's file: which covers it resizes,
 * which it leaves alone, and what becomes of their colours.
 *
 * What a render costs in memory is measured in coverVariantsMemory.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp, { type Color } from "sharp";
import {
  MAX_ASPECT,
  MAX_COVER_BYTES,
  MAX_DECODE_BYTES,
  MAX_INPUT_PIXELS,
  type CoverFormat,
  type CoverWidth,
  coverVariantPath,
  coverVariantsIdle,
  ensureCoverVariants,
  isCoverRefused,
  isCoverSourceType,
  mayHaveCoverVariants,
  negotiateCoverFormat,
  pickCoverWidth,
  removeCoverVariants,
} from "../../src/lib/coverVariants.js";
import { decodeBytes, inspectRaster } from "../../src/lib/rasterGuard.js";
import {
  displayP3Tags,
  greyPng,
  iccCurve,
  iccGreyLut,
  iccProfile,
  iccXyz,
  iccpChunk,
  jpegProfileSegment,
  jpegSegment,
  jpegWithScans,
  pngChunk,
  sparsePng,
  withJpegSegments,
  withPngChunks,
} from "../helpers/rasters.js";

let blobDir: string;

beforeAll(async () => {
  blobDir = await mkdtemp(join(tmpdir(), "cover-variants-"));
});

afterAll(async () => {
  await rm(blobDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#3a6ea5" } }).png().toBuffer();

const flat = (width: number, height: number, background: Color = "#c04020", channels: 3 | 4 = 3) =>
  sharp({ create: { width, height, channels, background } });

async function seed(name: string, data: Buffer): Promise<string> {
  const path = join(blobDir, name);
  await writeFile(path, data);
  return path;
}

let seeded = 0;

/** Stores `data` as a blob nobody has asked about yet and asks for its variants. */
async function render(data: Buffer): Promise<{ sha: string; ok: boolean }> {
  seeded += 1;
  const sha = seeded.toString(16).padStart(64, "c");
  const ok = await ensureCoverVariants(sha, await seed(sha, data), blobDir);
  await coverVariantsIdle();
  return { sha, ok };
}

const written = (sha: string) => readdir(join(blobDir, "covers", sha)).then((files) => files.sort(), () => null);

/** The middle pixel of a variant, and what the file says about itself. */
async function variant(sha: string, width: CoverWidth, format: CoverFormat) {
  const file = sharp(coverVariantPath(blobDir, sha, width, format));
  const meta = await file.metadata();
  const { data, info } = await file.raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  return { meta, pixel: [...data.subarray(at, at + info.channels)] };
}

/** Every variant's middle pixel is within a few steps of `rgb` (the encoders
 *  are lossy), and no variant carries a profile of its own. */
async function expectColour(sha: string, rgb: [number, number, number]): Promise<void> {
  for (const width of [256, 1024] as const) {
    for (const format of ["webp", "jpeg"] as const) {
      const { meta, pixel } = await variant(sha, width, format);
      const off = Math.max(...rgb.map((value, i) => Math.abs(value - pixel[i])));
      expect(off, `${width}.${format} is ${pixel.join(",")}`).toBeLessThanOrEqual(10);
      expect(meta.icc, `${width}.${format}`).toBeUndefined();
    }
  }
}

/** `jpeg` made exactly `size` bytes long with comments, which change nothing in it. */
function paddedJpeg(jpeg: Buffer, size: number): Buffer {
  const comments: Buffer[] = [];
  for (let left = size - jpeg.length; left > 0; ) {
    // A segment is 4 to 65537 bytes; never leave less than one behind.
    const take = left > 65537 && left < 65541 ? left - 4 : Math.min(left, 65537);
    comments.push(jpegSegment(0xfe, Buffer.alloc(take - 4)));
    left -= take;
  }
  return withJpegSegments(jpeg, comments);
}

describe("pickCoverWidth", () => {
  it("maps a request to the smallest variant at least that wide, else the largest", () => {
    expect(pickCoverWidth("256")).toBe(256);
    expect(pickCoverWidth("48")).toBe(256);
    expect(pickCoverWidth("300")).toBe(1024);
    expect(pickCoverWidth("1024")).toBe(1024);
    expect(pickCoverWidth("4096")).toBe(1024);
  });

  it("serves the original for an absent, zero, non-numeric or repeated w", () => {
    for (const raw of [undefined, "", "0", "abc", "-5", "1.5", "256px", ["256", "1024"]]) {
      expect(pickCoverWidth(raw)).toBeNull();
    }
  });
});

describe("negotiateCoverFormat / isCoverSourceType", () => {
  it("WebP only when the client names it; JPEG for wildcards and no header", () => {
    expect(negotiateCoverFormat("image/avif,image/webp,image/apng,*/*;q=0.8")).toBe("webp");
    expect(negotiateCoverFormat("image/*,*/*;q=0.8")).toBe("jpeg");
    expect(negotiateCoverFormat(undefined)).toBe("jpeg");
  });

  it("resizes JPEG and PNG only", () => {
    expect(isCoverSourceType("image/jpeg")).toBe(true);
    expect(isCoverSourceType("image/PNG")).toBe(true);
    for (const other of ["image/webp", "image/GIF", "image/svg+xml", "audio/mpeg", null, undefined]) {
      expect(isCoverSourceType(other), String(other)).toBe(false);
    }
  });

  it("still looks for the variants of a WebP or GIF, made when those were resized", () => {
    for (const type of ["image/jpeg", "image/png", "image/WEBP", "image/gif"]) {
      expect(mayHaveCoverVariants(type), type).toBe(true);
    }
    for (const other of ["image/svg+xml", "image/avif", "audio/mpeg", null, undefined]) {
      expect(mayHaveCoverVariants(other), String(other)).toBe(false);
    }
  });
});

describe("ensureCoverVariants", () => {
  it("writes 256 and 1024 px in WebP and JPEG, keeping the aspect ratio", async () => {
    const sha = "a1".repeat(32);
    const src = await seed(sha, await png(2000, 1500));
    expect(await ensureCoverVariants(sha, src, blobDir)).toBe(true);

    const files = (await readdir(join(blobDir, "covers", sha))).sort();
    expect(files).toEqual(["1024.jpg", "1024.webp", "256.jpg", "256.webp"]);
    const big = await sharp(coverVariantPath(blobDir, sha, 1024, "webp")).metadata();
    expect([big.format, big.width, big.height]).toEqual(["webp", 1024, 768]);
    const small = await sharp(coverVariantPath(blobDir, sha, 256, "jpeg")).metadata();
    expect([small.format, small.width, small.height]).toEqual(["jpeg", 256, 192]);
  });

  it("never upscales a small source", async () => {
    const sha = "a2".repeat(32);
    const src = await seed(sha, await png(120, 120));
    await ensureCoverVariants(sha, src, blobDir);
    const meta = await sharp(coverVariantPath(blobDir, sha, 1024, "jpeg")).metadata();
    expect([meta.width, meta.height]).toEqual([120, 120]);
  });

  it("shares one job between concurrent callers for the same sha", async () => {
    const sha = "a3".repeat(32);
    const src = await seed(sha, await png(800, 800));
    const first = ensureCoverVariants(sha, src, blobDir);
    expect(ensureCoverVariants(sha, src, blobDir)).toBe(first);
    expect(await first).toBe(true);
  });

  it("a source that is no picture resolves false, is known as refused, and is not read again", async () => {
    const sha = "a4".repeat(32);
    const src = await seed(sha, Buffer.from("not an image"));
    expect(isCoverRefused(sha)).toBe(false);
    expect(await ensureCoverVariants(sha, src, blobDir)).toBe(false);
    expect(isCoverRefused(sha)).toBe(true);
    // The same bytes are refused every time: the file isn't opened for the answer.
    await writeFile(src, await png(300, 300));
    expect(await ensureCoverVariants(sha, src, blobDir)).toBe(false);
    await coverVariantsIdle();
    expect(await written(sha)).toBeNull();
  });

  it("a picture damaged past its header is a failed render: logged once, nothing left behind, not retried right away", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const whole = sparsePng(64, 64);
    const header = whole.subarray(0, 8 + 25);
    const damaged = Buffer.concat([header, pngChunk("IDAT", Buffer.from("these are not the pixels")), pngChunk("IEND")]);
    expect(inspectRaster(damaged)).not.toBeNull();

    const { sha, ok } = await render(damaged);
    expect(ok).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(sha);
    expect(await written(sha)).toBeNull();
    expect(await ensureCoverVariants(sha, join(blobDir, sha), blobDir)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    // A failure, not a refusal: it is tried again later.
    expect(isCoverRefused(sha)).toBe(false);
  });

  it("removeCoverVariants drops the whole variant directory", async () => {
    const sha = "a5".repeat(32);
    const src = await seed(sha, await png(400, 400));
    await ensureCoverVariants(sha, src, blobDir);
    await removeCoverVariants(blobDir, sha);
    await expect(readdir(join(blobDir, "covers", sha))).rejects.toThrow();
  });
});

describe("the covers that get variants", () => {
  it("a JPEG: sequential or progressive, colour, grey or CMYK", async () => {
    const sources: Array<[Buffer, colour: boolean]> = [
      [await flat(1600, 1200).jpeg().toBuffer(), true],
      [await flat(1600, 1200).jpeg({ progressive: true }).toBuffer(), true],
      [await flat(1600, 1200).toColourspace("b-w").jpeg().toBuffer(), false],
      [await flat(1600, 1200).toColourspace("cmyk").jpeg().toBuffer(), true],
    ];
    for (const [source, colour] of sources) {
      const { sha, ok } = await render(source);
      expect(ok).toBe(true);
      expect(await written(sha)).toEqual(["1024.jpg", "1024.webp", "256.jpg", "256.webp"]);
      const big = await variant(sha, 1024, "jpeg");
      expect([big.meta.format, big.meta.width, big.meta.height, big.meta.space]).toEqual(["jpeg", 1024, 768, "srgb"]);
      const small = await variant(sha, 256, "webp");
      expect([small.meta.format, small.meta.width, small.meta.height]).toEqual(["webp", 256, 192]);
      // Still the cover: more red than blue in whatever space it was stored, or its grey.
      expect(small.pixel[0] - small.pixel[2] > 60).toBe(colour);
    }
  });

  it("a PNG of any kind: palette, 16-bit, grey with transparency, interlaced", async () => {
    const sources = [
      await flat(600, 600).png({ palette: true }).toBuffer(),
      await flat(600, 600, "#c04020", 4).toColourspace("rgb16").png().toBuffer(),
      await flat(600, 600, "#808080", 4).toColourspace("b-w").png().toBuffer(),
      await flat(600, 600).png({ progressive: true }).toBuffer(),
    ];
    for (const source of sources) {
      const { sha, ok } = await render(source);
      expect(ok).toBe(true);
      const small = await variant(sha, 256, "jpeg");
      expect([small.meta.width, small.meta.height, small.meta.depth]).toEqual([256, 256, "uchar"]);
    }
  });

  it("keeps transparency in the WebP and puts black behind it in the JPEG", async () => {
    const { sha } = await render(await flat(400, 400, { r: 255, g: 255, b: 255, alpha: 0 }, 4).png().toBuffer());
    const webp = await variant(sha, 256, "webp");
    expect(webp.meta.hasAlpha).toBe(true);
    expect(webp.pixel[3]).toBe(0);
    expect((await variant(sha, 256, "jpeg")).pixel).toEqual([0, 0, 0]);
  });

  it("is turned the way its EXIF orientation says, and its variants carry no metadata", async () => {
    const { sha, ok } = await render(await flat(2000, 1000).withMetadata({ orientation: 6 }).jpeg().toBuffer());
    expect(ok).toBe(true);
    for (const format of ["webp", "jpeg"] as const) {
      const { meta } = await variant(sha, 1024, format);
      expect([meta.width, meta.height]).toEqual([512, 1024]);
      expect([meta.orientation, meta.exif, meta.icc, meta.xmp]).toEqual([undefined, undefined, undefined, undefined]);
    }
  });
});

describe("the covers that get none", () => {
  /** Refused, quietly: nothing drawn, nothing written, nothing logged. */
  async function expectRefused(data: Buffer, name: string): Promise<void> {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sha, ok } = await render(data);
    expect(ok, name).toBe(false);
    expect(isCoverRefused(sha), name).toBe(true);
    expect(await written(sha), name).toBeNull();
    expect(warn, name).not.toHaveBeenCalled();
    warn.mockRestore();
  }

  it("a WebP, a GIF, or anything else that isn't a JPEG or PNG", async () => {
    await expectRefused(await flat(600, 600).webp().toBuffer(), "webp");
    await expectRefused(await flat(600, 600).webp({ lossless: true }).toBuffer(), "lossless webp");
    await expectRefused(await flat(600, 600).gif().toBuffer(), "gif");
    await expectRefused(await flat(600, 600).tiff().toBuffer(), "tiff");
    await expectRefused(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"/>'), "svg");
  });

  it("a file larger than an upload can be", async () => {
    const jpeg = await flat(600, 600).jpeg().toBuffer();
    const atLimit = paddedJpeg(jpeg, MAX_COVER_BYTES);
    const past = paddedJpeg(jpeg, MAX_COVER_BYTES + 1);
    expect([atLimit.length, past.length]).toEqual([MAX_COVER_BYTES, MAX_COVER_BYTES + 1]);
    // The padding is comments: the header walk accepts both files.
    expect(inspectRaster(past)).not.toBeNull();

    expect((await render(atLimit)).ok).toBe(true);
    await expectRefused(past, "one byte past");
  });

  it("a picture of more pixels than the limit, however little each costs", async () => {
    // One bit a pixel: 8 MB to hold, far under the decode limit.
    const atLimit = sparsePng(8192, 8192);
    const past = sparsePng(8192, 8193);
    expect(8192 * 8192).toBe(MAX_INPUT_PIXELS);
    expect(decodeBytes(inspectRaster(past)!, 1024)).toBeLessThan(MAX_DECODE_BYTES);

    expect((await render(atLimit)).ok).toBe(true);
    await expectRefused(past, "one row past");
  });

  it("a strip: longer or taller than four times its other side", async () => {
    expect(MAX_ASPECT).toBe(4);
    expect((await render(sparsePng(4096, 1024))).ok).toBe(true);
    expect((await render(sparsePng(1024, 4096))).ok).toBe(true);
    await expectRefused(sparsePng(4097, 1024), "wide");
    await expectRefused(sparsePng(1024, 4097), "tall");
    await expectRefused(sparsePng(40_000, 1), "one row");
  });

  it("a picture a decoder would hold more of than the limit, by its header", async () => {
    // A progressive JPEG is held whole, two bytes a sample; the files are 400 KB.
    const full = { progressive: true, chromaSubsampling: "4:4:4" };
    const atLimit = await flat(4729, 4729).jpeg(full).toBuffer();
    const past = await flat(4730, 4730).jpeg(full).toBuffer();
    expect(decodeBytes(inspectRaster(atLimit)!, 1024)).toBeLessThanOrEqual(MAX_DECODE_BYTES);
    expect(decodeBytes(inspectRaster(past)!, 1024)).toBeGreaterThan(MAX_DECODE_BYTES);
    expect(past.length).toBeLessThan(1024 * 1024);

    expect((await render(atLimit)).ok).toBe(true);
    await expectRefused(past, "one pixel a side past");
    // The same picture in one sequential scan is shrunk as it is read, and is fine.
    expect((await render(await flat(4730, 4730).jpeg().toBuffer())).ok).toBe(true);
  });
});

describe("the covers that get none, though a decoder would draw them at length", () => {
  async function expectRefused(data: Buffer, name: string): Promise<void> {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sha, ok } = await render(data);
    expect(ok, name).toBe(false);
    expect(isCoverRefused(sha), name).toBe(true);
    expect(await written(sha), name).toBeNull();
    expect(warn, name).not.toHaveBeenCalled();
    warn.mockRestore();
  }

  it("a JPEG whose scans start the picture over", async () => {
    const progressive = await flat(600, 600).toColourspace("b-w").jpeg({ progressive: true }).toBuffer();
    expect((await render(progressive)).ok).toBe(true);
    // Every coefficient down to its last bit, then from the top again.
    const down = Array.from({ length: 13 }, (_, i) => ({ components: [0], first: 1, last: 63, high: 13 - i, low: 12 - i }));
    const cycle = [{ components: [0], first: 1, last: 63, high: 0, low: 13 }, ...down];
    await expectRefused(jpegWithScans(progressive, [{ components: [0], first: 0, last: 0, high: 0, low: 0 }, ...cycle, ...cycle]), "two cycles");
  });

  it("a PNG whose pixel stream runs on after its last row", async () => {
    // 600 rows of a filter byte and 600 samples, all zero: a black square.
    const rows = 600 * 601;
    const exact = greyPng(600, 600, Buffer.alloc(rows));
    const long = greyPng(600, 600, Buffer.alloc(rows + 8 * 1024 * 1024));
    // Nine kilobytes: nothing the header walk can object to.
    expect(long.length).toBeLessThan(16 * 1024);
    expect(inspectRaster(long)).not.toBeNull();
    // A decoder draws it, after inflating the rest of the stream to throw it away.
    await expect(sharp(long, { failOn: "error" }).raw().toBuffer()).resolves.toHaveLength(600 * 600 * 3);

    expect((await render(exact)).ok).toBe(true);
    await expectRefused(long, "eight megabytes past the rows");
    await expectRefused(greyPng(600, 600, Buffer.alloc(rows + 1)), "one byte past the rows");
  });
});

describe("a cover's colours", () => {
  const RED: [number, number, number] = [255, 0, 0];
  /** sRGB red as Display P3 stores it. Drawn without its profile it is this orange. */
  const RED_IN_P3: [number, number, number] = [234, 51, 35];
  const p3 = iccProfile(displayP3Tags());
  const storedAsP3 = () => flat(300, 300, { r: RED_IN_P3[0], g: RED_IN_P3[1], b: RED_IN_P3[2] });

  it("are the stored numbers when it has no profile", async () => {
    await expectColour((await render(await storedAsP3().png().toBuffer())).sha, RED_IN_P3);
    await expectColour((await render(await storedAsP3().jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer())).sha, RED_IN_P3);
  });

  it("are read through a Display P3 profile, in a PNG, a 16-bit PNG and a JPEG", async () => {
    const sources = [
      withPngChunks(await storedAsP3().png().toBuffer(), [iccpChunk(p3)]),
      withPngChunks(await storedAsP3().toColourspace("rgb16").png().toBuffer(), [iccpChunk(p3)]),
      withJpegSegments(await storedAsP3().jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer(), [jpegProfileSegment(p3)]),
      // And as the imaging library tags one itself, with a profile of its own.
      await flat(300, 300, "#ff0000").withIccProfile("p3").png().toBuffer(),
      await flat(300, 300, "#ff0000").withIccProfile("p3").jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer(),
    ];
    for (const source of sources) {
      expect((await sharp(source).metadata()).icc).toBeDefined();
      const { sha, ok } = await render(source);
      expect(ok).toBe(true);
      await expectColour(sha, RED);
    }
  });

  it("are read through the profile's primaries and curves, never through anything else in it", async () => {
    // A decoder given this profile as stored takes its lookup table, which draws no red at all.
    const laden = iccProfile([["A2B0", iccGreyLut()], ...displayP3Tags()]);
    const source = withPngChunks(await storedAsP3().png().toBuffer(), [iccpChunk(laden)]);
    expect((await sharp(source).raw().toBuffer())[0]).toBeLessThan(150);
    await expectColour((await render(source)).sha, RED);
  });

  it("are the stored numbers when the profile is any other kind", async () => {
    const tableOnly = iccProfile([["A2B0", iccGreyLut()]]);
    const sources = [
      withPngChunks(await storedAsP3().png().toBuffer(), [iccpChunk(tableOnly)]),
      withJpegSegments(await storedAsP3().jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer(), [jpegProfileSegment(tableOnly)]),
      // Two profiles: no telling which one a reader takes.
      withPngChunks(await storedAsP3().png().toBuffer(), [iccpChunk(p3), iccpChunk(p3)]),
    ];
    // As stored, the first two draw grey.
    expect([...(await sharp(sources[0]).raw().toBuffer()).subarray(0, 3)]).toEqual([117, 117, 117]);
    for (const source of sources) {
      const { sha, ok } = await render(source);
      expect(ok).toBe(true);
      await expectColour(sha, RED_IN_P3);
    }
  });

  it("are read through a grey profile's curve, in a JPEG, a PNG, one with transparency and a 16-bit one", async () => {
    // A gamma of 1.8, as a Mac tags a greyscale picture: lighter than the same numbers untagged.
    const grey18 = iccProfile([["wtpt", iccXyz(0.9642, 1, 0.8249)], ["kTRC", iccCurve([0x01cd])]], { space: "GRAY", major: 2 });
    const grey = () => flat(300, 300, "#808080").toColourspace("b-w");
    const jpeg = withJpegSegments(await grey().jpeg({ quality: 95 }).toBuffer(), [jpegProfileSegment(grey18)]);
    // What the colour engine makes of it as stored.
    const lighter = (await sharp(jpeg).raw().toBuffer())[0];
    expect(lighter).toBeGreaterThan(140);
    const sources = [
      jpeg,
      withPngChunks(await grey().png().toBuffer(), [iccpChunk(grey18)]),
      withPngChunks(await flat(300, 300, "#808080", 4).toColourspace("b-w").png().toBuffer(), [iccpChunk(grey18)]),
      withPngChunks(await grey().toColourspace("grey16").png().toBuffer(), [iccpChunk(grey18)]),
    ];
    for (const [i, source] of sources.entries()) {
      expect(inspectRaster(source), String(i)).toMatchObject({ colour: "grey" });
      const { sha, ok } = await render(source);
      expect(ok, String(i)).toBe(true);
      for (const width of [256, 1024] as const) {
        const { pixel } = await variant(sha, width, "webp");
        // Grey, and the lighter grey.
        expect(Math.max(...pixel.slice(0, 3)) - Math.min(...pixel.slice(0, 3)), `${i}: ${pixel}`).toBeLessThanOrEqual(2);
        expect(Math.abs(pixel[0] - lighter), `${i}: ${pixel} for ${lighter}`).toBeLessThanOrEqual(3);
      }
    }
  });

  it("are the stored numbers when the profile is for another kind of picture than the cover", async () => {
    const greyProfile = iccProfile([["kTRC", iccCurve([0x01cd])], ...displayP3Tags()], { space: "GRAY" });
    const onColour = withPngChunks(await storedAsP3().png().toBuffer(), [iccpChunk(greyProfile)]);
    await expectColour((await render(onColour)).sha, RED_IN_P3);

    const colourProfile = iccProfile([["kTRC", iccCurve([0x01cd])], ...displayP3Tags()]);
    const onGrey = withJpegSegments(await flat(300, 300, "#808080").toColourspace("b-w").jpeg({ quality: 95 }).toBuffer(), [jpegProfileSegment(colourProfile)]);
    await expectColour((await render(onGrey)).sha, [128, 128, 128]);

    // Four inks: the profile is for three channels, and the picture is drawn as it is with none.
    const inks = () => flat(300, 300, "#c04020").toColourspace("cmyk").jpeg({ quality: 95 });
    const plain = await render(await inks().toBuffer());
    const tagged = await render(withJpegSegments(await inks().toBuffer(), [jpegProfileSegment(p3)]));
    expect(tagged.ok).toBe(true);
    expect((await variant(tagged.sha, 256, "webp")).pixel).toEqual((await variant(plain.sha, 256, "webp")).pixel);
  });

  it("keep the steps of a 16-bit cover: its profile is applied to 16-bit numbers", async () => {
    // Light stored as it is measured, with no curve. One step of 8 bits is
    // thirteen of sRGB there, and these numbers are half a step: cut to 8
    // bits before the profile is applied, the cover would be black.
    const line = iccCurve([]);
    const linear = iccProfile(displayP3Tags().map(([name, element]): [string, Buffer] => [name, name.endsWith("TRC") ? line : element]));
    const dim = new Uint16Array(300 * 300 * 3).fill(120);
    const plain = await sharp(dim, { raw: { width: 300, height: 300, channels: 3 } }).toColourspace("rgb16").png().toBuffer();
    const source = withPngChunks(plain, [iccpChunk(linear)]);
    expect(inspectRaster(source)).toMatchObject({ colour: "rgb", depth: 16 });
    const engine = (await sharp(source).raw().toBuffer())[0];
    expect(engine).toBeGreaterThan(3);

    const { sha, ok } = await render(source);
    expect(ok).toBe(true);
    for (const width of [256, 1024] as const) {
      for (const format of ["webp", "jpeg"] as const) {
        const { pixel } = await variant(sha, width, format);
        expect(Math.abs(pixel[0] - engine), `${width}.${format} is ${pixel} for ${engine}`).toBeLessThanOrEqual(1);
      }
    }
  });

});
