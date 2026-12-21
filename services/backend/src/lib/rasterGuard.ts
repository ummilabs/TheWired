/**
 * What an untrusted JPEG or PNG will cost to decode, read from its own bytes
 * before any decoder sees it, and a copy of it with everything a decoder
 * doesn't need for the pixels left out.
 *
 * A picture's file size says little about that cost:
 *  - a PNG's text and profile chunks (`zTXt`, `iTXt`, `iCCP`) are compressed,
 *    and a decoder inflates every one of them: a 4 MB file can hold gigabytes;
 *  - its pixel data is compressed too: 31 KB can be 16000 px square;
 *  - a progressive JPEG can carry hundreds of thousands of tiny scans, each a
 *    pass over the whole picture, and whatever follows its end marker (a
 *    second picture, a gain map) is decoded by some loaders as well;
 *  - a colour profile is a program for the colour engine: 130 KB of lookup
 *    tables takes it a minute to set up, and nothing can interrupt it.
 *
 * So both are rebuilt from the parts that make their pixels. The PNG keeps
 * its header, palette, transparency and pixel data; the JPEG its tables,
 * frame, scans and the three application segments that say how to read them
 * (JFIF, Adobe, and EXIF for the orientation), cut at its end marker and
 * refused past MAX_JPEG_SCANS. Both report their size and how many bytes a
 * decode holds per pixel.
 *
 * The decoder must not see a marker or chunk this file didn't. What it gets is
 * built here, piece by piece, and the JPEG walk refuses whatever it can't
 * place (a marker it doesn't know, bytes between segments, a file with no end
 * marker), because a decoder that skips such bytes to the next marker would
 * find scans that were never counted here.
 */

export interface RasterInfo {
  format: "jpeg" | "png";
  width: number;
  height: number;
  /** Bytes a decode holds for one pixel of the picture at full size. Not
   *  always whole: a JPEG's colour planes are often stored at half size. */
  bytesPerPixel: number;
  /** A sequential JPEG in one scan: a decoder can shrink it by 2, 4 or 8 as it
   *  reads, and never holds it at full size. Everything else is decoded whole. */
  shrinksOnLoad: boolean;
  /** The bytes to hand to the decoder. */
  data: Buffer;
}

/** libjpeg-turbo writes ten scans for a progressive picture; libvips refuses
 *  past a hundred when it is strict. */
export const MAX_JPEG_SCANS = 100;
/** Chunks in a PNG, segments in a JPEG. An encoder writes a few hundred at
 *  most; a file made of nothing but empty ones costs this walk time and memory. */
export const MAX_PARTS = 8192;
/** Orientation lives in `eXIf`; nothing larger than this is needed for it. */
const MAX_EXIF_BYTES = 64 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The chunks that make a PNG's pixels. Animation, text, profiles, gamma and
 *  private chunks are dropped. */
const PNG_PIXEL_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
/** Channels a decoder produces per PNG colour type (a palette becomes RGBA). */
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 4, 4: 2, 6: 4 };
/** A 16-bit sample is two bytes in the file and, measured, costs the decode
 *  and resize half as much again as two 8-bit ones. */
const PNG_16_BIT_SAMPLE_BYTES = 3;

function inspectPng(buf: Buffer): RasterInfo | null {
  const kept: Buffer[] = [PNG_SIGNATURE];
  let header: { width: number; height: number; channels: number; bytesPerSample: number } | null = null;
  /** A `tRNS` chunk gives greyscale and RGB pictures an alpha channel. */
  let transparency = false;
  let parts = 0;
  let pos = PNG_SIGNATURE.length;
  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const end = pos + 12 + length;
    parts += 1;
    if (end > buf.length || parts > MAX_PARTS) return null;
    if (header && type === "IHDR") return null;
    if (!header) {
      if (type !== "IHDR" || length !== 13) return null;
      const width = buf.readUInt32BE(pos + 8);
      const height = buf.readUInt32BE(pos + 12);
      const depth = buf[pos + 16];
      const channels = PNG_CHANNELS[buf[pos + 17]];
      if (width < 1 || height < 1 || !channels || ![1, 2, 4, 8, 16].includes(depth)) return null;
      header = { width, height, channels, bytesPerSample: depth === 16 ? PNG_16_BIT_SAMPLE_BYTES : 1 };
    }
    if (type === "tRNS") transparency = true;
    if (PNG_PIXEL_CHUNKS.has(type) || (type === "eXIf" && length <= MAX_EXIF_BYTES)) kept.push(buf.subarray(pos, end));
    if (type === "IEND") {
      const channels = header.channels + (transparency && header.channels % 2 === 1 ? 1 : 0);
      const bytesPerPixel = channels * header.bytesPerSample;
      return { format: "png", width: header.width, height: header.height, bytesPerPixel, shrinksOnLoad: false, data: Buffer.concat(kept) };
    }
    pos = end;
  }
  // No end chunk: the file is cut short.
  return null;
}

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
/** Frame headers we decode: baseline and extended sequential (0xC0, 0xC1) and
 *  progressive (0xC2), all Huffman-coded. Lossless, hierarchical and
 *  arithmetic-coded frames are not on this list, so they are refused. */
const JPEG_SEQUENTIAL = new Set([0xc0, 0xc1]);
const JPEG_PROGRESSIVE = 0xc2;
/** Huffman tables, quantization tables and the restart interval. */
const isTable = (marker: number) => marker === 0xc4 || marker === 0xdb || marker === 0xdd;
/** Application data (0xE0–0xEF) and comments (0xFE): nothing in them makes a
 *  pixel, and all but the three in KEPT_APPLICATION_DATA are left out. */
