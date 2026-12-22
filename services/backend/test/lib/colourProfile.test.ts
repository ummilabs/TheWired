/**
 * lib/colourProfile.ts: the one kind of colour profile a resized picture
 * keeps (three primaries and three tone curves, or a grey picture's one
 * curve), written out again with nothing else in it, and put on the small
 * picture a resize makes. Any other profile gives null. No database.
 */
import { describe, it, expect } from "vitest";
import sharp from "sharp";
import { plainProfile, tagPng } from "../../src/lib/colourProfile.js";
import {
  displayP3Tags,
  iccCurve,
  iccGreyLut,
  iccParametric,
  iccProfile,
  iccTags,
  iccXyz,
  iccpChunk,
  jpegProfileSegment,
  pngChunkTypes,
  withJpegSegments,
  withPngChunks,
} from "../helpers/rasters.js";

const NAMES = ["rXYZ", "gXYZ", "bXYZ", "rTRC", "gTRC", "bTRC"];
/** A grey profile's one tag: here a gamma of 1.8, as a Mac tags a greyscale picture. */
const GREY_TAGS: Array<[string, Buffer]> = [["kTRC", iccCurve([0x01cd])]];

/** Display P3 with one tag swapped for another element (or, with null, left out). */
function p3With(name: string, element: Buffer | null) {
  return displayP3Tags().flatMap(([n, e]): Array<[string, Buffer]> => (n !== name ? [[n, e]] : element ? [[n, element]] : []));
}

/** The first pixel of a flat picture stored as (234, 51, 35), which is sRGB
 *  red in Display P3 numbers, read by the colour engine through `profile`. */
async function readThrough(profile: Buffer): Promise<number[]> {
  const stored = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 234, g: 51, b: 35 } } }).png().toBuffer();
  return [...(await sharp(withPngChunks(stored, [iccpChunk(profile)])).raw().toBuffer()).subarray(0, 3)];
}

