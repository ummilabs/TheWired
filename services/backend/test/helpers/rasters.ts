/**
 * Hand-built JPEG and PNG files for the tests of lib/rasterGuard.ts, the
 * preview cards' pictures and the cover variants: files that are small on disk
 * and costly to decode, and colour profiles of every kind.
 */
import { deflateSync } from "node:zlib";

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function pngChunk(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, "latin1"), body]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(typed));
  return Buffer.concat([head, typed, tail]);
}

/** A valid 1-bit greyscale PNG: a few kilobytes on disk however many pixels. */
export function sparsePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1; // bit depth; colour type, compression, filter and interlace stay 0
  const rows = Buffer.alloc(height * (1 + Math.ceil(width / 8)));
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(rows, { level: 9 })), pngChunk("IEND")]);
}

/** A `zTXt` chunk a few kilobytes long that inflates to `bytes` of text. */
export function ztxtChunk(bytes: number): Buffer {
  return pngChunk("zTXt", Buffer.concat([Buffer.from("Comment\0\0", "latin1"), deflateSync(Buffer.alloc(bytes, 0x41), { level: 9 })]));
}

/** `png` with more chunks placed right after its header, before the pixels. */
export function withPngChunks(png: Buffer, chunks: Buffer[]): Buffer {
  const afterHeader = PNG_SIGNATURE.length + 12 + 13;
  return Buffer.concat([png.subarray(0, afterHeader), ...chunks, png.subarray(afterHeader)]);
}

/** The chunk types of a PNG, in file order. */
export function pngChunkTypes(png: Buffer): string[] {
  const types: string[] = [];
  for (let pos = PNG_SIGNATURE.length; pos + 12 <= png.length; pos += 12 + png.readUInt32BE(pos)) {
    types.push(png.toString("latin1", pos + 4, pos + 8));
  }
  return types;
}

/** `jpeg` with its last scan repeated `times` more times before its end marker. */
export function withRepeatedScan(jpeg: Buffer, times: number): Buffer {
  const scanStart = jpeg.lastIndexOf(Buffer.from([0xff, 0xda]));
  const end = jpeg.lastIndexOf(Buffer.from([0xff, 0xd9]));
  const scan = jpeg.subarray(scanStart, end);
  return Buffer.concat([jpeg.subarray(0, end), ...Array.from({ length: times }, () => scan), jpeg.subarray(end)]);
}

/** What one scan of a JPEG says it codes: which of the frame's components (by
 *  position), which coefficients, and from which bit down to which. */
export interface JpegScan {
  components: number[];
  first: number;
  last: number;
  high: number;
  low: number;
}

/**
 * `jpeg` up to its first scan, then `scans` in its place: each a header and a
 * byte of data, then the end marker. For a walk of the headers; what comes
 * out is not a picture a decoder would draw.
 */
export function jpegWithScans(jpeg: Buffer, scans: JpegScan[]): Buffer {
  const firstScan = jpeg.indexOf(Buffer.from([0xff, 0xda]));
  const frameAt = [0xc0, 0xc1, 0xc2].map((m) => jpeg.indexOf(Buffer.from([0xff, m]))).find((at) => at > 0 && at < firstScan)!;
  const ids = Array.from({ length: jpeg[frameAt + 9] }, (_, i) => jpeg[frameAt + 10 + 3 * i]);
  const written = scans.map(({ components, first, last, high, low }) =>
    Buffer.concat([
      jpegSegment(0xda, Buffer.from([components.length, ...components.flatMap((c) => [ids[c] ?? 0xee, 0]), first, last, (high << 4) | low])),
      Buffer.from([0x00]),
    ]),
  );
  return Buffer.concat([jpeg.subarray(0, firstScan), ...written, Buffer.from([0xff, 0xd9])]);
}

/**
 * A scan order an encoder could have written for a picture of `components`,
 * as long as asked: every component's averages in one scan, then each
 * component's detail one coefficient to a scan.
 */
export function manyScans(components: number, count: number): JpegScan[] {
  const all = Array.from({ length: components }, (_, c) => c);
  const detail = all.flatMap((c) => Array.from({ length: 63 }, (_, k) => ({ components: [c], first: k + 1, last: k + 1, high: 0, low: 0 })));
  return [{ components: all, first: 0, last: 0, high: 0, low: 0 }, ...detail].slice(0, count);
}

/** An 8-bit greyscale PNG whose pixel stream inflates to `inflated`, whatever
 *  its header says the rows take. */
export function greyPng(width: number, height: number, inflated: Buffer, options: { interlaced?: boolean; level?: number } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[12] = options.interlaced ? 1 : 0;
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(inflated, { level: options.level ?? 9 })), pngChunk("IEND")]);
}

/** One JPEG segment: a marker, its length, its body. */
export function jpegSegment(marker: number, body: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

/** `jpeg` with more segments placed right after its start marker. */
export function withJpegSegments(jpeg: Buffer, segments: Buffer[]): Buffer {
  return Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);
}

/** The segments up to a JPEG's first scan, in file order: each marker and the
 *  first bytes of its body, as text (a byte that isn't printable shows as "."). */
export function jpegSegments(jpeg: Buffer): Array<{ marker: number; starts: string }> {
  const found: Array<{ marker: number; starts: string }> = [];
  for (let pos = 2; pos + 4 <= jpeg.length && jpeg[pos] === 0xff; ) {
    const marker = jpeg[pos + 1];
    const length = jpeg.readUInt16BE(pos + 2);
    const starts = jpeg.toString("latin1", pos + 4, Math.min(pos + 2 + length, pos + 16)).replace(/[^ -~]/g, ".");
    found.push({ marker, starts });
    if (marker === 0xda) break;
    pos += 2 + length;
  }
  return found;
}

