/**
 * Pictures in the preview cards (services/share/localImage.ts). A card is
 * public and cached, and anyone can ask for one, so:
 *
 *  - it draws one of this server's own blobs only when the blob route would
 *    serve that blob to anyone (a row, and the read gate calls it public);
 *  - the stored bytes never reach the renderer: a picture with too many pixels
 *    is refused whatever its file size, and the rest are re-encoded no larger
 *    than the box they are drawn in;
 *  - a rendered card is reused for minutes, not for good.
 *
 * Harness TRUNCATEs app.* between tests; relay.events and blob files persist,
 * so this file uses its own slug prefix and removes what it writes.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { deflateSync } from "node:zlib";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { blobOwners, blobScopes, blobs, type BlobUploadState } from "../../src/db/schema/blobs.js";
import { config } from "../../src/config.js";
import { clearBlobAccessCache } from "../../src/services/blobAccess.js";
import { clearBlobReadAccessCaches } from "../../src/services/blobReadAccess.js";
import { MAX_INPUT_PIXELS, MAX_WHOLE_PIXELS, localImage, ownBlobSha } from "../../src/services/share/localImage.js";
import { renderOgImage } from "../../src/services/share/ogImage.js";
import type { Page } from "../../src/services/share/model.js";
import { sha256Hex } from "../helpers/media.js";
import { deleteRelayEventsBySlugPrefix, ensureRelayEventsTable, insertMusicEvent } from "../helpers/relayEvents.js";
import { LUNA } from "../helpers/testUsers.js";

const BLOB_DIR = resolve(process.cwd(), config.blobDir);
const SLUG = "cardpic";
const SPACE = "cardpic-space";
const BOX = { size: 150, background: "#0f1012" };
const mutable = config as unknown as { spaceMediaGate: string };
const savedGate = config.spaceMediaGate;
const written = new Set<string>();

const urlOf = (sha: string, ext = "") => `https://localhost/${sha}${ext}`;

function flat(width: number, height: number, color: string) {
  return sharp({ create: { width, height, channels: 3, background: color } });
}

/** The blob on disk, with or without the rows an upload leaves. */
async function seed(data: Buffer, state: BlobUploadState | "no row" = "public"): Promise<string> {
  const sha = sha256Hex(data);
  written.add(sha);
  await mkdir(BLOB_DIR, { recursive: true });
  await writeFile(join(BLOB_DIR, sha), data);
  if (state === "no row") return sha;
  await db.insert(blobs).values({ sha256: sha, size: data.length, type: "image/png", uploaded: 1 }).onConflictDoNothing();
  await db.insert(blobOwners).values({ sha256: sha, pubkey: LUNA.pubkey, uploadState: state }).onConflictDoNothing();
  if (state === "scoped") {
    await db.insert(blobScopes).values({ sha256: sha, spaceId: SPACE, pubkey: LUNA.pubkey, createdAt: 1 }).onConflictDoNothing();
  }
  return sha;
}

async function seedVariant(sha: string, data: Buffer): Promise<void> {
  await mkdir(join(BLOB_DIR, "covers", sha), { recursive: true });
  await writeFile(join(BLOB_DIR, "covers", sha, "1024.jpg"), data);
}

