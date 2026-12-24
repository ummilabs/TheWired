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
 *    second picture, a gain map) is decoded by some loaders as well. A hundred
 *    scans are enough when each sends the decoder over every coefficient
 *    again: 6 s for a 144 KB file;
 *  - a PNG's pixel stream may run on after its last row, and a decoder inflates
 *    the rest to throw it away: 10 MB of it is 10 GB, and more than a second;
 *  - a colour profile is a program for the colour engine: 130 KB of lookup
 *    tables takes it a minute to set up, and nothing can interrupt it.
 *
 * So both are rebuilt from the parts that make their pixels. The PNG keeps
 * its header, palette, transparency and pixel data; the JPEG its tables,
 * frame, scans and the three application segments that say how to read them
 * (JFIF, Adobe, and EXIF for the orientation), cut at its end marker and
 * refused past MAX_JPEG_SCANS, or when its scans don't follow one another the
 * way an encoder writes them. A PNG with more pixel data than its rows could
 * take is refused too, and `pixelStreamFits` measures the stream itself. Both
 * report their size and how many bytes a decode holds per pixel.
 *
 * The decoder must not see a marker or chunk this file didn't. What it gets is
 * built here, piece by piece, and the JPEG walk refuses whatever it can't
 * place (a marker it doesn't know, bytes between segments, a file with no end
 * marker), because a decoder that skips such bytes to the next marker would
 * find scans that were never counted here.
 *
 * The colour profile is never in that copy. When the file carries exactly one
 * of a size worth looking at, its bytes are handed back beside it (`profile`)
 * for the caller to judge; lib/colourProfile.ts turns the plain kind into a
 * profile that is safe to give the colour engine.
 */
import { createInflate, inflateSync } from "node:zlib";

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
  /** What the stored samples are: one grey value a pixel, three of colour (a
   *  PNG's palette included), or anything else (a four-colour JPEG). */
  colour: "grey" | "rgb" | "other";
  /** Bits a sample once decoded. Only a PNG has 16. */
  depth: 8 | 16;
  /** The bytes to hand to the decoder. */
  data: Buffer;
  /** A PNG's pixel data: the pieces of its compressed stream, and how many
   *  bytes its rows are once inflated. */
  stream?: { parts: Buffer[]; rowBytes: number };
  /** The colour profile the file carries, as stored (a PNG's inflated), or
   *  null: none, more than one, one split over several JPEG segments, or one
   *  larger than MAX_PROFILE_BYTES. Untrusted, and no part of `data`. */
  profile: Buffer | null;
}

/** libjpeg-turbo writes ten scans for a progressive picture; libvips refuses
 *  past a hundred when it is strict. */
export const MAX_JPEG_SCANS = 100;
/** Chunks in a PNG, segments in a JPEG. An encoder writes a few hundred at
 *  most; a file made of nothing but empty ones costs this walk time and memory. */
export const MAX_PARTS = 8192;
/** Orientation lives in `eXIf`; nothing larger than this is needed for it. */
const MAX_EXIF_BYTES = 64 * 1024;
/** The profiles worth keeping (three primaries and their curves) are a few
 *  hundred bytes, a few kilobytes with their descriptions; the largest curves
 *  a calibration writes bring one to about 25 KB. A PNG's is inflated no
 *  further than this; a JPEG's is one segment, which can't hold as much. */
export const MAX_PROFILE_BYTES = 64 * 1024;
/** What a PNG's pixel data may take beyond a quarter more than its rows: room
 *  for the stream's own header and for a very small picture's overheads. */
export const MAX_PNG_STREAM_SLACK = 4096;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The chunks that make a PNG's pixels. Animation, text, profiles, gamma and
 *  private chunks are dropped. */
const PNG_PIXEL_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
/** Channels a decoder produces per PNG colour type (a palette becomes RGBA). */
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 4, 4: 2, 6: 4 };
/** Samples a pixel takes in the file, per colour type (a palette's is its index). */
const PNG_STORED_SAMPLES: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/** An interlaced PNG is stored as seven smaller pictures: for each, the first
 *  column and row it takes, then every how many. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];
/** A 16-bit sample is two bytes in the file and, measured, costs the decode
 *  and resize half as much again as two 8-bit ones. */
const PNG_16_BIT_SAMPLE_BYTES = 3;

/** The bytes a PNG's rows take before compression: each row's samples and the
 *  byte that says how it was filtered. */
function pngRowBytes(width: number, height: number, bitsPerPixel: number, interlaced: boolean): number {
  const rows = (w: number, h: number) => (w > 0 && h > 0 ? h * (1 + Math.ceil((w * bitsPerPixel) / 8)) : 0);
  if (!interlaced) return rows(width, height);
  return ADAM7.reduce((sum, [x, y, dx, dy]) => sum + rows(Math.ceil((width - x) / dx), Math.ceil((height - y) / dy)), 0);
}

