/**
 * Pictures in the preview cards (services/share/localImage.ts). A card is
 * public and cached, and anyone can ask for one, so:
 *
 *  - it draws one of this server's own blobs only when the blob route would
 *    serve that blob to anyone (a row, a file, and the read gate calls it
 *    public);
 *  - the stored bytes never reach the renderer: a picture that would cost too
 *    much to decode is refused whatever its file size, and the rest are
 *    re-encoded no larger than the box they are drawn in;
 *  - a rendered card is reused only while its picture is still public.
 *
 * Harness TRUNCATEs app.* between tests; relay.events and blob files persist,
 * so this file uses its own slug prefix and removes what it writes.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import satori from "satori";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { blobOwners, blobScopes, blobs, type BlobUploadState } from "../../src/db/schema/blobs.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { config } from "../../src/config.js";
import { MAX_JPEG_SCANS } from "../../src/lib/rasterGuard.js";
import { clearBlobAccessCache } from "../../src/services/blobAccess.js";
import { clearBlobReadAccessCaches } from "../../src/services/blobReadAccess.js";
import {
  MAX_ASPECT,
  MAX_DECODE_BYTES,
  MAX_INPUT_PIXELS,
  drawPicture,
  ownBlobSha,
  publicPicture,
  type PictureBox,
} from "../../src/services/share/localImage.js";
import { genericOgImage, renderOgImage } from "../../src/services/share/ogImage.js";
import type { Page } from "../../src/services/share/model.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { sha256Hex } from "../helpers/media.js";
import { withFailingQuery } from "../helpers/failingQuery.js";
import { greyPng, sparsePng, withPngChunks, withRepeatedScan, ztxtChunk } from "../helpers/rasters.js";
import { deleteRelayEventsBySlugPrefix, ensureRelayEventsTable, insertMusicEvent } from "../helpers/relayEvents.js";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA } from "../helpers/testUsers.js";

// The real layout engine, in a wrapper a test can make fail once.
vi.mock("satori", async (importOriginal) => {
  const real = await importOriginal<typeof import("satori")>();
  return { ...real, default: vi.fn(real.default) };
});

let server: FastifyInstance;
const BLOB_DIR = resolve(process.cwd(), config.blobDir);
const SLUG = "cardpic";
const SPACE = "cardpic-space";
const BOX = { size: 150, background: "#0f1012" };
const mutable = config as unknown as { spaceMediaGate: string };
const savedGate = config.spaceMediaGate;
const written = new Set<string>();

const urlOf = (sha: string, ext = "") => `https://localhost/${sha}${ext}`;

/** What a card embeds for `url`: the two steps renderOgImage takes. */
async function localImage(url: string | null | undefined, box: PictureBox): Promise<string | null> {
  const sha = await publicPicture(url);
  return sha && drawPicture(sha, box);
}

function flat(width: number, height: number, color: string) {
  return sharp({ create: { width, height, channels: 3, background: color } });
}

/** What an upload left behind: its rows' state, or a blob missing its row or its file. */
type Seeded = BlobUploadState | "no row" | "no file";

async function seed(data: Buffer, state: Seeded = "public"): Promise<string> {
  const sha = sha256Hex(data);
  written.add(sha);
  await mkdir(BLOB_DIR, { recursive: true });
  if (state === "no file") await rm(join(BLOB_DIR, sha), { force: true });
  else await writeFile(join(BLOB_DIR, sha), data);
  if (state === "no row") return sha;
  const uploadState = state === "no file" ? "public" : state;
  await db.insert(blobs).values({ sha256: sha, size: data.length, type: "image/png", uploaded: 1 }).onConflictDoNothing();
  await db.insert(blobOwners).values({ sha256: sha, pubkey: LUNA.pubkey, uploadState }).onConflictDoNothing();
  if (state === "scoped") {
    await db.insert(blobScopes).values({ sha256: sha, spaceId: SPACE, pubkey: LUNA.pubkey, createdAt: 1 }).onConflictDoNothing();
  }
  return sha;
}

async function seedVariant(sha: string, data: Buffer): Promise<void> {
  await mkdir(join(BLOB_DIR, "covers", sha), { recursive: true });
  await writeFile(join(BLOB_DIR, "covers", sha, "1024.jpg"), data);
}