describe("a plain RGB profile", () => {
  it("is written out again as its six values and nothing else", () => {
    const description = Buffer.concat([Buffer.from("desc\0\0\0\0", "latin1"), Buffer.from("WRITTEN BY SOMEBODY ELSE")]);
    const stored = iccProfile([["desc", description], ...displayP3Tags(), ["A2B0", iccGreyLut()], ["priv", Buffer.alloc(2000, 0x5a)]]);
    // Header fields nothing here reads: they stay behind too.
    stored.write("EVIL", 4, "latin1");
    stored.write("EVIL", 80, "latin1");

    const rebuilt = plainProfile(Buffer.concat([stored, Buffer.from("TRAILING")]), "rgb")!;
    expect(iccTags(rebuilt).map(([name]) => name)).toEqual(NAMES);
    for (const [name, element] of displayP3Tags()) {
      expect(iccTags(rebuilt).find(([n]) => n === name)![1].equals(element), name).toBe(true);
    }
    expect(rebuilt.readUInt32BE(0)).toBe(rebuilt.length);
    expect(rebuilt.length).toBeLessThan(400);
    for (const left of ["WRITTEN", "EVIL", "TRAILING", "mft2", "A2B0", "priv", "ZZZZ"]) {
      expect(rebuilt.includes(Buffer.from(left, "latin1")), left).toBe(false);
    }
  });

  it("reads a picture as the profile it was made from does", async () => {
    const stored = iccProfile(displayP3Tags());
    expect(await readThrough(stored)).toEqual([255, 0, 0]);
    expect(await readThrough(plainProfile(stored, "rgb")!)).toEqual([255, 0, 0]);
    // The same for a profile nobody here wrote: the engine's own Display P3.
    const tagged = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ff0000" } }).withIccProfile("p3").png().toBuffer();
    const engines = (await sharp(tagged).metadata()).icc!;
    expect(iccTags(engines).length).toBeGreaterThan(6);
    expect(await readThrough(plainProfile(engines, "rgb")!)).toEqual(await readThrough(engines));
  });

  it("is read by its primaries even when it also holds a lookup table", async () => {
    // The engine prefers the table, and draws no red through it.
    const stored = iccProfile([["A2B0", iccGreyLut()], ...displayP3Tags()]);
    expect((await readThrough(stored))[0]).toBeLessThan(150);
    expect(await readThrough(plainProfile(stored, "rgb")!)).toEqual([255, 0, 0]);
  });

  it("keeps its generation: version 2 stays 2, version 4 stays 4", () => {
    expect(plainProfile(iccProfile(displayP3Tags(), { major: 2 }), "rgb")![8]).toBe(2);
    expect(plainProfile(iccProfile(displayP3Tags(), { major: 4 }), "rgb")![8]).toBe(4);
  });

  it("keeps every kind of tone curve: a line, a gamma, a table, each of the five functions", () => {
    const curves = [
      iccCurve([]),
      iccCurve([0x0233]),
      iccCurve(Array.from({ length: 4096 }, (_, i) => i * 16)),
      ...[1, 3, 4, 5, 7].map((params, fn) => iccParametric(fn, Array.from({ length: params }, (_, i) => 1 + i / 8))),
    ];
    for (const curve of curves) {
      const rebuilt = plainProfile(iccProfile(p3With("gTRC", curve)), "rgb")!;
      expect(iccTags(rebuilt).find(([name]) => name === "gTRC")![1].equals(curve)).toBe(true);
    }
  });

  it("copies an element's numbers only: not its reserved bytes, nor whatever follows the numbers", () => {
    const element = (rebuilt: Buffer, name: string) => iccTags(rebuilt).find(([n]) => n === name)![1];
    /** `clean` with its reserved bytes filled in and more bytes after it. */
    const dirty = (clean: Buffer, reserved: Array<[at: number, length: number]>) => {
      const out = Buffer.concat([clean, Buffer.from("AFTER THE NUMBERS")]);
      for (const [at, length] of reserved) out.fill(0x45, at, at + length);
      return out;
    };
    const cases: Array<[string, Buffer, Array<[number, number]>]> = [
      ["gXYZ", iccXyz(0.29198, 0.69225, 0.04189), [[4, 4]]],
      ["rTRC", iccCurve([0x0233]), [[4, 4]]],
      ["bTRC", iccParametric(3, [2.4, 1, 0, 1, 0]), [[4, 4], [10, 2]]],
    ];
    for (const [name, clean, reserved] of cases) {
      const rebuilt = plainProfile(iccProfile(p3With(name, dirty(clean, reserved))), "rgb")!;
      expect(element(rebuilt, name).equals(clean), name).toBe(true);
      expect(rebuilt.includes(Buffer.from("AFTER")), name).toBe(false);
      expect(rebuilt.includes(Buffer.from("EE")), name).toBe(false);
    }
  });
});

