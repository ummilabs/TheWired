/**
 * The one kind of colour profile a resized picture keeps, rebuilt.
 *
 * A picture tagged Display P3 or Adobe RGB stores different numbers for the
 * same colour than an sRGB one, and its profile says how to read them. Leave
 * the profile out and every colour shifts: sRGB red stored as Display P3 is
 * (234, 51, 35). So a resize has to apply it. But a profile is a program for
 * the colour engine, and one somebody else wrote: lookup tables, and chains of
 * curves the engine walks for every point of a grid, a minute's work in 60 KB
 * that nothing can interrupt.
 *
 * Nearly every profile a real picture carries is the plain kind: three
 * primaries and a tone curve for each (sRGB, Display P3, Adobe RGB, ProPhoto,
 * most monitor profiles), or for a greyscale picture one tone curve. The
 * engine turns that into one matrix and three tables, in the same short time
 * whatever the numbers are. `plainProfile` reads those values out of a profile
 * and writes a new profile that holds nothing else. The engine is given that
 * one, and never a byte of the original's header, tag table or other tags.
 *
 * Anything else (a profile built on lookup tables, a CMYK one, one for
 * another kind of picture than it came with) gives null, and the picture is
 * drawn as if it had no profile.
 *
 * Even a plain profile costs the engine time for every pixel, four times as
 * much when the picture has 16 bits a sample and the curve is close to a
 * straight line (4 s for 15 million pixels). So the engine is never given the
 * upload: the caller decodes and shrinks that with no profile at all, and
 * `tagPng` puts the rebuilt profile on the small picture that comes out.
 */
import { crc32, deflateSync } from "node:zlib";

/** Where the tag table starts: a count, then 12 bytes a tag. */
const TAG_TABLE = 128;
/** More tags than this and the colour engine refuses the profile too. */
const MAX_TAGS = 100;
/** A curve stored as a table: calibrations write up to this many points. */
const MAX_CURVE_POINTS = 4096;
/** How many numbers each parametric curve type takes. */
const PARAMETRIC_PARAMS = [1, 3, 4, 5, 7];

const PRIMARIES = ["rXYZ", "gXYZ", "bXYZ"];
const CURVES = ["rTRC", "gTRC", "bTRC"];
const GREY_CURVE = "kTRC";
/** What a profile of each kind says its device values are, and that it
 *  connects them to XYZ. */
const SPACES = { rgb: "RGB XYZ ", grey: "GRAYXYZ " };

/** The white every profile is measured against (D50), as a header states it. */
const WHITE = [0xf6d6, 0x10000, 0xd32d];
/** sRGB's red and green, measured against that white. */
const RED = [0x6fa2, 0x38f5, 0x0390];
const GREEN = [0x6299, 0xb785, 0x18da];

const type = (text: string) => Buffer.from(`${text}\0\0\0\0`, "latin1");

/** An `XYZ ` element holding three numbers. */
function xyz(numbers: number[]): Buffer {
  const element = Buffer.alloc(20);
  element.write("XYZ ", "latin1");
  numbers.forEach((n, i) => element.writeInt32BE(n, 8 + 4 * i));
  return element;
}

/** The three numbers of an `XYZ ` element, as a new element. */
function primary(element: Buffer): Buffer | null {
  if (element.length < 20 || element.toString("latin1", 0, 4) !== "XYZ ") return null;
  return Buffer.concat([type("XYZ "), element.subarray(8, 20)]);
}

/** A tone curve, as a new element: a table of points (none is a straight line,
 *  one a gamma) or one of the five parametric functions. */
function curve(element: Buffer): Buffer | null {
  if (element.length < 12) return null;
  const kind = element.toString("latin1", 0, 4);
  if (kind === "curv") {
    const points = element.readUInt32BE(8);
    if (points > MAX_CURVE_POINTS || element.length < 12 + 2 * points) return null;
    return Buffer.concat([type("curv"), element.subarray(8, 12 + 2 * points)]);
  }
  if (kind === "para") {
    const fn = element.readUInt16BE(8);
    const params = PARAMETRIC_PARAMS[fn];
    if (params === undefined || element.length < 12 + 4 * params) return null;
    return Buffer.concat([type("para"), Buffer.from([0, fn, 0, 0]), element.subarray(12, 12 + 4 * params)]);
  }
  return null;
}

