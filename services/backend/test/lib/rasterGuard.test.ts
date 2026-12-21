/**
 * lib/rasterGuard.ts: what a JPEG or PNG will cost to decode, read from its
 * header, and a copy with only what makes its pixels. No database.
 */
import { describe, it, expect } from "vitest";
import sharp from "sharp";
import { MAX_JPEG_SCANS, MAX_PARTS, decodeBytes, inspectRaster } from "../../src/lib/rasterGuard.js";
import { jpegSegment, jpegSegments, pngChunk, pngChunkTypes, sparsePng, withJpegSegments, withPngChunks, withRepeatedScan, ztxtChunk } from "../helpers/rasters.js";

const flat = (width: number, height: number, channels: 3 | 4 = 3) =>
  sharp({ create: { width, height, channels, background: { r: 200, g: 60, b: 30, alpha: 0.5 } } });

describe("a PNG", () => {
  it("reports its size and what a decoder holds per pixel", async () => {
    const cases: Array<[Buffer, number]> = [
      [sparsePng(40, 30), 1],
      [await flat(40, 30).png().toBuffer(), 3],
      [await flat(40, 30, 4).png().toBuffer(), 4],
      // A 16-bit sample is counted as three bytes: what it costs, measured.
      [await flat(40, 30, 4).toColourspace("rgb16").png().toBuffer(), 12],
      [await flat(40, 30).png({ palette: true }).toBuffer(), 4],
    ];
    for (const [png, bytesPerPixel] of cases) {
      expect(inspectRaster(png)).toMatchObject({ format: "png", width: 40, height: 30, bytesPerPixel, shrinksOnLoad: false });
    }
  });

  it("is handed on without its text, profile and animation chunks", async () => {
    const plain = await flat(64, 64).png().toBuffer();
    const laden = withPngChunks(plain, [
      ...Array.from({ length: 8 }, () => ztxtChunk(8 * 1024 * 1024)),
      pngChunk("iTXt", Buffer.from("Title\0\0\0\0\0hello")),
      pngChunk("iCCP", Buffer.from("icc\0\0junk")),
      pngChunk("acTL", Buffer.alloc(8)),
      pngChunk("prVt", Buffer.alloc(64)),
    ]);
    const info = inspectRaster(laden)!;
    expect(pngChunkTypes(laden)).toContain("zTXt");
    expect(pngChunkTypes(info.data).every((type) => ["IHDR", "PLTE", "tRNS", "IDAT", "IEND"].includes(type))).toBe(true);
    expect(info.data.length).toBeLessThanOrEqual(plain.length);
    const [before, after] = await Promise.all([plain, info.data].map((png) => sharp(png).raw().toBuffer()));
    expect(after.equals(before)).toBe(true);
  });

  it("keeps a small eXIf chunk, for the orientation, and drops a large one", async () => {
    const plain = await flat(8, 8).png().toBuffer();
    const kept = inspectRaster(withPngChunks(plain, [pngChunk("eXIf", Buffer.alloc(100))]))!;
    const dropped = inspectRaster(withPngChunks(plain, [pngChunk("eXIf", Buffer.alloc(70_000))]))!;
    expect(pngChunkTypes(kept.data)).toContain("eXIf");
    expect(pngChunkTypes(dropped.data)).not.toContain("eXIf");
  });

  it("is cut at its end chunk", async () => {
    const plain = await flat(8, 8).png().toBuffer();
    const info = inspectRaster(Buffer.concat([plain, ztxtChunk(1024), Buffer.alloc(500, 7)]))!;
    expect(pngChunkTypes(info.data).at(-1)).toBe("IEND");
    expect(info.data.length).toBeLessThanOrEqual(plain.length);
    expect(info.data.subarray(-12).equals(plain.subarray(-12))).toBe(true);
  });

  it("counts the alpha channel a tRNS chunk adds", async () => {
    const grey = sparsePng(40, 30);
    const rgb = await flat(40, 30).png().toBuffer();
    expect(inspectRaster(withPngChunks(grey, [pngChunk("tRNS", Buffer.from([0, 0]))]))).toMatchObject({ bytesPerPixel: 2 });
    expect(inspectRaster(withPngChunks(rgb, [pngChunk("tRNS", Buffer.alloc(6))]))).toMatchObject({ bytesPerPixel: 4 });
  });

  it("is refused when it is cut short", async () => {
    const plain = await flat(8, 8).png().toBuffer();
    for (const cut of [plain.length - 1, plain.length - 12, 40]) {
      expect(inspectRaster(plain.subarray(0, cut)), String(cut)).toBeNull();
    }
  });

  it("is refused when it is made of more chunks than any encoder writes", async () => {
    const plain = await flat(8, 8).png().toBuffer();
    const empty = pngChunk("IDAT");
    const chunksIn = pngChunkTypes(plain).length;
    const padded = (extra: number) => withPngChunks(plain, Array.from({ length: extra }, () => empty));
    expect(inspectRaster(padded(MAX_PARTS - chunksIn))).not.toBeNull();
    expect(inspectRaster(padded(MAX_PARTS - chunksIn + 1))).toBeNull();
  });

  it("is refused when its header is missing, impossible or repeated", async () => {
    const plain = await flat(8, 8).png().toBuffer();
    const header = plain.subarray(8, 8 + 25);
    const zeroWide = Buffer.from(plain);
    zeroWide.writeUInt32BE(0, 16);
    const oddDepth = Buffer.from(plain);
    oddDepth[24] = 3;
    for (const bad of [plain.subarray(0, 20), withPngChunks(plain, [header]), zeroWide, oddDepth, Buffer.concat([plain.subarray(0, 8), plain.subarray(33)])]) {
      expect(inspectRaster(bad)).toBeNull();
    }
  });
});