/** A valid 1-bit greyscale PNG: a few kilobytes on disk however many pixels. */
function sparsePng(width: number, height: number): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, "latin1"), body]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(typed));
    return Buffer.concat([head, typed, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1; // bit depth; colour type, compression, filter and interlace stay 0
  const rows = Buffer.alloc(height * (1 + Math.ceil(width / 8)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The picture inside a data: URI the card would embed. */
async function embedded(uri: string | null) {
  expect(uri).toMatch(/^data:image\/jpeg;base64,/);
  const buf = Buffer.from(uri!.slice(uri!.indexOf(",") + 1), "base64");
  const meta = await sharp(buf).metadata();
  const { data } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  return { bytes: buf.length, width: meta.width, height: meta.height, rgb: [data[0], data[1], data[2]] };
}

beforeAll(async () => {
  await ensureRelayEventsTable();
  await deleteRelayEventsBySlugPrefix(SLUG);
});

afterAll(async () => {
  await deleteRelayEventsBySlugPrefix(SLUG);
  for (const sha of written) {
    await rm(join(BLOB_DIR, sha), { force: true });
    await rm(join(BLOB_DIR, "covers", sha), { recursive: true, force: true });
  }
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
    const sha = await seed(clear);
    const pic = await embedded(await localImage(urlOf(sha), { size: 64, background: "#ff0000" }));
    expect(pic.rgb[0]).toBeGreaterThan(200);
    expect(pic.rgb[1]).toBeLessThan(60);
    expect(pic.rgb[2]).toBeLessThan(60);
  });

  it("comes from the 1024 px cover variant when there is one", async () => {
    const sha = await seed(await flat(64, 64, "#0000ff").png().toBuffer());
    await seedVariant(sha, await flat(64, 64, "#00ff00").jpeg().toBuffer());
    const pic = await embedded(await localImage(urlOf(sha), BOX));
    expect(pic.rgb[1]).toBeGreaterThan(200);
    expect(pic.rgb[2]).toBeLessThan(60);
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

  it("follows the route when the space gate is off", async () => {
    const sha = await seed(await flat(32, 32, "#333333").png().toBuffer(), "scoped");
    mutable.spaceMediaGate = "off";
    expect(await localImage(urlOf(sha), BOX)).not.toBeNull();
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
});

describe("a picture that would cost too much to draw is left out", () => {
  it("too many pixels, however small the file", async () => {
    const huge = sparsePng(16000, 16000);
    expect(huge.length).toBeLessThan(64 * 1024);
    expect(await localImage(urlOf(await seed(huge)), BOX)).toBeNull();
  });

  it("a PNG or a progressive JPEG past the limit for pictures decoded whole", async () => {
    const side = Math.sqrt(MAX_WHOLE_PIXELS);
    const drawn = async (data: Buffer) => (await localImage(urlOf(await seed(data)), BOX)) !== null;
    expect(await drawn(sparsePng(side + 1, side))).toBe(false);
    expect(await drawn(sparsePng(side, side))).toBe(true);
    expect(await drawn(await flat(side + 1, side, "#555555").png({ progressive: true }).toBuffer())).toBe(false);
    expect(await drawn(await flat(side, side, "#666666").png({ progressive: true }).toBuffer())).toBe(true);
    expect(await drawn(await flat(side + 1, side, "#777777").jpeg({ progressive: true }).toBuffer())).toBe(false);
    expect(await drawn(await flat(side, side, "#787878").jpeg({ progressive: true }).toBuffer())).toBe(true);
  });

  it("a baseline JPEG past the larger limit it gets", async () => {
    const side = Math.sqrt(MAX_INPUT_PIXELS);
    const drawn = async (data: Buffer) => (await localImage(urlOf(await seed(data)), BOX)) !== null;
    expect(await drawn(await flat(side + 1, side, "#7a7a7a").jpeg().toBuffer())).toBe(false);
    expect(await drawn(await flat(side, side, "#7b7b7b").jpeg().toBuffer())).toBe(true);
  });

  it("a file over 4 MB", async () => {
    const big = Buffer.concat([await flat(16, 16, "#888888").jpeg().toBuffer(), Buffer.alloc(4 * 1024 * 1024)]);
    expect(await localImage(urlOf(await seed(big)), BOX)).toBeNull();
  });

  it("anything but a JPEG or PNG, and a damaged one", async () => {
    const webp = await flat(32, 32, "#999999").webp().toBuffer();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>');
    const cut = (await flat(64, 64, "#aaaaaa").png().toBuffer()).subarray(0, 40);
    for (const data of [webp, svg, cut]) {
      expect(await localImage(urlOf(await seed(data)), BOX)).toBeNull();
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

  it("stops reusing a rendered card after ten minutes", async () => {
    const sha = await seed(await flat(300, 300, "#2040c0").png().toBuffer());
    const page = profile(urlOf(sha), "card pic kept");
    const plain = await renderOgImage(profile(null, "card pic kept"), "wired");
    const drawn = await renderOgImage(page, "wired");
    expect(drawn.equals(plain)).toBe(false);

    // The picture is taken down. The card already rendered is still handed out…
    await db.delete(blobs).where(eq(blobs.sha256, sha));
    clearBlobReadAccessCaches();
    clearBlobAccessCache();
    expect((await renderOgImage(page, "wired")).equals(drawn)).toBe(true);

    // …but not past its ten minutes.
    const later = Date.now() + 10 * 60_000 + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect((await renderOgImage(page, "wired")).equals(plain)).toBe(true);
  });
});