describe("a plain grey profile", () => {
  const flat = (value: number) => sharp({ create: { width: 8, height: 8, channels: 3, background: { r: value, g: value, b: value } } });
  /** A one-channel picture of `value` carrying the grey `profile`, as the colour engine reads it. */
  async function greyThrough(profile: Buffer, value: number): Promise<number> {
    const stored = await flat(value).toColourspace("b-w").jpeg({ quality: 100 }).toBuffer();
    return (await sharp(withJpegSegments(stored, [jpegProfileSegment(profile)])).raw().toBuffer())[0];
  }
  /** Every grey there is, as three equal channels, read through `profile`. */
  async function rampThrough(profile: Buffer): Promise<number[][]> {
    const ramp = Buffer.from(Array.from({ length: 256 * 3 }, (_, i) => Math.floor(i / 3)));
    const stored = await sharp(ramp, { raw: { width: 256, height: 1, channels: 3 } }).png().toBuffer();
    const read = await sharp(withPngChunks(stored, [iccpChunk(profile)])).raw().toBuffer();
    return Array.from({ length: 256 }, (_, i) => [...read.subarray(3 * i, 3 * i + 3)]);
  }
  /** What sRGB stores for a linear amount of light. */
  const encoded = (light: number) => Math.round(255 * (light <= 0.0031308 ? 12.92 * light : 1.055 * light ** (1 / 2.4) - 0.055));

  it("is written out as a profile for three channels: its curve three times, and primaries that add up to white", () => {
    const rebuilt = plainProfile(iccProfile([["wtpt", iccXyz(0.9, 1, 0.8)], ...GREY_TAGS, ["desc", Buffer.from("SECRET DESCRIPTION")]], { space: "GRAY" }), "grey")!;
    expect(rebuilt.toString("latin1", 12, 24)).toBe("mntrRGB XYZ ");
    expect(rebuilt.includes("SECRET")).toBe(false);
    const tags = iccTags(rebuilt);
    expect(tags.map(([name]) => name)).toEqual(NAMES);
    for (const [, element] of tags.slice(3)) expect(element.equals(GREY_TAGS[0][1])).toBe(true);
    // Red, green and blue add up to the white in the header, to the last bit.
    for (const i of [0, 1, 2]) {
      const sum = tags.slice(0, 3).reduce((total, [, element]) => total + element.readInt32BE(8 + 4 * i), 0);
      expect(sum).toBe(rebuilt.readUInt32BE(68 + 4 * i));
    }
  });

  it("reads three equal channels as the curve says, and as the grey profile reads one", async () => {
    const curves: Array<[string, Buffer, (stored: number) => number]> = [
      ["a gamma of 1.8", iccCurve([0x01cd]), (x) => x ** (0x01cd / 256)],
      ["a gamma of 2.2", iccCurve([0x0233]), (x) => x ** (0x0233 / 256)],
      ["a straight line", iccCurve([]), (x) => x],
      ["a table", iccCurve(Array.from({ length: 256 }, (_, i) => Math.round(65535 * (i / 255) ** 3))), (x) => x ** 3],
      ["a function", iccParametric(3, [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045]), (x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)],
    ];
    for (const major of [2, 4]) {
      for (const [name, curve, light] of curves) {
        const stored = iccProfile([["kTRC", curve]], { space: "GRAY", major });
        const rebuilt = plainProfile(stored, "grey")!;
        expect(rebuilt[8]).toBe(major);
        const ramp = await rampThrough(rebuilt);
        for (const [value, got] of ramp.entries()) {
          // Grey stays grey, and is the grey the curve says, to a level.
          expect(new Set(got).size, `${name}, ${value}`).toBe(1);
          expect(Math.abs(got[0] - encoded(light(value / 255))), `${name}, version ${major}, ${value}: ${got[0]}`).toBeLessThanOrEqual(1);
        }
        // The engine's own reading of a one-channel picture agrees. (Not near
        // black under a straight line, where that reading is coarse: 12 for
        // the 22 the line gives.)
        for (const value of name === "a straight line" ? [0, 128, 200, 255] : [0, 1, 30, 128, 200, 254, 255]) {
          const want = await greyThrough(stored, value);
          expect(Math.abs(ramp[value][0] - want), `${name}, version ${major}, ${value}: ${ramp[value][0]} for ${want}`).toBeLessThanOrEqual(1);
        }
      }
    }
    // And it is not a no-op: a gamma of 1.8 is lighter than the same numbers untagged.
    expect((await rampThrough(plainProfile(iccProfile(GREY_TAGS, { space: "GRAY" }), "grey")!))[128][0]).toBeGreaterThan(140);
  });
});