const isExtra = (marker: number) => (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
/** What a decoder reads to interpret the pixels: JFIF and Adobe say which
 *  colour space the components are in, EXIF which way up the picture is. A
 *  colour profile, XMP, a second picture's index and the rest are dropped. */
const KEPT_APPLICATION_DATA: Array<[marker: number, starts: Buffer]> = [
  [0xe0, Buffer.from("JFIF\0", "latin1")],
  [0xe1, Buffer.from("Exif\0\0", "latin1")],
  [0xee, Buffer.from("Adobe", "latin1")],
];

/** Where the entropy-coded data that starts at `pos` ends: the next marker
 *  that isn't a stuffed zero, a restart or a fill byte. */
function endOfScanData(buf: Buffer, pos: number): number {
  for (;;) {
    let at = buf.indexOf(0xff, pos);
    if (at < 0) return buf.length;
    // A run of 0xFF is fill; what follows the last one says what it is.
    while (at + 1 < buf.length && buf[at + 1] === 0xff) at += 1;
    if (at + 1 >= buf.length) return buf.length;
    const next = buf[at + 1];
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) pos = at + 2;
    else return at;
  }
}

function inspectJpeg(buf: Buffer): RasterInfo | null {
  /** `planes` is how many full-size planes its components add up to: 3 for
   *  colour stored at full size (4:4:4), 1.5 with halved chroma (4:2:0). */
  let frame: { width: number; height: number; components: number; planes: number; sequential: boolean } | null = null;
  let scans = 0;
  /** Every component is in the first scan: the picture can be decoded as it is read. */
  let oneScan = false;
  /** The file without the segments left out: `buf` up to `from` is in `kept`. */
  const kept: Buffer[] = [];
  let from = 0;
  let parts = 0;
  let pos = 2;
  while (pos + 2 <= buf.length) {
    if (buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1];
    if (marker === 0xff) {
      pos += 1; // a fill byte before the marker
      continue;
    }
    const start = pos;
    pos += 2;
    if (marker === EOI) {
      if (!frame || scans === 0) return null;
      kept.push(buf.subarray(from, pos));
      // A sequential picture in one scan is decoded straight to pixels, one
      // byte a component. Any other keeps every coefficient it has read, two
      // bytes each, until its last scan.
      const shrinksOnLoad = frame.sequential && oneScan && scans === 1;
      const bytesPerPixel = shrinksOnLoad ? frame.components : frame.planes * 2;
      const data = kept.length === 1 ? kept[0] : Buffer.concat(kept);
      return { format: "jpeg", width: frame.width, height: frame.height, bytesPerPixel, shrinksOnLoad, data };
    }
    const isFrame = JPEG_SEQUENTIAL.has(marker) || marker === JPEG_PROGRESSIVE;
    if (!isFrame && marker !== SOS && !isTable(marker) && !isExtra(marker)) return null;
    parts += 1;
    if (pos + 2 > buf.length || parts > MAX_PARTS) return null;
    const length = buf.readUInt16BE(pos);
    if (length < 2 || pos + length > buf.length) return null;
    if (isFrame) {
      // A second frame is a hierarchical file, or a second picture with no end
      // marker before it.
      if (frame || length < 8) return null;
      const height = buf.readUInt16BE(pos + 3);
      const width = buf.readUInt16BE(pos + 5);
      const components = buf[pos + 7];
      if (width < 1 || height < 1 || components < 1 || components > 4 || length !== 8 + 3 * components) return null;
      // Each component says how many samples it has across and down, 1 to 4,
      // for every block of the most finely sampled one.
      let samples = 0;
      let widest = 1;
      let tallest = 1;
      for (let i = 0; i < components; i += 1) {
        const across = buf[pos + 9 + 3 * i] >> 4;
        const down = buf[pos + 9 + 3 * i] & 0x0f;
        if (across < 1 || across > 4 || down < 1 || down > 4) return null;
        samples += across * down;
        widest = Math.max(widest, across);
        tallest = Math.max(tallest, down);
      }
      frame = { width, height, components, planes: samples / (widest * tallest), sequential: marker !== JPEG_PROGRESSIVE };
    }
    if (isExtra(marker)) {
      const body = buf.subarray(pos + 2, pos + length);
      const keep = KEPT_APPLICATION_DATA.some(([m, starts]) => m === marker && body.subarray(0, starts.length).equals(starts));
      if (!keep) {
        kept.push(buf.subarray(from, start));
        from = pos + length;
      }
    }
    pos += length;
    if (marker === SOS) {
      if (!frame || length < 3) return null;
      scans += 1;
      if (scans > MAX_JPEG_SCANS) return null;
      if (scans === 1) oneScan = buf[pos - length + 2] === frame.components;
      pos = endOfScanData(buf, pos);
    }
  }
  // No end marker: the file is cut short.
  return null;
}

/** What `buf` is, or null: not a JPEG or PNG, or not one a card should decode. */
export function inspectRaster(buf: Buffer): RasterInfo | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === SOI && buf[2] === 0xff) return inspectJpeg(buf);
  if (buf.length > 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return inspectPng(buf);
  return null;
}

/**
 * The bytes a decode holds while it reads `info` to fill a square of `box`
 * px, cropped to cover it. A sequential JPEG is shrunk as it is read, by the
 * largest of 8, 4 and 2 that leaves its short side more than `box`.
 */
export function decodeBytes(info: RasterInfo, box: number): number {
  let shrink = 1;
  if (info.shrinksOnLoad) {
    const ratio = Math.min(info.width, info.height) / box;
    shrink = ratio > 8 ? 8 : ratio > 4 ? 4 : ratio > 2 ? 2 : 1;
  }
  return Math.ceil(info.width / shrink) * Math.ceil(info.height / shrink) * info.bytesPerPixel;
}