/** Is the picture drawn when `data` is a public blob? */
async function drawn(data: Buffer, box = BOX): Promise<boolean> {
  return (await localImage(urlOf(await seed(data)), box)) !== null;
}

/** The picture inside a data: URI the card would embed. */
async function embedded(uri: string | null) {
  expect(uri).toMatch(/^data:image\/jpeg;base64,/);
  const buf = Buffer.from(uri!.slice(uri!.indexOf(",") + 1), "base64");
  const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)];
  return { bytes: buf.length, width: info.width, height: info.height, rgb: at(0, 0), at };
}

beforeAll(async () => {
  server = await buildTestServer();
  await ensureRelayEventsTable();
  await deleteRelayEventsBySlugPrefix(SLUG);
});

afterAll(async () => {
  await deleteRelayEventsBySlugPrefix(SLUG);
  for (const sha of written) {
    await rm(join(BLOB_DIR, sha), { force: true });
    await rm(join(BLOB_DIR, "covers", sha), { recursive: true, force: true });
  }
  await closeTestServer();
});

beforeEach(() => {
  clearBlobReadAccessCaches();
  clearBlobAccessCache();
});

afterEach(() => {
  mutable.spaceMediaGate = savedGate;
  vi.restoreAllMocks();
});

describe("which URLs are this server's own blobs", () => {
  const sha = "ab".repeat(32);

  it("takes a blob URL on one of our hosts, with or without an extension", () => {
    expect(ownBlobSha(`https://localhost/${sha}`)).toBe(sha);
    expect(ownBlobSha(`https://LOCALHOST/${sha}.png`)).toBe(sha);
    expect(ownBlobSha(`http://127.0.0.1:3002/${sha}.jpg?w=256`)).toBe(sha);
  });

  it("takes nothing else", () => {
    for (const url of [
      null,
      "",
      "not a url",
      `https://cdn.example.com/${sha}.png`,
      `https://localhost/covers/${sha}/1024.jpg`,
      `https://localhost/${sha.toUpperCase()}`,
      `https://localhost/${sha.slice(1)}`,
      `https://localhost/${sha}/..`,
      `ftp://localhost/${sha}`,
      `file:///${sha}`,
    ]) {
      expect(ownBlobSha(url), String(url)).toBeNull();
    }
  });
});