/** The profile inside an `iCCP` chunk's body: a name, a zero, the compression
 *  method (always 0), then the profile deflated. Null when it isn't that, or
 *  inflates past the limit. */
function pngProfile(body: Buffer): Buffer | null {
  // Deflate never makes a profile of the size we keep longer than this. A
  // longer body is padding: megabytes of empty blocks inflate to nothing, and
  // take a tenth of a second of this thread to walk.
  if (body.length > MAX_PROFILE_BYTES + 128) return null;
  const nameEnd = body.indexOf(0);
  if (nameEnd < 1 || nameEnd > 79 || body[nameEnd + 1] !== 0) return null;
  try {
    return inflateSync(body.subarray(nameEnd + 2), { maxOutputLength: MAX_PROFILE_BYTES });
  } catch {
    return null;
  }
}

function inspectPng(buf: Buffer): RasterInfo | null {
  const kept: Buffer[] = [PNG_SIGNATURE];
  /** The bodies of the `iCCP` chunks met before the pixel data. */
  const profiles: Buffer[] = [];
  let pixelsSeen = false;
  /** The pixel data met so far, and its length. */
  const pixels: Buffer[] = [];
  let pixelBytes = 0;
  let header: { width: number; height: number; channels: number; depth: number; rowBytes: number } | null = null;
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
      const colourType = buf[pos + 17];
      const channels = PNG_CHANNELS[colourType];
      const interlace = buf[pos + 20];
      if (width < 1 || height < 1 || !channels || ![1, 2, 4, 8, 16].includes(depth) || interlace > 1) return null;
      const rowBytes = pngRowBytes(width, height, PNG_STORED_SAMPLES[colourType] * depth, interlace === 1);
      header = { width, height, channels, depth, rowBytes };
    }
    if (type === "tRNS") transparency = true;
    if (type === "IDAT") {
      pixelsSeen = true;
      pixels.push(buf.subarray(pos + 8, end - 4));
      pixelBytes += length;
      // Deflate adds five bytes to every 64 KB it can't compress; the crudest
      // encoder, a block to a row, stays under a quarter more. Beyond that the
      // stream holds something other than this picture's rows.
      if (pixelBytes > header.rowBytes * 1.25 + MAX_PNG_STREAM_SLACK) return null;
    }
    if (type === "iCCP" && !pixelsSeen) profiles.push(buf.subarray(pos + 8, end - 4));
    if (PNG_PIXEL_CHUNKS.has(type) || (type === "eXIf" && length <= MAX_EXIF_BYTES)) kept.push(buf.subarray(pos, end));
    if (type === "IEND") {
      const channels = header.channels + (transparency && header.channels % 2 === 1 ? 1 : 0);
      const deep = header.depth === 16;
      const bytesPerPixel = channels * (deep ? PNG_16_BIT_SAMPLE_BYTES : 1);
      const profile = profiles.length === 1 ? pngProfile(profiles[0]) : null;
      return {
        format: "png",
        width: header.width,
        height: header.height,
        bytesPerPixel,
        shrinksOnLoad: false,
        // Greyscale with or without alpha; a palette holds colours.
        colour: header.channels < 3 ? "grey" : "rgb",
        depth: deep ? 16 : 8,
        data: Buffer.concat(kept),
        stream: { parts: pixels, rowBytes: header.rowBytes },
        profile,
      };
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
/** A colour profile travels in APP2 segments that start with this, then the
 *  segment's number and how many there are. */
const JPEG_PROFILE = Buffer.from("ICC_PROFILE\0", "latin1");
const APP2 = 0xe2;
/** A block's coefficients: the first is its average, the rest its detail. */
const COEFFICIENTS = 64;
/** The lowest bit a scan may stop at, by the decoder's own check. */
const MAX_BIT_POSITION = 13;

/**
 * Whether a scan may code coefficients `first`..`last` of a component now,
 * from bit `high` down to bit `low`, and if so notes that it has. `reached`
 * holds, for each coefficient, the bit it has been coded down to (-1: not yet).
 *
 * These are the rules an encoder's scan script has to pass. A coefficient is
 * coded once, down to some bit, then refined one bit at a time, each bit once;
 * detail comes after the average. A decoder only warns when a file breaks
 * them, and then walks every block again for each scan that starts a band
 * over: seven rounds of that fit in a hundred scans.
 */
function claim(reached: Int8Array, first: number, last: number, high: number, low: number): boolean {
  if (first > 0 && reached[0] < 0) return false;
  for (let k = first; k <= last; k += 1) {
    if (reached[k] < 0 ? high !== 0 : high !== reached[k] || low !== high - 1) return false;
    reached[k] = low;
  }
  return true;
}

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
  let frame: { width: number; height: number; components: number; planes: number; sequential: boolean; ids: number[] } | null = null;
  /** What the scans so far have coded, 64 entries a component (see `claim`). */
  let reached: Int8Array[] = [];
  let scans = 0;
  /** Every component is in the first scan: the picture can be decoded as it is read. */
  let oneScan = false;
  /** The file without the segments left out: `buf` up to `from` is in `kept`. */
  const kept: Buffer[] = [];
  let from = 0;
  /** The profile segments met before the first scan: each one's number, count and bytes. */
  const profiles: Buffer[] = [];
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
      // One segment that says it is the first of one. A profile of the kind we
      // keep fits in one; a split one is left out with the rest.
      const whole = profiles.length === 1 && profiles[0][0] === 1 && profiles[0][1] === 1;
      const profile = whole ? profiles[0].subarray(2) : null;
      const colour = frame.components === 1 ? "grey" : frame.components === 3 ? "rgb" : "other";
      return { format: "jpeg", width: frame.width, height: frame.height, bytesPerPixel, shrinksOnLoad, colour, depth: 8, data, profile };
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
      const ids: number[] = [];
      for (let i = 0; i < components; i += 1) {
        const across = buf[pos + 9 + 3 * i] >> 4;
        const down = buf[pos + 9 + 3 * i] & 0x0f;
        if (across < 1 || across > 4 || down < 1 || down > 4) return null;
        samples += across * down;
        widest = Math.max(widest, across);
        tallest = Math.max(tallest, down);
        ids.push(buf[pos + 8 + 3 * i]);
      }
      frame = { width, height, components, planes: samples / (widest * tallest), sequential: marker !== JPEG_PROGRESSIVE, ids };
      reached = ids.map(() => new Int8Array(COEFFICIENTS).fill(-1));
    }
    if (isExtra(marker)) {
      const body = buf.subarray(pos + 2, pos + length);
      const keep = KEPT_APPLICATION_DATA.some(([m, starts]) => m === marker && body.subarray(0, starts.length).equals(starts));
      const isProfile = marker === APP2 && body.length >= JPEG_PROFILE.length + 2 && body.subarray(0, JPEG_PROFILE.length).equals(JPEG_PROFILE);
      if (isProfile && scans === 0) profiles.push(body.subarray(JPEG_PROFILE.length));
      if (!keep) {
        kept.push(buf.subarray(from, start));
        from = pos + length;
      }
    }
    pos += length;
    if (marker === SOS) {
      // How many components, each one's id and tables, then what the scan
      // codes of them: which coefficients, and from which bit to which.
      const at = pos - length + 2;
      const count = buf[at];
      if (!frame || count < 1 || count > frame.components || length !== 6 + 2 * count) return null;
      scans += 1;
      if (scans > MAX_JPEG_SCANS) return null;
      if (scans === 1) oneScan = count === frame.components;
      let first = buf[at + 1 + 2 * count];
      let last = buf[at + 2 + 2 * count];
      let high = buf[at + 3 + 2 * count] >> 4;
      let low = buf[at + 3 + 2 * count] & 0x0f;
      if (frame.sequential) {
        // A sequential scan codes its components whole, whatever these say.
        [first, last, high, low] = [0, COEFFICIENTS - 1, 0, 0];
      } else {
        // The decoder's own errors: averages and detail never in one scan,
        // detail one component at a time.
        const band = first === 0 ? last === 0 : first <= last && last < COEFFICIENTS && count === 1;
        if (!band || low > MAX_BIT_POSITION) return null;
      }
      for (let i = 0; i < count; i += 1) {
        const component = frame.ids.indexOf(buf[at + 1 + 2 * i]);
        if (component < 0 || !claim(reached[component], first, last, high, low)) return null;
      }
      pos = endOfScanData(buf, pos);
    }
  }
  // No end marker: the file is cut short.
  return null;
}

/** What `buf` is, or null: not a JPEG or PNG, or not one we should decode. */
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

/** How much of a PNG's inflated pixel stream is handed over at a time. */
const INFLATE_CHUNK_BYTES = 1024 * 1024;

/**
 * Whether a PNG's pixel stream ends where its rows do. A decoder that has its
 * last row inflates whatever the stream still holds, to throw it away, and
 * 10 MB of that is 10 GB. Nothing short of inflating the stream finds its
 * end, so this does, on another thread, keeping none of it, and stops at the
 * first byte past the rows. True for a JPEG, which has no such stream, and
 * for a stream that is damaged or short: the decoder says so itself.
 */
export async function pixelStreamFits(info: RasterInfo): Promise<boolean> {
  const { stream } = info;
  if (!stream) return true;
  const inflate = createInflate({ chunkSize: INFLATE_CHUNK_BYTES });
  for (const part of stream.parts) inflate.write(part);
  inflate.end();
  let inflated = 0;
  try {
    for await (const chunk of inflate) {
      inflated += (chunk as Buffer).length;
      if (inflated > stream.rowBytes) return false;
    }
  } catch {
    // Not a stream a decoder will read to its end either.
  }
  return true;
}
