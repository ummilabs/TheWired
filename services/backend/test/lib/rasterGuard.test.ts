/**
 * lib/rasterGuard.ts: what a JPEG or PNG will cost to decode, read from its
 * header, a copy with only what makes its pixels, and the colour profile it
 * carried, handed back apart from that copy. Refused: a JPEG whose scans
 * start over, a PNG with more pixel data than its rows take. No database.
 */
import { beforeAll, describe, it, expect } from "vitest";
import sharp, { type Sharp } from "sharp";
import { deflateRawSync, deflateSync, inflateSync } from "node:zlib";
import {
  MAX_JPEG_SCANS,
  MAX_PARTS,
  MAX_PNG_STREAM_SLACK,
  MAX_PROFILE_BYTES,
  decodeBytes,
  inspectRaster,
  pixelStreamFits,
} from "../../src/lib/rasterGuard.js";
import {
  type JpegScan,
  PNG_SIGNATURE,
  displayP3Tags,
  greyPng,
  iccProfile,
  iccpChunk,
  jpegProfileSegment,
  jpegSegment,
  jpegSegments,
  jpegWithScans,
  manyScans,
  pngChunk,
  pngChunkTypes,
  sparsePng,
  withJpegSegments,
  withPngChunks,
  withRepeatedScan,
  ztxtChunk,
} from "../helpers/rasters.js";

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

  it("reports whether it is grey or colour, and how deep its samples are", async () => {
    const grey = flat(40, 30).toColourspace("b-w");
    const cases: Array<[string, Buffer, "grey" | "rgb", 8 | 16]> = [
      ["one bit", sparsePng(40, 30), "grey", 8],
      ["grey", await grey.png().toBuffer(), "grey", 8],
      ["grey, 16 bits", await grey.toColourspace("grey16").png().toBuffer(), "grey", 16],
      ["grey and alpha", await flat(40, 30, 4).toColourspace("b-w").png().toBuffer(), "grey", 8],
      ["colour", await flat(40, 30).png().toBuffer(), "rgb", 8],
      ["colour and alpha, 16 bits", await flat(40, 30, 4).toColourspace("rgb16").png().toBuffer(), "rgb", 16],
      ["a palette", await flat(40, 30).png({ palette: true }).toBuffer(), "rgb", 8],
    ];
    for (const [name, png, colour, depth] of cases) {
      expect(inspectRaster(png), name).toMatchObject({ colour, depth });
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

describe("a PNG's pixel data", () => {
  /** A PNG header chunk. */
  function ihdr(width: number, height: number, depth: number, colourType: number, interlace = 0): Buffer {
    const body = Buffer.alloc(13);
    body.writeUInt32BE(width, 0);
    body.writeUInt32BE(height, 4);
    body[8] = depth;
    body[9] = colourType;
    body[12] = interlace;
    return pngChunk("IHDR", body);
  }
  /** What the pixel stream of `png` inflates to. */
  function inflated(png: Buffer): number {
    const parts: Buffer[] = [];
    for (let pos = 8; pos < png.length; pos += 12 + png.readUInt32BE(pos)) {
      if (png.toString("latin1", pos + 4, pos + 8) === "IDAT") parts.push(png.subarray(pos + 8, pos + 8 + png.readUInt32BE(pos)));
    }
    return inflateSync(Buffer.concat(parts)).length;
  }

  it("is counted exactly: every kind of picture, interlaced or not, down to a single pixel", async () => {
    const sizes: Array<[number, number]> = [[1, 1], [2, 1], [1, 3], [3, 5], [4, 4], [5, 2], [8, 8], [9, 9], [33, 17], [64, 48]];
    const kinds: Array<[string, (image: Sharp) => Sharp]> = [
      ["colour", (image) => image],
      ["grey", (image) => image.toColourspace("b-w")],
      ["16 bits", (image) => image.toColourspace("rgb16")],
      ["two colours", (image) => image.png({ palette: true, colours: 2 })],
      ["sixteen colours", (image) => image.png({ palette: true, colours: 16 })],
    ];
    for (const [width, height] of sizes) {
      for (const [name, kind] of kinds) {
        for (const progressive of [false, true]) {
          for (const channels of [3, 4] as const) {
            const png = await kind(flat(width, height, channels)).png({ progressive }).toBuffer();
            const info = inspectRaster(png)!;
            const label = `${name}, ${channels} channels, ${width}x${height}${progressive ? ", interlaced" : ""}`;
            expect(info.stream!.rowBytes, label).toBe(inflated(png));
            expect(await pixelStreamFits(info), label).toBe(true);
          }
        }
      }
    }
    // One bit a pixel, and a width that is no whole number of bytes.
    const sparse = inspectRaster(sparsePng(13, 7))!;
    expect(sparse.stream!.rowBytes).toBe(7 * 3);
    expect(await pixelStreamFits(sparse)).toBe(true);
  });

  it("is refused when it is larger than its rows could be, however it is cut into chunks", () => {
    // 64 rows of a filter byte and 64 samples: 4160 bytes.
    const most = Math.floor(4160 * 1.25) + MAX_PNG_STREAM_SLACK;
    const png = (...pieces: number[]) =>
      Buffer.concat([PNG_SIGNATURE, ihdr(64, 64, 8, 0), ...pieces.map((bytes) => pngChunk("IDAT", Buffer.alloc(bytes))), pngChunk("IEND")]);
    expect(inspectRaster(png(most))).not.toBeNull();
    expect(inspectRaster(png(most + 1))).toBeNull();
    expect(inspectRaster(png(most - 10, 10))).not.toBeNull();
    expect(inspectRaster(png(most - 10, 11))).toBeNull();
    expect(inspectRaster(png(1, most))).toBeNull();
    // An interlaced picture's rows are a little more, and are counted as such.
    const interlaced = (bytes: number) => Buffer.concat([PNG_SIGNATURE, ihdr(64, 64, 8, 0, 1), pngChunk("IDAT", Buffer.alloc(bytes)), pngChunk("IEND")]);
    const more = Math.floor((4096 + 120) * 1.25) + MAX_PNG_STREAM_SLACK;
    expect(more).toBeGreaterThan(most);
    expect(inspectRaster(interlaced(more))).not.toBeNull();
    expect(inspectRaster(interlaced(more + 1))).toBeNull();
  });

  it("is taken at the largest an encoder writes it: stored, not compressed, and of noise", async () => {
    const noise = { raw: { width: 300, height: 200, channels: 3 as const } };
    let seed = 1;
    const pixels = Buffer.from(Array.from({ length: 300 * 200 * 3 }, () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24));
    for (const options of [{ compressionLevel: 0 }, { compressionLevel: 9 }, { compressionLevel: 0, progressive: true }]) {
      const png = await sharp(pixels, noise).png(options).toBuffer();
      expect(png.length).toBeGreaterThan(300 * 200 * 3);
      expect(inspectRaster(png), JSON.stringify(options)).not.toBeNull();
    }
  });

  it("is refused when the header asks for an interlace nobody defines", () => {
    const rows = pngChunk("IDAT", deflateSync(Buffer.alloc(8 * 9)));
    expect(inspectRaster(Buffer.concat([PNG_SIGNATURE, ihdr(8, 8, 8, 0, 1), rows, pngChunk("IEND")]))).not.toBeNull();
    expect(inspectRaster(Buffer.concat([PNG_SIGNATURE, ihdr(8, 8, 8, 0, 2), rows, pngChunk("IEND")]))).toBeNull();
  });
});

describe("a PNG's pixel stream", () => {
  const ROWS = 64 * 65;

  it("fits when it ends where the rows do", async () => {
    expect(await pixelStreamFits(inspectRaster(greyPng(64, 64, Buffer.alloc(ROWS)))!)).toBe(true);
    expect(await pixelStreamFits(inspectRaster(await flat(64, 48, 4).png().toBuffer())!)).toBe(true);
  });

  it("does not fit when it runs on, by a byte or by millions", async () => {
    expect(await pixelStreamFits(inspectRaster(greyPng(64, 64, Buffer.alloc(ROWS + 1)))!)).toBe(false);
    // Megabytes of nothing after the last row, in a file of a few kilobytes:
    // small enough for the walk, which can't see what a stream inflates to.
    const long = greyPng(64, 64, Buffer.alloc(ROWS + 4 * 1024 * 1024));
    expect(long.length).toBeLessThan(8 * 1024);
    const info = inspectRaster(long)!;
    expect(info).not.toBeNull();
    expect(await pixelStreamFits(info)).toBe(false);
  });

  it("is measured across the chunks it is cut into", async () => {
    const whole = greyPng(64, 64, Buffer.alloc(ROWS + 1), { level: 0 });
    const data = whole.subarray(8 + 25 + 8, whole.length - 12 - 4);
    const cut = Buffer.concat([
      whole.subarray(0, 8 + 25),
      pngChunk("IDAT", data.subarray(0, 100)),
      pngChunk("IDAT", data.subarray(100, 101)),
      pngChunk("IDAT", data.subarray(101)),
      pngChunk("IEND"),
    ]);
    expect(await pixelStreamFits(inspectRaster(cut)!)).toBe(false);
  });

  it("fits when it is short or damaged, which the decoder reports itself, and for a JPEG, which has none", async () => {
    expect(await pixelStreamFits(inspectRaster(greyPng(64, 64, Buffer.alloc(100)))!)).toBe(true);
    const damaged = Buffer.concat([PNG_SIGNATURE, greyPng(64, 64, Buffer.alloc(0)).subarray(8, 8 + 25), pngChunk("IDAT", Buffer.alloc(500, 0x55)), pngChunk("IEND")]);
    expect(await pixelStreamFits(inspectRaster(damaged)!)).toBe(true);
    await expect(sharp(damaged).raw().toBuffer()).rejects.toThrow();
    expect(await pixelStreamFits(inspectRaster(await flat(64, 48).jpeg().toBuffer())!)).toBe(true);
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
    // Sequential, with a scan for each component.
    const baseline = await flat(64, 48).jpeg({ chromaSubsampling: "4:4:4" }).toBuffer();
    const apart = jpegWithScans(baseline, [0, 1, 2].map((c) => ({ components: [c], first: 0, last: 63, high: 0, low: 0 })));
    expect(inspectRaster(apart)).toMatchObject({ bytesPerPixel: 6, shrinksOnLoad: false });
  });

  it("reports whether it is grey or colour", async () => {
    expect(inspectRaster(await flat(64, 48).jpeg().toBuffer())).toMatchObject({ colour: "rgb", depth: 8 });
    expect(inspectRaster(await flat(64, 48).toColourspace("b-w").jpeg().toBuffer())).toMatchObject({ colour: "grey", depth: 8 });
    expect(inspectRaster(await flat(64, 48).toColourspace("cmyk").jpeg().toBuffer())).toMatchObject({ colour: "other", depth: 8 });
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
    // In an order an encoder could write, so that only their number is wrong.
    const progressive = await flat(64, 48).jpeg({ progressive: true }).toBuffer();
    const bomb = jpegWithScans(progressive, manyScans(3, MAX_JPEG_SCANS + 1));
    expect(bomb.length).toBeLessThan(64 * 1024);
    expect(inspectRaster(jpegWithScans(progressive, manyScans(3, MAX_JPEG_SCANS)))).not.toBeNull();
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

describe("a progressive JPEG's scans", () => {
  // Each scan codes some coefficients of some components, from one bit down to
  // another. An encoder codes every coefficient's top bits once, then one bit
  // lower at a time. A file that starts over makes the decoder do its work
  // again, a hundred times in a file of 144 KB, and the decoder says nothing.
  const DC = (components: number[], high: number, low: number): JpegScan => ({ components, first: 0, last: 0, high, low });
  const AC = (component: number, first: number, last: number, high: number, low: number): JpegScan => ({ components: [component], first, last, high, low });
  let colour: Buffer;
  let grey: Buffer;
  const taken = (scans: JpegScan[], base = colour) => inspectRaster(jpegWithScans(base, scans)) !== null;

  beforeAll(async () => {
    colour = await flat(64, 48).jpeg({ progressive: true }).toBuffer();
    grey = await flat(64, 48).toColourspace("b-w").jpeg({ progressive: true }).toBuffer();
  });

  it("are taken as every encoder here writes them", async () => {
    const pictures = [flat(64, 48), flat(64, 48, 4), flat(64, 48).toColourspace("b-w"), flat(64, 48).toColourspace("cmyk")];
    const encoders = [
      { progressive: true },
      { progressive: true, chromaSubsampling: "4:4:4" },
      { progressive: true, mozjpeg: true },
      { progressive: true, mozjpeg: true, chromaSubsampling: "4:4:4" },
      { progressive: true, optimiseScans: true },
      { progressive: true, quality: 30 },
      { progressive: false, mozjpeg: false },
    ];
    for (const [i, picture] of pictures.entries()) {
      for (const options of encoders) {
        expect(inspectRaster(await picture.clone().jpeg(options).toBuffer()), `picture ${i}, ${JSON.stringify(options)}`).not.toBeNull();
      }
    }
  });

  it("are taken in the order the format's own example gives: top bits, then a bit at a time", () => {
    expect(
      taken([
        DC([0, 1, 2], 0, 1),
        AC(0, 1, 5, 0, 2),
        AC(2, 1, 63, 0, 1),
        AC(1, 1, 63, 0, 1),
        AC(0, 6, 63, 0, 2),
        AC(0, 1, 63, 2, 1),
        DC([0, 1, 2], 1, 0),
        AC(2, 1, 63, 1, 0),
        AC(1, 1, 63, 1, 0),
        AC(0, 1, 63, 1, 0),
      ]),
    ).toBe(true);
    // What the JPEG library writes for a picture not stored as luma and
    // chroma (RGB, and with a fourth component CMYK): each pass for every
    // component in turn.
    const each = (first: number, last: number, high: number, low: number) => [0, 1, 2].map((c) => AC(c, first, last, high, low));
    expect(
      taken([DC([0, 1, 2], 0, 1), ...each(1, 5, 0, 2), ...each(6, 63, 0, 2), ...each(1, 63, 2, 1), DC([0, 1, 2], 1, 0), ...each(1, 63, 1, 0)]),
    ).toBe(true);
    // From the highest bit there is, down to the last, in a grey picture.
    const down = Array.from({ length: 13 }, (_, i) => AC(0, 1, 63, 13 - i, 12 - i));
    expect(taken([DC([0], 0, 0), AC(0, 1, 63, 0, 13), ...down], grey)).toBe(true);
  });

  it("are refused when one starts a coefficient over", () => {
    expect(taken([DC([0], 0, 0), AC(0, 1, 63, 0, 0)], grey)).toBe(true);
    expect(taken([DC([0], 0, 0), AC(0, 1, 63, 0, 0), AC(0, 1, 63, 0, 0)], grey)).toBe(false);
    expect(taken([DC([0], 0, 0), DC([0], 0, 0)], grey)).toBe(false);
    // Overlapping by a single coefficient.
    expect(taken([DC([0], 0, 0), AC(0, 1, 5, 0, 0), AC(0, 5, 63, 0, 0)], grey)).toBe(false);
    expect(taken([DC([0], 0, 0), AC(0, 1, 5, 0, 0), AC(0, 6, 63, 0, 0)], grey)).toBe(true);
    // The cycle that costs six seconds: down to the last bit, then from the top again.
    const down = Array.from({ length: 13 }, (_, i) => AC(0, 1, 63, 13 - i, 12 - i));
    expect(taken([DC([0], 0, 0), AC(0, 1, 63, 0, 13), ...down, AC(0, 1, 63, 0, 13)], grey)).toBe(false);
    // One component's scan says nothing for another's.
    expect(taken([DC([0, 1, 2], 0, 0), AC(0, 1, 63, 0, 0), AC(1, 1, 63, 0, 0), AC(2, 1, 63, 0, 0)])).toBe(true);
    expect(taken([DC([0, 1, 2], 0, 0), AC(0, 1, 63, 0, 0), AC(1, 1, 63, 0, 0), AC(1, 1, 63, 0, 0)])).toBe(false);
  });

  it("are refused when a refinement doesn't go on from where the last one stopped", () => {
    expect(taken([DC([0], 0, 2), DC([0], 2, 1), DC([0], 1, 0)], grey)).toBe(true);
    // From a bit the coefficient hasn't reached, or has passed.
    expect(taken([DC([0], 0, 2), DC([0], 3, 2)], grey)).toBe(false);
    expect(taken([DC([0], 0, 2), DC([0], 1, 0)], grey)).toBe(false);
    // More than one bit at a time, or none.
    expect(taken([DC([0], 0, 2), DC([0], 2, 0)], grey)).toBe(false);
    expect(taken([DC([0], 0, 2), DC([0], 2, 2)], grey)).toBe(false);
    // A refinement of what was never coded.
    expect(taken([DC([0], 1, 0)], grey)).toBe(false);
    expect(taken([DC([0], 0, 0), AC(0, 1, 63, 1, 0)], grey)).toBe(false);
    // And of only part of what a scan refines.
    expect(taken([DC([0], 0, 0), AC(0, 1, 5, 0, 1), AC(0, 1, 63, 1, 0)], grey)).toBe(false);
  });

  it("are refused when detail comes before the average it adds to", () => {
    expect(taken([AC(0, 1, 63, 0, 0), DC([0], 0, 0)], grey)).toBe(false);
    expect(taken([DC([0], 0, 0), AC(1, 1, 63, 0, 0)])).toBe(false);
    expect(taken([DC([0, 1], 0, 0), AC(1, 1, 63, 0, 0)])).toBe(true);
  });

  it("are refused when one names coefficients or bits that don't exist", () => {
    expect(taken([DC([0], 0, 13)], grey)).toBe(true);
    expect(taken([DC([0], 0, 14)], grey)).toBe(false);
    expect(taken([DC([0], 0, 0), AC(0, 1, 63, 0, 0)], grey)).toBe(true);
    expect(taken([DC([0], 0, 0), AC(0, 1, 64, 0, 0)], grey)).toBe(false);
    expect(taken([DC([0], 0, 0), AC(0, 9, 8, 0, 0)], grey)).toBe(false);
    // The average and detail in one scan, which only a sequential picture has.
    expect(taken([{ components: [0], first: 0, last: 63, high: 0, low: 0 }], grey)).toBe(false);
    expect(taken([{ components: [0], first: 0, last: 5, high: 0, low: 0 }], grey)).toBe(false);
  });

  it("are refused when one names components the picture doesn't have, or detail for several at once", () => {
    expect(taken([DC([0, 1, 2], 0, 0)])).toBe(true);
    expect(taken([DC([0, 1, 7], 0, 0)])).toBe(false);
    expect(taken([DC([7], 0, 0)], grey)).toBe(false);
    expect(taken([DC([0, 1, 2, 0], 0, 0)])).toBe(false);
    expect(taken([DC([], 0, 0)])).toBe(false);
    expect(taken([DC([0, 1, 2], 0, 0), { components: [0, 1], first: 1, last: 63, high: 0, low: 0 }])).toBe(false);
    // The same component twice in one scan is that coefficient started over.
    expect(taken([DC([0, 0], 0, 0)])).toBe(false);
  });

  it("are refused when a header's length isn't what its components take", () => {
    const whole = jpegWithScans(grey, [DC([0], 0, 0)]);
    const at = whole.lastIndexOf(Buffer.from([0xff, 0xda]));
    expect(inspectRaster(whole)).not.toBeNull();
    // Two bytes longer: the header takes the scan's first bytes for its own.
    const longer = Buffer.concat([whole.subarray(0, at), jpegSegment(0xda, Buffer.from([1, whole[at + 5], 0, 0, 0, 0, 0, 0])), Buffer.from([0x00, 0xff, 0xd9])]);
    expect(inspectRaster(longer)).toBeNull();
    const shorter = Buffer.concat([whole.subarray(0, at), jpegSegment(0xda, Buffer.from([1, whole[at + 5], 0, 0])), Buffer.from([0x00, 0xff, 0xd9])]);
    expect(inspectRaster(shorter)).toBeNull();
  });

  it("in a sequential picture are refused when a component comes twice", async () => {
    const baseline = await flat(64, 48).jpeg({ chromaSubsampling: "4:4:4" }).toBuffer();
    const scan = (c: number): JpegScan => ({ components: [c], first: 0, last: 63, high: 0, low: 0 });
    expect(inspectRaster(jpegWithScans(baseline, [scan(0), scan(1), scan(2)]))).not.toBeNull();
    expect(inspectRaster(jpegWithScans(baseline, [scan(0), scan(1), scan(1)]))).toBeNull();
    expect(inspectRaster(withRepeatedScan(baseline, 1))).toBeNull();
    expect(inspectRaster(withRepeatedScan(await flat(64, 48).toColourspace("b-w").jpeg().toBuffer(), 1))).toBeNull();
  });
});

describe("the colour profile a file carries", () => {
  const profile = iccProfile(displayP3Tags());
  const SOS = Buffer.from([0xff, 0xda]);

  it("is handed back beside the copy and is never in it", async () => {
    const jpeg = withJpegSegments(await flat(64, 48).jpeg().toBuffer(), [jpegProfileSegment(profile)]);
    const png = withPngChunks(await flat(64, 48).png().toBuffer(), [iccpChunk(profile)]);
    for (const stored of [jpeg, png]) {
      expect((await sharp(stored).metadata()).icc!.equals(profile)).toBe(true);
      const info = inspectRaster(stored)!;
      expect(info.profile!.equals(profile), info.format).toBe(true);
      expect((await sharp(info.data).metadata()).icc, info.format).toBeUndefined();
    }
  });

  it("is null for a file that has none", async () => {
    expect(inspectRaster(await flat(64, 48).jpeg().toBuffer())!.profile).toBeNull();
    expect(inspectRaster(await flat(64, 48).png().toBuffer())!.profile).toBeNull();
  });

  it("is not handed back from a JPEG that carries two, or one in pieces", async () => {
    const plain = await flat(64, 48).jpeg().toBuffer();
    const half = Math.floor(profile.length / 2);
    const cases: Array<[string, Buffer[]]> = [
      ["two profiles", [jpegProfileSegment(profile), jpegProfileSegment(profile)]],
      ["one in two segments", [jpegProfileSegment(profile.subarray(0, half), 1, 2), jpegProfileSegment(profile.subarray(half), 2, 2)]],
      ["the first of two, alone", [jpegProfileSegment(profile, 1, 2)]],
      ["the second of two, alone", [jpegProfileSegment(profile, 2, 2)]],
      ["the second of one", [jpegProfileSegment(profile, 2, 1)]],
    ];
    for (const [name, segments] of cases) {
      const info = inspectRaster(withJpegSegments(plain, segments))!;
      expect(info.profile, name).toBeNull();
      expect((await sharp(info.data).metadata()).icc, name).toBeUndefined();
    }
  });

  it("is not handed back from after a JPEG's first scan, where no decoder looks for one", async () => {
    const progressive = await flat(64, 48).jpeg({ progressive: true }).toBuffer();
    const secondScan = progressive.indexOf(SOS, progressive.indexOf(SOS) + 2);
    const late = Buffer.concat([progressive.subarray(0, secondScan), jpegProfileSegment(profile), progressive.subarray(secondScan)]);
    expect((await sharp(late).metadata()).icc).toBeUndefined();
    const info = inspectRaster(late)!;
    expect(info.profile).toBeNull();
    // One in its place and one late: the one in its place.
    expect(inspectRaster(withJpegSegments(late, [jpegProfileSegment(profile)]))!.profile!.equals(profile)).toBe(true);
  });

  it("is not handed back from a PNG that carries two, or one after its pixels", async () => {
    const plain = await flat(64, 48).png().toBuffer();
    const end = plain.length - 12;
    const late = Buffer.concat([plain.subarray(0, end), iccpChunk(profile), plain.subarray(end)]);
    expect(inspectRaster(withPngChunks(plain, [iccpChunk(profile), iccpChunk(profile)]))!.profile).toBeNull();
    expect(inspectRaster(late)!.profile).toBeNull();
    expect(inspectRaster(withPngChunks(late, [iccpChunk(profile)]))!.profile!.equals(profile)).toBe(true);
  });

  it("is not handed back from a PNG when it inflates past the limit or isn't stored the way the format says", async () => {
    const plain = await flat(64, 48).png().toBuffer();
    const chunk = (body: Buffer) => inspectRaster(withPngChunks(plain, [pngChunk("iCCP", body)]))!.profile;
    const deflated = deflateSync(profile);
    const named = (name: string, method = 0) => Buffer.concat([Buffer.from(`${name}\0`, "latin1"), Buffer.from([method]), deflated]);

    expect(chunk(named("icc"))!.equals(profile)).toBe(true);
    expect(chunk(named("n".repeat(79)))!.equals(profile)).toBe(true);
    expect(chunk(named("n".repeat(80)))).toBeNull();
    expect(chunk(named(""))).toBeNull();
    expect(chunk(named("icc", 1))).toBeNull();
    expect(chunk(Buffer.from("icc\0\0not deflate at all", "latin1"))).toBeNull();
    expect(chunk(Buffer.from("no zero byte anywhere", "latin1"))).toBeNull();

    // A few hundred bytes on disk either way.
    const sized = (bytes: number) => inspectRaster(withPngChunks(plain, [iccpChunk(Buffer.alloc(bytes))]))!.profile;
    expect(sized(MAX_PROFILE_BYTES)!.length).toBe(MAX_PROFILE_BYTES);
    expect(sized(MAX_PROFILE_BYTES + 1)).toBeNull();
    expect(sized(64 * 1024 * 1024)).toBeNull();
  });

  it("is not handed back from a PNG when it is stored in more bytes than a profile deflates to", async () => {
    // The same small profile behind `blocks` empty deflate blocks, five bytes
    // each: they inflate to nothing, and megabytes of them take a decoder's
    // thread a tenth of a second to walk.
    const padded = (blocks: number) => {
      let a = 1;
      let b = 0;
      for (const byte of profile) {
        a = (a + byte) % 65521;
        b = (b + a) % 65521;
      }
      const checksum = Buffer.alloc(4);
      checksum.writeUInt32BE(((b << 16) | a) >>> 0);
      const empty = Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff]);
      const stream = Buffer.concat([Buffer.from([0x78, 0x01]), ...Array.from({ length: blocks }, () => empty), deflateRawSync(profile), checksum]);
      return pngChunk("iCCP", Buffer.concat([Buffer.from("icc\0\0", "latin1"), stream]));
    };
    const plain = await flat(64, 48).png().toBuffer();
    const short = withPngChunks(plain, [padded(100)]);
    const long = withPngChunks(plain, [padded(20_000)]);
    // Both are profiles to a decoder.
    expect((await sharp(short).metadata()).icc!.equals(profile)).toBe(true);
    expect((await sharp(long).metadata()).icc!.equals(profile)).toBe(true);
    expect(inspectRaster(short)!.profile!.equals(profile)).toBe(true);
    expect(inspectRaster(long)!.profile).toBeNull();
    // Incompressible, at the size limit: stored in barely more bytes than it holds.
    const noise = Buffer.from(Array.from({ length: MAX_PROFILE_BYTES }, (_, i) => (i * 2654435761) >>> 24));
    expect(inspectRaster(withPngChunks(plain, [iccpChunk(noise)]))!.profile!.equals(noise)).toBe(true);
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
    ({ format: "jpeg", colour: "rgb", depth: 8, width, height, bytesPerPixel: 3, shrinksOnLoad: true, data: Buffer.alloc(0), profile: null }) as const;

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
    const png = { format: "png", colour: "rgb", depth: 8, width: 2048, height: 2048, bytesPerPixel: 8, shrinksOnLoad: false, data: Buffer.alloc(0), profile: null } as const;
    expect(decodeBytes(png, 150)).toBe(32 * 1024 * 1024);
  });
});