describe("a picture the card may draw", () => {
  it("is cropped to the box and re-encoded", async () => {
    const sha = await seed(await flat(900, 600, "#c04020").png().toBuffer());
    const pic = await embedded(await localImage(urlOf(sha, ".png"), BOX));
    expect([pic.width, pic.height]).toEqual([150, 150]);
    expect(pic.rgb[0]).toBeGreaterThan(150);
    expect(pic.rgb[2]).toBeLessThan(80);
  });

  it("is not enlarged", async () => {
    const sha = await seed(await flat(40, 40, "#204060").jpeg().toBuffer());
    const pic = await embedded(await localImage(urlOf(sha), BOX));
    expect([pic.width, pic.height]).toEqual([40, 40]);
  });

  it("shows the card's colour where it is transparent", async () => {
    const clear = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0 } } })
      .png()
      .toBuffer();
    const pic = await embedded(await localImage(urlOf(await seed(clear)), { size: 64, background: "#ff0000" }));
    expect(pic.rgb[0]).toBeGreaterThan(200);
    expect(pic.rgb[1]).toBeLessThan(60);
    expect(pic.rgb[2]).toBeLessThan(60);
  });

  it("is turned the way its EXIF orientation says", async () => {
    // Stored lying down, red on the left; orientation 6 stands it up, red on top.
    const lying = await flat(64, 64, "#ff0000")
      .extend({ right: 64, background: "#0000ff" })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 100, chromaSubsampling: "4:4:4" })
      .toBuffer();
    const pic = await embedded(await localImage(urlOf(await seed(lying)), { size: 64, background: "#000000" }));
    expect([pic.width, pic.height]).toEqual([64, 64]);
    // The crop keeps the middle: red above the join, blue below it.
    const [top, bottom] = [pic.at(32, 8), pic.at(32, 56)];
    expect(top[0] - top[2]).toBeGreaterThan(150);
    expect(bottom[2] - bottom[0]).toBeGreaterThan(150);
  });

  it("keeps full-resolution colour, for a logo's edges", async () => {
    // Red and blue columns one pixel wide: halved chroma turns both purple.
    const pair = Buffer.from([255, 0, 0, 0, 0, 255]);
    const stripes = await sharp(Buffer.concat(Array.from({ length: 32 * 64 }, () => pair)), { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer();
    const pic = await embedded(await localImage(urlOf(await seed(stripes)), { size: 64, background: "#000000" }));
    const [red, blue] = [pic.at(32, 32), pic.at(33, 32)];
    expect(red[0] - red[2]).toBeGreaterThan(120);
    expect(blue[2] - blue[0]).toBeGreaterThan(120);
  });

  it("is drawn as stored: its colour profile is left out, not applied", async () => {
    // Pure sRGB red, converted to Display P3 and tagged: about (234, 51, 35) on disk.
    const tagged = await flat(64, 64, "#ff0000").withIccProfile("p3").jpeg({ quality: 100, chromaSubsampling: "4:4:4" }).toBuffer();
    const pic = await embedded(await localImage(urlOf(await seed(tagged)), { size: 64, background: "#000000" }));
    // Applying the profile would bring green back to 0.
    expect(pic.rgb[1]).toBeGreaterThan(30);
    expect(pic.rgb[0]).toBeLessThan(250);
  });

  it("comes from the 1024 px cover variant when there is one", async () => {
    const sha = await seed(await flat(64, 64, "#0000ff").png().toBuffer());
    await seedVariant(sha, await flat(64, 64, "#00ff00").jpeg().toBuffer());
    const pic = await embedded(await localImage(urlOf(sha), BOX));
    expect(pic.rgb[1]).toBeGreaterThan(200);
    expect(pic.rgb[2]).toBeLessThan(60);
  });

  it("comes from the original when the variant can't be drawn", async () => {
    const good = await flat(64, 64, "#00ff00").jpeg().toBuffer();
    const variants: Array<[string, Buffer]> = [
      ["not a picture", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 3)])],
      ["cut short", good.subarray(0, good.length - 40)],
      ["a webp", await flat(64, 64, "#00ff00").webp().toBuffer()],
    ];
    for (const [name, variant] of variants) {
      const sha = await seed(await flat(64, 64 + variants.findIndex((v) => v[0] === name), "#0000ff").png().toBuffer());
      await seedVariant(sha, variant);
      const pic = await embedded(await localImage(urlOf(sha), BOX));
      expect(pic.rgb[2], name).toBeGreaterThan(200);
      expect(pic.rgb[1], name).toBeLessThan(60);
    }
  });

  it("is drawn without the compressed text it carries, which never reaches the decoder", async () => {
    // Under 1 MB on disk; a decoder given the file as stored inflates 280 MB of text.
    const text = ztxtChunk(7 * 1024 * 1024);
    const laden = withPngChunks(await flat(64, 64, "#c04020").png().toBuffer(), Array.from({ length: 40 }, () => text));
    expect(laden.length).toBeLessThan(512 * 1024);
    const sha = await seed(laden);

    const peakBefore = process.resourceUsage().maxRSS;
    const uri = await localImage(urlOf(sha), BOX);
    const grownMb = (process.resourceUsage().maxRSS - peakBefore) / 1024;

    const pic = await embedded(uri);
    expect([pic.width, pic.height]).toEqual([64, 64]);
    expect(pic.rgb[0]).toBeGreaterThan(150);
    expect(grownMb).toBeLessThan(100);
  });
});

