/**
 * Hand-built JPEG and PNG files for the tests of lib/rasterGuard.ts and the
 * preview cards' pictures: files that are small on disk and costly to decode.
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