/**
 * A new profile holding only the primaries and tone curves of `profile`, or
 * null when `profile` isn't a profile for a `colour` picture that has them.
 * The result is what may be handed to the colour engine; `profile` itself
 * never is.
 *
 * The result is always a profile for three channels, because that is how a
 * resized picture reaches the engine, a greyscale one as three equal channels.
 * For those a grey profile's one curve is given to all three, with primaries
 * that add up to white: equal channels then come out as the curve's value
 * times white, which is all a grey profile says.
 */
export function plainProfile(profile: Buffer, colour: "rgb" | "grey"): Buffer | null {
  if (profile.length < TAG_TABLE + 4) return null;
  const size = profile.readUInt32BE(0);
  if (size > profile.length) return null;
  const major = profile[8];
  if (major !== 2 && major !== 4) return null;
  if (profile.toString("latin1", 36, 40) !== "acsp") return null;
  if (profile.toString("latin1", 16, 24) !== SPACES[colour]) return null;

  const wanted = colour === "rgb" ? [...PRIMARIES, ...CURVES] : [GREY_CURVE];
  const tags = profile.readUInt32BE(TAG_TABLE);
  if (tags > MAX_TAGS || TAG_TABLE + 4 + 12 * tags > size) return null;
  const found = new Map<string, Buffer>();
  for (let i = 0; i < tags; i += 1) {
    const at = TAG_TABLE + 4 + 12 * i;
    const name = profile.toString("latin1", at, at + 4);
    if (!wanted.includes(name)) continue;
    // Named twice: there is no telling which one a reader would take.
    if (found.has(name)) return null;
    const offset = profile.readUInt32BE(at + 4);
    const length = profile.readUInt32BE(at + 8);
    if (offset + length > size) return null;
    found.set(name, profile.subarray(offset, offset + length));
  }

  const rebuilt = (name: string, make: (element: Buffer) => Buffer | null) => (found.has(name) ? make(found.get(name)!) : null);
  let elements: Array<Buffer | null>;
  if (colour === "rgb") {
    elements = [...PRIMARIES.map((name) => rebuilt(name, primary)), ...CURVES.map((name) => rebuilt(name, curve))];
  } else {
    const grey = rebuilt(GREY_CURVE, curve);
    const blue = WHITE.map((white, i) => white - RED[i] - GREEN[i]);
    elements = [xyz(RED), xyz(GREEN), xyz(blue), grey, grey, grey];
  }

  // A header of our own, a table of six tags, the six elements.
  const names = [...PRIMARIES, ...CURVES];
  const table = Buffer.alloc(4 + 12 * names.length);
  table.writeUInt32BE(names.length, 0);
  const body: Buffer[] = [];
  let offset = TAG_TABLE + table.length;
  for (const [i, name] of names.entries()) {
    const element = elements[i];
    if (!element) return null;
    table.write(name, 4 + 12 * i, "latin1");
    table.writeUInt32BE(offset, 8 + 12 * i);
    table.writeUInt32BE(element.length, 12 + 12 * i);
    // Elements start on a four-byte boundary.
    const padded = Math.ceil(element.length / 4) * 4;
    body.push(element, Buffer.alloc(padded - element.length));
    offset += padded;
  }
  const header = Buffer.alloc(TAG_TABLE);
  header.writeUInt32BE(offset, 0);
  // Version 2.4 or 4.4, as the original was: the engine treats the two
  // generations' black point differently.
  header.writeUInt32BE(major === 4 ? 0x04400000 : 0x02400000, 8);
  header.write(`mntr${SPACES.rgb}`, 12, "latin1");
  header.write("acsp", 36, "latin1");
  WHITE.forEach((n, i) => header.writeUInt32BE(n, 68 + 4 * i));
  return Buffer.concat([header, table, ...body]);
}

/** Where a PNG's header chunk ends: the signature, then a chunk of 13 bytes. */
const PNG_HEADER_END = 8 + 12 + 13;

/**
 * `png` with `profile` as its colour profile: an `iCCP` chunk right after the
 * header, where a decoder looks for one. Both must be this server's own work:
 * a PNG it has just written, which has no profile yet, and a profile from
 * `plainProfile`.
 */
export function tagPng(png: Buffer, profile: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from("iCCPicc\0\0", "latin1"), deflateSync(profile)]);
  const chunk = Buffer.alloc(typed.length + 8);
  chunk.writeUInt32BE(typed.length - 4, 0);
  typed.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typed), typed.length + 4);
  return Buffer.concat([png.subarray(0, PNG_HEADER_END), chunk, png.subarray(PNG_HEADER_END)]);
}