describe("a profile put on a small picture", () => {
  const profile = plainProfile(iccProfile(displayP3Tags()), "rgb")!;

  it("is where a decoder finds it, right after the header, and the pixels are the same ones", async () => {
    const flat = (channels: 3 | 4) => sharp({ create: { width: 64, height: 48, channels, background: { r: 234, g: 51, b: 35, alpha: 0.5 } } });
    const pictures = [
      await flat(3).png({ compressionLevel: 0 }).toBuffer(),
      await flat(4).png({ compressionLevel: 0 }).toBuffer(),
      await flat(3).toColourspace("rgb16").png({ compressionLevel: 0 }).toBuffer(),
      await flat(3).png({ palette: true }).toBuffer(),
    ];
    for (const [i, plain] of pictures.entries()) {
      const tagged = tagPng(plain, profile);
      expect(pngChunkTypes(tagged).slice(0, 2), String(i)).toEqual(["IHDR", "iCCP"]);
      expect(pngChunkTypes(tagged).filter((type) => type === "iCCP")).toHaveLength(1);
      // Byte for byte the chunk the format describes, its checksum included
      // (this decoder would take it with a wrong one, another might not).
      expect(tagged.equals(withPngChunks(plain, [iccpChunk(profile)])), String(i)).toBe(true);
      expect((await sharp(tagged).metadata()).icc!.equals(profile), String(i)).toBe(true);
      const [before, after] = await Promise.all([plain, tagged].map((file) => sharp(file, { ignoreIcc: true }).raw().toBuffer()));
      expect(after.equals(before), String(i)).toBe(true);
      // Display P3's (234, 51, 35) is sRGB's red. A 16-bit picture goes by a
      // second conversion in the decoder and lands a few levels from it.
      const [r, g, b] = await sharp(tagged).raw().toBuffer();
      if (i === 2) expect(r > 250 && g < 10 && b < 10, `${r}, ${g}, ${b}`).toBe(true);
      else expect([r, g, b], String(i)).toEqual([255, 0, 0]);
    }
  });
});