describe("a picture that isn't public is left out", () => {
  it("a file with no blob row", async () => {
    const sha = await seed(await flat(32, 32, "#111111").png().toBuffer(), "no row");
    expect(await localImage(urlOf(sha), BOX)).toBeNull();
  });

  it("a members-only upload, in both gate modes that hold it back", async () => {
    const sha = await seed(await flat(32, 32, "#222222").png().toBuffer(), "scoped");
    for (const mode of ["log", "enforce"]) {
      mutable.spaceMediaGate = mode;
      clearBlobReadAccessCaches();
      expect(await localImage(urlOf(sha), BOX), mode).toBeNull();
    }
  });

  it("a private track's cover, and its 1024 px variant with it", async () => {
    const data = await flat(48, 48, "#444444").png().toBuffer();
    const sha = await seed(data, "neutral");
    await seedVariant(sha, await flat(48, 48, "#444444").jpeg().toBuffer());
    // Before any track names it, a cover uploaded through the music routes is public.
    expect(await localImage(urlOf(sha), BOX)).not.toBeNull();

    await insertMusicEvent({
      kind: 31683,
      pubkey: LUNA.pubkey,
      slug: `${SLUG}-private`,
      imageUrl: `${config.publicUrl}/${sha}.png`,
      visibility: "private",
    });
    clearBlobAccessCache();
    expect(await localImage(urlOf(sha), BOX)).toBeNull();
  });

  it("a blob whose original is gone, though a variant is left", async () => {
    const sha = await seed(await flat(32, 32, "#555555").png().toBuffer(), "no file");
    await seedVariant(sha, await flat(32, 32, "#555555").jpeg().toBuffer());
    expect(await localImage(urlOf(sha), BOX)).toBeNull();
  });

  it("agrees with the blob route about what anyone may have", async () => {
    /** Does `GET /<sha>`, with no token and no viewer, answer the blob for a shared cache? */
    const routeServesAnyone = async (sha: string) => {
      const res = await server.inject({ method: "GET", url: `/${sha}` });
      return res.statusCode === 200 && /^public\b/.test(String(res.headers["cache-control"]));
    };
    const cases: Array<[string, Seeded, string]> = [
      ["public upload", "public", "log"],
      ["music-route upload", "neutral", "log"],
      ["members-only, log", "scoped", "log"],
      ["members-only, enforce", "scoped", "enforce"],
      ["members-only, gate off", "scoped", "off"],
      ["no row", "no row", "log"],
      ["no file", "no file", "log"],
    ];
    const answers = new Set<boolean>();
    for (const [index, [name, state, mode]] of cases.entries()) {
      const sha = await seed(await flat(24, 24 + index, "#806040").png().toBuffer(), state);
      mutable.spaceMediaGate = mode;
      clearBlobReadAccessCaches();
      const served = await routeServesAnyone(sha);
      answers.add(served);
      expect((await localImage(urlOf(sha), BOX)) !== null, name).toBe(served);
    }
    // Both answers came up, so the comparison compared something.
    expect(answers.size).toBe(2);
  });
});