describe("a JPEG", () => {
  it("in one sequential scan can be shrunk as it is read", async () => {
    const colour = inspectRaster(await flat(64, 48).jpeg().toBuffer());
    const grey = inspectRaster(await flat(64, 48).toColourspace("b-w").jpeg().toBuffer());
    expect(colour).toMatchObject({ format: "jpeg", width: 64, height: 48, bytesPerPixel: 3, shrinksOnLoad: true });
    expect(grey).toMatchObject({ width: 64, height: 48, bytesPerPixel: 1, shrinksOnLoad: true });
  });

  it("that is progressive, or sequential in several scans, is held whole: two bytes a sample", async () => {
    const full = { progressive: true, chromaSubsampling: "4:4:4" };
    expect(inspectRaster(await flat(64, 48).jpeg(full).toBuffer())).toMatchObject({ width: 64, height: 48, bytesPerPixel: 6, shrinksOnLoad: false });
    // Chroma at half size each way: one and a half planes.
    expect(inspectRaster(await flat(64, 48).jpeg({ progressive: true }).toBuffer())).toMatchObject({ bytesPerPixel: 3, shrinksOnLoad: false });
    expect(inspectRaster(await flat(64, 48).toColourspace("b-w").jpeg({ progressive: true }).toBuffer())).toMatchObject({ bytesPerPixel: 2 });
    const twoScans = withRepeatedScan(await flat(64, 48).jpeg({ chromaSubsampling: "4:4:4" }).toBuffer(), 1);
    expect(inspectRaster(twoScans)).toMatchObject({ bytesPerPixel: 6, shrinksOnLoad: false });
  });

  it("is handed on without its colour profile, XMP, comments and anything else that makes no pixel", async () => {
    const tagged = await flat(64, 48).withIccProfile("p3").withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const laden = withJpegSegments(tagged, [
      jpegSegment(0xe1, Buffer.from("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>", "latin1")),
      jpegSegment(0xe2, Buffer.concat([Buffer.from("MPF\0", "latin1"), Buffer.alloc(40)])),
      jpegSegment(0xed, Buffer.from("Photoshop 3.0\0", "latin1")),
      jpegSegment(0xfe, Buffer.from("a comment")),
    ]);
    const before = jpegSegments(laden);
    expect(before.some((s) => s.marker === 0xe2 && s.starts.startsWith("ICC_PROFILE"))).toBe(true);

    const info = inspectRaster(laden)!;
    const after = jpegSegments(info.data);
    // EXIF stays (and JFIF, when the encoder wrote one); no other application data and no comment does.
    const extras = after.filter((s) => s.marker >= 0xe0 || s.marker === 0xfe).map((s) => `${s.marker.toString(16)} ${s.starts.slice(0, 4)}`);
    expect(extras).toContain("e1 Exif");
    expect(extras.filter((s) => s !== "e1 Exif" && s !== "e0 JFIF")).toEqual([]);
    expect(extras.length).toBeLessThan(before.filter((s) => s.marker >= 0xe0 || s.marker === 0xfe).length - 3);
    expect((await sharp(info.data).metadata()).orientation).toBe(6);
    expect((await sharp(info.data).metadata()).icc).toBeUndefined();
    // The pixels are the same ones, read without the profile.
    const [stored, fed] = await Promise.all([laden, info.data].map((jpeg) => sharp(jpeg, { ignoreIcc: true }).raw().toBuffer()));
    expect(fed.equals(stored)).toBe(true);
  });

  it("keeps the Adobe segment a CMYK picture is read by", async () => {
    const cmyk = await flat(64, 48).toColourspace("cmyk").jpeg().toBuffer();
    const info = inspectRaster(cmyk)!;
    expect(info).toMatchObject({ bytesPerPixel: 4, shrinksOnLoad: true });
    expect(jpegSegments(info.data).some((s) => s.marker === 0xee && s.starts.startsWith("Adobe"))).toBe(true);
    const [stored, fed] = await Promise.all([cmyk, info.data].map((jpeg) => sharp(jpeg, { ignoreIcc: true }).raw().toBuffer()));
    expect(fed.equals(stored)).toBe(true);
  });

  it("is refused when it is made of more segments than any encoder writes", async () => {
    const baseline = await flat(64, 48).jpeg().toBuffer();
    const comment = jpegSegment(0xfe, Buffer.alloc(0));
    const segmentsIn = jpegSegments(baseline).length;
    const padded = (extra: number) => withJpegSegments(baseline, Array.from({ length: extra }, () => comment));
    expect(inspectRaster(padded(MAX_PARTS - segmentsIn))).not.toBeNull();
    expect(inspectRaster(padded(MAX_PARTS - segmentsIn + 1))).toBeNull();
  });

  it("is read past a long run of fill bytes in its pixel data", async () => {
    const baseline = await flat(64, 48).jpeg().toBuffer();
    const end = baseline.length - 2;
    const filled = Buffer.concat([baseline.subarray(0, end), Buffer.alloc(100_000, 0xff), baseline.subarray(end)]);
    expect(inspectRaster(filled)).toMatchObject({ width: 64, height: 48, shrinksOnLoad: true });
  });

  it("is refused past the scan limit, however small the file", async () => {
    const progressive = await flat(64, 48).jpeg({ progressive: true }).toBuffer();
    const scans = MAX_JPEG_SCANS + 1;
    const bomb = withRepeatedScan(progressive, scans);
    expect(bomb.length).toBeLessThan(64 * 1024);
    expect(inspectRaster(progressive)).not.toBeNull();
    expect(inspectRaster(bomb)).toBeNull();
  });

  it("is cut at its end marker, so nothing after it is decoded", async () => {
    const first = await flat(64, 48).jpeg().toBuffer();
    const second = await flat(900, 900).jpeg({ progressive: true }).toBuffer();
    const info = inspectRaster(Buffer.concat([first, second]))!;
    expect(info.data.equals(first)).toBe(true);
    expect(info).toMatchObject({ width: 64, height: 48, shrinksOnLoad: true });
  });

  it("is refused when it is arithmetic-coded, lossless, or has no frame or scan", async () => {
    const baseline = await flat(64, 48).jpeg().toBuffer();
    const frameAt = baseline.indexOf(Buffer.from([0xff, 0xc0]));
    for (const marker of [0xc3, 0xc9, 0xca, 0xcf]) {
      const other = Buffer.from(baseline);
      other[frameAt + 1] = marker;
      expect(inspectRaster(other), marker.toString(16)).toBeNull();
    }
    const scanAt = baseline.indexOf(Buffer.from([0xff, 0xda]));
    expect(inspectRaster(Buffer.concat([baseline.subarray(0, scanAt), Buffer.from([0xff, 0xd9])]))).toBeNull();
    expect(inspectRaster(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
  });

  it("is refused when it is cut short", async () => {
    const baseline = await flat(64, 48).jpeg().toBuffer();
    for (const cut of [baseline.length - 2, baseline.length - 40, baseline.indexOf(Buffer.from([0xff, 0xda])) + 3, 30]) {
      expect(inspectRaster(baseline.subarray(0, cut)), String(cut)).toBeNull();
    }
  });

  it("is refused when scans could hide where a decoder would look and this walk would not", async () => {
    // A decoder that meets bytes it can't place skips to the next marker. A
    // walk that skipped by length instead would step over the scans in between.
    const progressive = await flat(64, 48).jpeg({ progressive: true }).toBuffer();
    const end = progressive.length - 2;
    const lastScan = progressive.subarray(progressive.lastIndexOf(Buffer.from([0xff, 0xda])), end);
    const hidden = Buffer.concat(Array.from({ length: MAX_JPEG_SCANS + 1 }, () => lastScan));
    const length = Buffer.alloc(2);
    length.writeUInt16BE(hidden.length + 2);
    const wraps: Array<[string, Buffer]> = [
      ["a stuffed zero where a marker belongs", Buffer.concat([Buffer.from([0xff, 0x00]), length])],
      ["a marker nobody defines", Buffer.concat([Buffer.from([0xff, 0x02]), length])],
      ["a reserved marker", Buffer.concat([Buffer.from([0xff, 0xf0]), length])],
      ["a segment of no length", Buffer.from([0xff, 0xe0, 0x00, 0x00])],
      ["loose bytes between segments", Buffer.from([0x00, 0x00])],
      ["a second start marker", Buffer.from([0xff, 0xd8])],
    ];
    const firstScan = progressive.indexOf(Buffer.from([0xff, 0xda]));
    for (const [name, wrap] of wraps.slice(3)) {
      // Refused for what they are, with nothing hidden behind them.
      expect(inspectRaster(Buffer.concat([progressive.subarray(0, firstScan), wrap, progressive.subarray(firstScan)])), name).toBeNull();
    }
    for (const [name, wrap] of wraps) {
      // After the tables and before the first scan, and again after the last scan.
      const early = Buffer.concat([progressive.subarray(0, firstScan), wrap, hidden, progressive.subarray(firstScan)]);
      const late = Buffer.concat([progressive.subarray(0, end), wrap, hidden, progressive.subarray(end)]);
      expect(inspectRaster(early), `${name}, early`).toBeNull();
      expect(inspectRaster(late), `${name}, late`).toBeNull();
    }
    // The same bytes inside a comment are no scans at all: they are skipped by every reader.
    const comment = Buffer.concat([Buffer.from([0xff, 0xfe]), length, hidden]);
    expect(inspectRaster(Buffer.concat([progressive.subarray(0, end), comment, progressive.subarray(end)]))).not.toBeNull();
  });
});

describe("anything else", () => {
  it("is not a picture a card decodes", async () => {
    const webp = await flat(8, 8).webp().toBuffer();
    const gif = await flat(8, 8).gif().toBuffer();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>');
    for (const data of [webp, gif, svg, Buffer.alloc(0), Buffer.from("\xff\xd8", "latin1")]) {
      expect(inspectRaster(data)).toBeNull();
    }
  });
});

describe("the bytes a decode holds", () => {
  const jpeg = (width: number, height: number) =>
    ({ format: "jpeg", width, height, bytesPerPixel: 3, shrinksOnLoad: true, data: Buffer.alloc(0) }) as const;

  it("shrink with a sequential JPEG, by 8, 4 or 2, while its short side stays larger than the box", () => {
    expect(decodeBytes(jpeg(4096, 4096), 478)).toBe(512 * 512 * 3);
    expect(decodeBytes(jpeg(4032, 3024), 478)).toBe(1008 * 756 * 3);
    expect(decodeBytes(jpeg(3820, 957), 478)).toBe(1910 * 479 * 3);
    // At exactly twice (or four or eight times) the box, the next step down is taken.
    expect(decodeBytes(jpeg(3820, 956), 478)).toBe(3820 * 956 * 3);
    expect(decodeBytes(jpeg(3824, 3824), 478)).toBe(956 * 956 * 3);
  });

  it("are the whole picture for everything else", () => {
    expect(decodeBytes({ ...jpeg(2000, 1000), bytesPerPixel: 6, shrinksOnLoad: false }, 150)).toBe(2000 * 1000 * 6);
    expect(decodeBytes({ format: "png", width: 2048, height: 2048, bytesPerPixel: 8, shrinksOnLoad: false, data: Buffer.alloc(0) }, 150)).toBe(32 * 1024 * 1024);
  });
});