describe("any other profile gives null", () => {
  it("one for CMYK values, or one that connects to Lab", () => {
    expect(plainProfile(iccProfile(displayP3Tags(), { space: "CMYK" }), "rgb")).toBeNull();
    expect(plainProfile(iccProfile(displayP3Tags(), { pcs: "Lab " }), "rgb")).toBeNull();
    expect(plainProfile(iccProfile(GREY_TAGS, { space: "GRAY", pcs: "Lab " }), "grey")).toBeNull();
  });

  it("one for another kind of picture than it came with", () => {
    // Each has everything the other kind needs, and says it is what it is.
    const both: Array<[string, Buffer]> = [...displayP3Tags(), ...GREY_TAGS];
    const colour = iccProfile(both);
    const grey = iccProfile(both, { space: "GRAY" });
    expect(plainProfile(colour, "rgb")).not.toBeNull();
    expect(plainProfile(colour, "grey")).toBeNull();
    expect(plainProfile(grey, "grey")).not.toBeNull();
    expect(plainProfile(grey, "rgb")).toBeNull();
  });

  it("a grey one with no curve, two, or one that is no curve", () => {
    expect(plainProfile(iccProfile([], { space: "GRAY" }), "grey")).toBeNull();
    expect(plainProfile(iccProfile([...GREY_TAGS, ...GREY_TAGS], { space: "GRAY" }), "grey")).toBeNull();
    expect(plainProfile(iccProfile([["kTRC", iccXyz(1, 1, 1)]], { space: "GRAY" }), "grey")).toBeNull();
    // The curves of a colour profile are not a grey one's.
    expect(plainProfile(iccProfile(displayP3Tags(), { space: "GRAY" }), "grey")).toBeNull();
  });

  it("one with a lookup table and no primaries", () => {
    expect(plainProfile(iccProfile([["A2B0", iccGreyLut()]]), "rgb")).toBeNull();
  });

  it("one missing a primary or a curve", () => {
    for (const name of NAMES) {
      expect(plainProfile(iccProfile(p3With(name, null)), "rgb"), name).toBeNull();
    }
  });

  it("one that names a primary or a curve twice", () => {
    for (const [name, element] of displayP3Tags()) {
      expect(plainProfile(iccProfile([...displayP3Tags(), [name, element]]), "rgb"), name).toBeNull();
    }
  });

  it("one whose primary or curve is some other kind of element", () => {
    const program = Buffer.concat([Buffer.from("mpet\0\0\0\0", "latin1"), Buffer.alloc(64)]);
    expect(plainProfile(iccProfile(p3With("rXYZ", iccParametric(3, [2.4, 1, 0, 1, 0]))), "rgb")).toBeNull();
    expect(plainProfile(iccProfile(p3With("bXYZ", iccXyz(0.1, 0.1, 0.1).subarray(0, 16))), "rgb")).toBeNull();
    expect(plainProfile(iccProfile(p3With("gTRC", iccCurve([]).subarray(0, 8))), "rgb")).toBeNull();
    expect(plainProfile(iccProfile(p3With("gTRC", program)), "rgb")).toBeNull();
    expect(plainProfile(iccProfile(p3With("gTRC", iccXyz(1, 1, 1))), "rgb")).toBeNull();
  });

  it("one whose curve is a longer table than a calibration writes, or says it is longer than it is", () => {
    const atLimit = iccCurve(Array.from({ length: 4096 }, () => 1));
    const past = iccCurve(Array.from({ length: 4097 }, () => 1));
    expect(plainProfile(iccProfile(p3With("rTRC", atLimit)), "rgb")).not.toBeNull();
    expect(plainProfile(iccProfile(p3With("rTRC", past)), "rgb")).toBeNull();
    expect(plainProfile(iccProfile(p3With("rTRC", atLimit.subarray(0, atLimit.length - 2))), "rgb")).toBeNull();
  });

  it("one whose curve is a function nobody defines, or is short of its numbers", () => {
    expect(plainProfile(iccProfile(p3With("bTRC", iccParametric(5, [1, 1, 1, 1, 1, 1, 1, 1]))), "rgb")).toBeNull();
    expect(plainProfile(iccProfile(p3With("bTRC", iccParametric(4, [1, 1, 1, 1, 1, 1]))), "rgb")).toBeNull();
  });

  it("one whose tag points outside the profile", () => {
    const entry = (profile: Buffer, name: string) => 132 + 12 * iccTags(profile).findIndex(([n]) => n === name);
    const outside = iccProfile(displayP3Tags());
    outside.writeUInt32BE(outside.length - 8, entry(outside, "bTRC") + 4);
    const tooLong = iccProfile(displayP3Tags());
    tooLong.writeUInt32BE(0xffffffff, entry(tooLong, "gXYZ") + 8);
    const pastTheEnd = iccProfile(displayP3Tags());
    pastTheEnd.writeUInt32BE(pastTheEnd.length + 4, entry(pastTheEnd, "rXYZ") + 4);
    for (const bad of [outside, tooLong, pastTheEnd]) {
      expect(plainProfile(bad, "rgb")).toBeNull();
    }
  });

  it("one that says it is longer than it is, or holds more tags than the engine takes", () => {
    const whole = iccProfile(displayP3Tags());
    const lying = Buffer.from(whole);
    lying.writeUInt32BE(whole.length + 1, 0);
    expect(plainProfile(lying, "rgb")).toBeNull();
    expect(plainProfile(whole.subarray(0, whole.length - 1), "rgb")).toBeNull();
    expect(plainProfile(whole.subarray(0, 120), "rgb")).toBeNull();
    const padding = (count: number) => Array.from({ length: count }, (_, i): [string, Buffer] => [`p${String(i).padStart(3, "0")}`, Buffer.alloc(4)]);
    expect(plainProfile(iccProfile([...padding(94), ...displayP3Tags()]), "rgb")).not.toBeNull();
    expect(plainProfile(iccProfile([...padding(95), ...displayP3Tags()]), "rgb")).toBeNull();
    // A count the table can't hold.
    const overCount = Buffer.from(whole);
    overCount.writeUInt32BE(90, 128);
    expect(plainProfile(overCount, "rgb")).toBeNull();
  });

  it("one that isn't a profile of a version we know", () => {
    const whole = iccProfile(displayP3Tags());
    const noSignature = Buffer.from(whole);
    noSignature.write("xxxx", 36, "latin1");
    expect(plainProfile(noSignature, "rgb")).toBeNull();
    for (const major of [0, 1, 3, 5]) {
      expect(plainProfile(iccProfile(displayP3Tags(), { major }), "rgb"), String(major)).toBeNull();
    }
    expect(plainProfile(Buffer.alloc(0), "rgb")).toBeNull();
    expect(plainProfile(Buffer.from("not a profile"), "rgb")).toBeNull();
  });
});