describe("a picture that would cost too much to draw is left out", () => {
  it("too many pixels, however small the file", async () => {
    const huge = sparsePng(16000, 16000);
    expect(huge.length).toBeLessThan(64 * 1024);
    expect(await drawn(huge)).toBe(false);

    const side = Math.sqrt(MAX_INPUT_PIXELS);
    expect(await drawn(await flat(side + 1, side, "#7a7a7a").jpeg().toBuffer())).toBe(false);
    expect(await drawn(await flat(side, side, "#7b7b7b").jpeg().toBuffer())).toBe(true);
  });

  it("a 16-bit PNG a decode would hold more than the limit for", async () => {
    // Four samples a pixel, counted at three bytes each (lib/rasterGuard.ts).
    const deep = (side: number) =>
      sharp({ create: { width: side, height: side, channels: 4, background: { r: 9, g: 9, b: 9, alpha: 0.5 } } }).toColourspace("rgb16").png().toBuffer();
    const side = Math.floor(Math.sqrt(MAX_DECODE_BYTES / 12));
    expect(await drawn(await deep(side))).toBe(true);
    expect(await drawn(await deep(side + 1))).toBe(false);

    // An 8-bit one is within the limit at any size the pixel limit allows.
    const widest = Math.sqrt(MAX_INPUT_PIXELS);
    const rgba = await sharp({ create: { width: widest, height: widest, channels: 4, background: { r: 9, g: 9, b: 9, alpha: 0.5 } } }).png().toBuffer();
    expect(await drawn(rgba)).toBe(true);
  });

  it("a progressive JPEG a decoder would hold more than the limit for", async () => {
    // Two bytes a coefficient: six a pixel with colour at full size, three with it halved.
    const full = { progressive: true, chromaSubsampling: "4:4:4" };
    const fullSide = Math.floor(Math.sqrt(MAX_DECODE_BYTES / 6));
    expect(await drawn(await flat(fullSide, fullSide, "#707070").jpeg(full).toBuffer())).toBe(true);
    expect(await drawn(await flat(fullSide + 1, fullSide + 1, "#717171").jpeg(full).toBuffer())).toBe(false);

    // With it halved, a picture of that size is half the cost, and is drawn.
    const halved = { progressive: true, chromaSubsampling: "4:2:0" };
    expect(await drawn(await flat(fullSide + 1, fullSide + 1, "#6a6a6a").jpeg(halved).toBuffer())).toBe(true);
  });

  it("a JPEG with more scans than any encoder writes", async () => {
    const progressive = await flat(200, 200, "#727272").jpeg({ progressive: true }).toBuffer();
    expect(await drawn(progressive)).toBe(true);
    expect(await drawn(withRepeatedScan(progressive, MAX_JPEG_SCANS + 1))).toBe(false);
  });

  it("a PNG whose pixel stream runs on after its last row", async () => {
    // 600 rows of a filter byte and 600 samples.
    const rows = 600 * 601;
    expect(await drawn(greyPng(600, 600, Buffer.alloc(rows)))).toBe(true);
    expect(await drawn(greyPng(600, 600, Buffer.alloc(rows + 1)))).toBe(false);
    const long = greyPng(600, 600, Buffer.alloc(rows + 8 * 1024 * 1024));
    expect(long.length).toBeLessThan(16 * 1024);
    expect(await drawn(long)).toBe(false);
  });

  it("a strip too long or too tall for a square", async () => {
    expect(await drawn(await flat(500 * MAX_ASPECT, 500, "#737373").png().toBuffer())).toBe(true);
    expect(await drawn(await flat(500 * MAX_ASPECT + 1, 500, "#747474").png().toBuffer())).toBe(false);
    expect(await drawn(await flat(500, 500 * MAX_ASPECT + 1, "#757575").jpeg().toBuffer())).toBe(false);
  });

  it("a file over 4 MB", async () => {
    const big = Buffer.concat([await flat(16, 16, "#888888").jpeg().toBuffer(), Buffer.alloc(4 * 1024 * 1024)]);
    expect(await drawn(big)).toBe(false);
  });

  it("anything but a JPEG or PNG, and a damaged one", async () => {
    const webp = await flat(32, 32, "#999999").webp().toBuffer();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>');
    const cut = (await flat(64, 64, "#aaaaaa").png().toBuffer()).subarray(0, 60);
    for (const data of [webp, svg, cut]) {
      expect(await drawn(data)).toBe(false);
    }
  });
});