// ---- Colour profiles ----

const iccType = (text: string) => Buffer.from(`${text}\0\0\0\0`, "latin1");

/** A number as profiles store it: 16 bits each side of the point. */
function s15Fixed16(n: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeInt32BE(Math.round(n * 65536));
  return out;
}

/** An `XYZ ` element: one colour. */
export function iccXyz(x: number, y: number, z: number): Buffer {
  return Buffer.concat([iccType("XYZ "), s15Fixed16(x), s15Fixed16(y), s15Fixed16(z)]);
}

/** A `curv` element: a tone curve as a table of 16-bit points. None is a
 *  straight line; one is a gamma, in 8.8 fixed point. */
export function iccCurve(points: number[]): Buffer {
  const body = Buffer.alloc(4 + 2 * points.length);
  body.writeUInt32BE(points.length, 0);
  points.forEach((point, i) => body.writeUInt16BE(point, 4 + 2 * i));
  return Buffer.concat([iccType("curv"), body]);
}

/** A `para` element: a tone curve as one of the five functions and its numbers. */
export function iccParametric(fn: number, params: number[]): Buffer {
  return Buffer.concat([iccType("para"), Buffer.from([fn >> 8, fn & 0xff, 0, 0]), ...params.map(s15Fixed16)]);
}

/** An `A2B0` lookup table (16-bit, to XYZ) that sends every colour to one mid
 *  grey. An engine that reads a profile by this table draws a grey picture. */
export function iccGreyLut(): Buffer {
  const u16 = (...values: number[]) => {
    const out = Buffer.alloc(2 * values.length);
    values.forEach((value, i) => out.writeUInt16BE(value, 2 * i));
    return out;
  };
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1].map(s15Fixed16);
  const ramp = u16(0, 0xffff);
  // 18% grey under D50; 1.0 is stored as 0x8000.
  const grey = u16(5687, 5898, 4866);
  return Buffer.concat([
    iccType("mft2"),
    Buffer.from([3, 3, 2, 0]), // three channels in, three out, two grid points a side
    ...identity,
    u16(2, 2), // entries in each input table, and in each output table
    ramp, ramp, ramp,
    ...Array.from({ length: 8 }, () => grey),
    ramp, ramp, ramp,
  ]);
}

/** Display P3: its primaries, and the tone curve it shares with sRGB. */
export function displayP3Tags(): Array<[name: string, element: Buffer]> {
  const curve = iccParametric(3, [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045]);
  return [
    ["rXYZ", iccXyz(0.51512, 0.2412, -0.00105)],
    ["gXYZ", iccXyz(0.29198, 0.69225, 0.04189)],
    ["bXYZ", iccXyz(0.1571, 0.06657, 0.78407)],
    ["rTRC", curve],
    ["gTRC", curve],
    ["bTRC", curve],
  ];
}

/** A profile holding `tags`, in the order given. `head` is what its header
 *  says it is: by default a version 4 display profile from RGB to XYZ. */
export function iccProfile(
  tags: Array<[name: string, element: Buffer]>,
  head: { major?: number; deviceClass?: string; space?: string; pcs?: string } = {},
): Buffer {
  const table = Buffer.alloc(4 + 12 * tags.length);
  table.writeUInt32BE(tags.length, 0);
  const body: Buffer[] = [];
  let offset = 128 + table.length;
  tags.forEach(([name, element], i) => {
    table.write(name, 4 + 12 * i, "latin1");
    table.writeUInt32BE(offset, 8 + 12 * i);
    table.writeUInt32BE(element.length, 12 + 12 * i);
    const padded = Math.ceil(element.length / 4) * 4;
    body.push(element, Buffer.alloc(padded - element.length));
    offset += padded;
  });
  const header = Buffer.alloc(128);
  header.writeUInt32BE(offset, 0);
  header.writeUInt32BE(((head.major ?? 4) << 24) | 0x00400000, 8);
  header.write(`${head.deviceClass ?? "mntr"}${head.space ?? "RGB "}${head.pcs ?? "XYZ "}`, 12, "latin1");
  header.write("acsp", 36, "latin1");
  header.writeUInt32BE(0x0000f6d6, 68); // the D50 illuminant
  header.writeUInt32BE(0x00010000, 72);
  header.writeUInt32BE(0x0000d32d, 76);
  return Buffer.concat([header, table, ...body]);
}

/** The tags of a profile, in table order: each name and its element. */
export function iccTags(profile: Buffer): Array<[name: string, element: Buffer]> {
  return Array.from({ length: profile.readUInt32BE(128) }, (_, i) => {
    const at = 132 + 12 * i;
    const offset = profile.readUInt32BE(at + 4);
    return [profile.toString("latin1", at, at + 4), profile.subarray(offset, offset + profile.readUInt32BE(at + 8))];
  });
}

/** The segment a JPEG carries a profile in: number `index` of `count`. */
export function jpegProfileSegment(profile: Buffer, index = 1, count = 1): Buffer {
  return jpegSegment(0xe2, Buffer.concat([Buffer.from("ICC_PROFILE\0", "latin1"), Buffer.from([index, count]), profile]));
}

/** The chunk a PNG carries a profile in. */
export function iccpChunk(profile: Buffer): Buffer {
  return pngChunk("iCCP", Buffer.concat([Buffer.from("icc\0\0", "latin1"), deflateSync(profile)]));
}