describe("the card", () => {
  let n = 0;
  /** A profile page that differs from every other only in its name and picture. */
  function profile(picture: string | null, name = `card pic ${(n += 1)}`): Page {
    return {
      type: "profile",
      canonicalPath: "/profile/cardpic",
      nostrId: null,
      entity: null,
      author: { pubkey: "c".repeat(64), npub: "npub1cardpic", name, nip05Domain: null, picture, initial: "c", color: "#8c6f5a" },
      about: [],
      aboutPlain: "",
      banner: null,
      catalog: null,
    };
  }
  /** The same card twice: once as asked, once with no picture at all. */
  async function cards(picture: string) {
    const name = `card pic ${(n += 1)}`;
    return { asked: await renderOgImage(profile(picture, name), "wired"), plain: await renderOgImage(profile(null, name), "wired") };
  }

  it("draws a public avatar", async () => {
    const sha = await seed(await flat(300, 300, "#c04020").png().toBuffer());
    const { asked, plain } = await cards(urlOf(sha));
    expect(asked.subarray(1, 4).toString()).toBe("PNG");
    expect(asked.equals(plain)).toBe(false);
  });

  it("draws the letter avatar for one that is remote, private, or too large", async () => {
    const scoped = await seed(await flat(300, 300, "#20c040").png().toBuffer(), "scoped");
    const huge = await seed(sparsePng(16000, 16001));
    for (const picture of ["https://cdn.example.com/avatar.png", urlOf(scoped), urlOf(huge)]) {
      const { asked, plain } = await cards(picture);
      expect(asked.equals(plain), picture).toBe(true);
    }
  });

  it("is rendered once for requests that arrive together", async () => {
    const page = profile(urlOf(await seed(await flat(300, 300, "#40c0c0").png().toBuffer())));
    const [first, second] = await Promise.all([renderOgImage(page, "wired"), renderOgImage(page, "wired")]);
    expect(second).toBe(first);
  });

  it("leaves out a picture from the first request after it stops being public", async () => {
    const data = await flat(300, 300, "#2040c0").png().toBuffer();
    const sha = await seed(data);
    const page = profile(urlOf(sha), "card pic kept");
    const plain = await renderOgImage(profile(null, "card pic kept"), "wired");
    const drawnCard = await renderOgImage(page, "wired");
    expect(drawnCard.equals(plain)).toBe(false);
    // Asked again, it is the card already rendered.
    expect(await renderOgImage(page, "wired")).toBe(drawnCard);

    const now = async () => {
      clearBlobReadAccessCaches();
      clearBlobAccessCache();
      return renderOgImage(page, "wired");
    };
    await db.update(blobOwners).set({ uploadState: "scoped" }).where(eq(blobOwners.sha256, sha));
    expect((await now()).equals(plain)).toBe(true);
    await db.update(blobOwners).set({ uploadState: "public" }).where(eq(blobOwners.sha256, sha));
    expect(await now()).toBe(drawnCard);
    await db.delete(blobs).where(eq(blobs.sha256, sha));
    expect((await now()).equals(plain)).toBe(true);
    await seed(data);
    await rm(join(BLOB_DIR, sha));
    expect((await now()).equals(plain)).toBe(true);
  });

  it("goes without a picture it couldn't check, and isn't kept that way", async () => {
    const sha = await seed(await flat(300, 300, "#c0c040").png().toBuffer());
    const page = profile(urlOf(sha), "card pic unchecked");
    const plain = await renderOgImage(profile(null, "card pic unchecked"), "wired");

    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(db, "select").mockImplementationOnce(() => {
      throw new Error("database is away");
    });
    expect((await renderOgImage(page, "wired")).equals(plain)).toBe(true);
    expect(warned).toHaveBeenCalledTimes(1);

    // The database is back: the very next request draws the picture.
    expect((await renderOgImage(page, "wired")).equals(plain)).toBe(false);
  });

  it("asks whether its picture is public without waiting for other cards to render", async () => {
    // Both render slots are taken, and more cards wait for one.
    const others = Array.from({ length: 6 }, (_, i) => renderOgImage(profile(null, `card pic ahead ${i}`), "soot"));
    const asked = vi.spyOn(db, "select");
    const card = renderOgImage(profile(urlOf("ab".repeat(32)), "card pic behind"), "soot");
    expect(asked).toHaveBeenCalled();
    await Promise.all([...others, card]);
  });

  it("is the brand card for a request whose card couldn't be drawn, and only for that one", async () => {
    await db.insert(cachedProfiles).values({ pubkey: LUNA.pubkey, name: "luna undrawn", fetchedAt: Date.now() });
    await suspensionService.suspendedSet();
    const brandCard = await genericOgImage("wired");
    const ask = async () => {
      const path = encodeURIComponent(`/profile/${LUNA.pubkey}`);
      const res = await server.inject({ method: "GET", url: `/og/page.png?path=${path}` });
      return { brand: res.rawPayload.equals(brandCard), cache: res.headers["cache-control"] };
    };

    vi.mocked(satori).mockRejectedValueOnce(new Error("no layout"));
    expect(await ask()).toEqual({ brand: true, cache: "no-store" });
    expect(await ask()).toEqual({ brand: false, cache: "public, max-age=3600" });
  });

  it("no cache may keep one when a read behind it failed, the picture's included", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const picture = urlOf(await seed(await flat(300, 300, "#40c0c0").png().toBuffer()));
    await db.insert(cachedProfiles).values({ pubkey: LUNA.pubkey, name: "luna", picture, fetchedAt: Date.now() });
    await suspensionService.suspendedSet();
    const cachedFor = async () => {
      clearBlobReadAccessCaches();
      clearBlobAccessCache();
      const path = encodeURIComponent(`/profile/${LUNA.pubkey}`);
      return (await server.inject({ method: "GET", url: `/og/page.png?path=${path}` })).headers["cache-control"];
    };
    const { result: usual, queries } = await withFailingQuery(0, cachedFor);
    expect(usual).toBe("public, max-age=3600");
    // The profile's own reads, then the blob's row and who may read it.
    expect(queries).toBeGreaterThan(4);
    for (let nth = 1; nth <= queries; nth += 1) {
      expect((await withFailingQuery(nth, cachedFor)).result, `read ${nth} of ${queries}`).toBe("no-store");
    }
    expect(await cachedFor()).toBe(usual);
  });
});
