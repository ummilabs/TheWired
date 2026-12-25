/**
 * Which files a deleted release takes with it: its audio and its cover, unless
 * something else still names them. The same bytes are stored once, so a cover
 * can also be the artist's avatar, and two releases can share a recording.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, type TestUser } from "../helpers/testUsers.js";
import { wavBytes } from "../helpers/audio.js";
import { ownerRows, png, seedSpace, upload as uploadBlob } from "../helpers/media.js";
import { deleteRelayEventsByPubkey, ensureRelayEventsTable, insertRelayEvent } from "../helpers/relayEvents.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { blobOwners, blobs } from "../../src/db/schema/blobs.js";
import { musicUploads } from "../../src/db/schema/music.js";
import { onboardingConfig } from "../../src/db/schema/onboarding.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { removeMusic } from "../../src/services/platformModeration.js";
import { revisionService } from "../../src/services/revisionService.js";

const BLOB_DIR = join(process.cwd(), config.blobDir);
const authors = [LUNA.pubkey, MARCUS.pubkey];
const uploaded = new Set<string>();
let server: FastifyInstance;

interface Stored {
  sha: string;
  url: string;
}

async function upload(user: TestUser, path: string, name: string, type: string, bytes: Buffer): Promise<Stored> {
  const boundary = "----files";
  const res = await server.inject({
    method: "POST",
    url: path,
    headers: { "x-auth-pubkey": user.pubkey, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
  expect(res.statusCode, res.payload).toBe(200);
  const url = res.json().data.url as string;
  const sha = /[0-9a-f]{64}/.exec(url)![0];
  uploaded.add(sha);
  return { sha, url };
}

const uploadAudio = (user: TestUser, seed: string) =>
  upload(user, "/music/upload", "a.wav", "audio/wav", wavBytes(`delete-files-${seed}`));
const uploadCover = async (user: TestUser, color: string) =>
  upload(user, "/music/upload/cover", "c.png", "image/png", await png(color, 11));

async function publish(user: TestUser, kind: number, tags: string[][], content = "") {
  const event = { id: randomBytes(32).toString("hex"), pubkey: user.pubkey, kind, tags, content, created_at: 1_800_000_000, sig: "0" };
  await insertRelayEvent(event);
  return event;
}

const track = (slug: string, audio?: Stored, cover?: Stored, opts: { hash?: boolean } = {}) => [
  ["d", slug],
  ["title", slug],
  ...(audio ? [["imeta", `url ${audio.url}`, "m audio/wav", ...(opts.hash === false ? [] : [`x ${audio.sha}`])]] : []),
  ...(cover ? [["image", cover.url]] : []),
];

async function remove(user: TestUser, slug: string, query = "") {
  return server.inject({
    method: "DELETE",
    url: `/music/track/${user.pubkey}/${slug}${query}`,
    headers: { "x-auth-pubkey": user.pubkey },
  });
}

/** The identifiers of the tracks of `user` that the relay still has. */
async function tracksOf(user: TestUser): Promise<string[]> {
  const rows = (await db.execute(
    sql`SELECT tags FROM relay.events WHERE pubkey = ${user.pubkey} AND kind = 31683`,
  )) as unknown as { tags: string[][] }[];
  return rows.map((row) => row.tags.find((t) => t[0] === "d")?.[1] ?? "(none)");
}

async function isStored(file: Stored): Promise<boolean> {
  const rows = await db.select().from(blobs).where(eq(blobs.sha256, file.sha));
  const onDisk = existsSync(join(BLOB_DIR, file.sha));
  expect(onDisk).toBe(rows.length > 0);
  return onDisk;
}

beforeAll(async () => {
  // Together these tests upload more in a minute than one account may.
  (config as { uploadRatePerMin: number }).uploadRatePerMin = 1000;
  server = await buildTestServer();
  await ensureRelayEventsTable();
  await deleteRelayEventsByPubkey(authors);
});

afterAll(async () => {
  await deleteRelayEventsByPubkey(authors);
  for (const sha of uploaded) await rm(join(BLOB_DIR, sha), { force: true });
  await closeTestServer();
});

describe("the files of a deleted release", () => {
  it("go when nothing else names them", async () => {
    const [audio, cover] = [await uploadAudio(LUNA, "plain"), await uploadCover(LUNA, "#102030")];
    await publish(LUNA, 31683, track("files-plain", audio, cover));
    expect((await remove(LUNA, "files-plain")).statusCode).toBe(200);
    expect([await isStored(audio), await isStored(cover)]).toEqual([false, false]);
    expect(await db.select().from(musicUploads).where(eq(musicUploads.sha256, audio.sha))).toEqual([]);
  });

  it.each<[string, string, (cover: Stored) => Promise<unknown>]>([
    ["the artist's avatar", "#111111", (c) => publish(LUNA, 0, [], JSON.stringify({ name: "Luna", picture: c.url }))],
    ["a picture in the artist's note", "#222222", (c) => publish(LUNA, 1, [], `new single out ${c.url}`)],
    ["the cover of the project", "#333333", (c) => publish(LUNA, 33123, [["d", "files-project"], ["image", c.url]])],
    ["a collaborator's track cover", "#444444", (c) => publish(MARCUS, 31683, track("files-theirs", undefined, c))],
    [
      "a space's image",
      "#555555",
      async (c) => {
        await seedSpace("files-space", "platform", [LUNA.pubkey]);
        await db.update(spaces).set({ picture: c.url }).where(eq(spaces.id, "files-space"));
      },
    ],
    [
      "the image a space greets new members with",
      "#777777",
      async (c) => {
        await seedSpace("files-space", "platform", [LUNA.pubkey]);
        await db.insert(onboardingConfig).values({ spaceId: "files-space", welcomeImage: c.url });
      },
    ],
  ])("leave a cover that is also %s", async (_use, color, use) => {
    const [audio, cover] = [await uploadAudio(LUNA, color), await uploadCover(LUNA, color)];
    await publish(LUNA, 31683, track("files-cover", audio, cover));
    await use(cover);
    expect((await remove(LUNA, "files-cover")).statusCode).toBe(200);
    expect([await isStored(audio), await isStored(cover)]).toEqual([false, true]);
    expect(await db.select().from(blobOwners).where(eq(blobOwners.sha256, cover.sha))).toHaveLength(1);
  });

  it("go although somebody else published the audio as theirs", async () => {
    const audio = await uploadAudio(LUNA, "reposted");
    await publish(LUNA, 31683, track("files-reposted", audio));
    await publish(MARCUS, 31683, track("files-repost", audio));
    expect((await remove(LUNA, "files-reposted")).statusCode).toBe(200);
    expect(await isStored(audio)).toBe(false);
  });

  it("leave the audio of a duplicate, which names it by URL alone, until that goes too", async () => {
    const audio = await uploadAudio(LUNA, "duplicate");
    await publish(LUNA, 31683, track("files-original", audio));
    await publish(LUNA, 31683, track("files-copy", audio, undefined, { hash: false }));
    expect((await remove(LUNA, "files-original")).statusCode).toBe(200);
    expect(await isStored(audio)).toBe(true);
    expect((await remove(LUNA, "files-copy")).statusCode).toBe(200);
    expect(await isStored(audio)).toBe(false);
  });

  it("leave what the caller still uses in a release the server cannot read", async () => {
    const [audio, cover] = [await uploadAudio(LUNA, "keep"), await uploadCover(LUNA, "#666666")];
    await publish(LUNA, 31683, track("files-keep", audio, cover));
    // A list that is not one is refused before anything is touched.
    for (const bad of ["?keep=none", "?files=all", `?keep=${audio.sha.toUpperCase()}`, `?files=${audio.sha},`]) {
      expect((await remove(LUNA, "files-keep", bad)).statusCode, bad).toBe(400);
    }
    expect((await remove(LUNA, "files-keep", `?keep=${audio.sha},${"0".repeat(64)}&files=`)).statusCode).toBe(200);
    expect([await isStored(audio), await isStored(cover)]).toEqual([true, false]);

    await publish(LUNA, 31683, track("files-keep-all", audio));
    expect((await remove(LUNA, "files-keep-all", "?keep=all")).statusCode).toBe(200);
    expect(await isStored(audio)).toBe(true);
  });

  it("leave a picture that was uploaded for something else too, wherever that is", async () => {
    await seedSpace("files-space", "platform", [LUNA.pubkey]);
    for (const [color, opts, state] of [
      ["#888888", {}, "public"],
      ["#999999", { h: ["files-space"] }, "scoped"],
    ] as const) {
      const cover = await uploadCover(LUNA, color);
      const again = await uploadBlob(server, LUNA, await png(color, 11), { mime: "image/png", h: [...(opts.h ?? [])] });
      expect(again.statusCode, again.payload).toBeLessThan(300);
      expect(await ownerRows(cover.sha)).toEqual([{ pubkey: LUNA.pubkey, upload_state: state }]);
      await publish(LUNA, 31683, track("files-elsewhere", undefined, cover));
      expect((await remove(LUNA, "files-elsewhere")).statusCode).toBe(200);
      expect(await isStored(cover), state).toBe(true);
    }
  });

  it("go although the audio counts as uploaded for something else, when that dates from before the states", async () => {
    const audio = await uploadAudio(LUNA, "before-states");
    // What migration 0035 left of an older file: every row said `public`.
    await db.execute(sql`UPDATE app.blob_owners SET upload_state = 'public' WHERE sha256 = ${audio.sha}`);
    const publishAndRemove = async () => {
      await publish(LUNA, 31683, track("files-before-states", audio));
      expect((await remove(LUNA, "files-before-states")).statusCode).toBe(200);
      return isStored(audio);
    };
    await db.execute(
      sql`INSERT INTO app.schema_migrations (filename, applied_at)
          VALUES ('0035_media_storage.sql', now() - interval '1 day')`,
    );
    expect(await publishAndRemove()).toBe(true);
    await db.execute(sql`UPDATE app.music_uploads SET created_at = now() - interval '2 days'`);
    expect(await publishAndRemove()).toBe(false);
  });

  it("go whatever else names them when a moderator takes the release down", async () => {
    const [audio, cover] = [await uploadAudio(LUNA, "taken-down"), await uploadCover(LUNA, "#aaaaaa")];
    // The picture was also uploaded for a chat.
    expect((await uploadBlob(server, LUNA, await png("#aaaaaa", 11), { mime: "image/png" })).statusCode).toBeLessThan(300);
    await publish(LUNA, 31683, track("files-taken-down", audio, cover));
    await publish(LUNA, 31683, track("files-same-recording", audio));
    await publish(LUNA, 0, [], JSON.stringify({ picture: cover.url }));
    await publish(MARCUS, 31683, track("files-same-cover", undefined, cover));
    const coordinate = `31683:${LUNA.pubkey}:files-taken-down`;
    expect(await removeMusic({ coordinate }, { actor: MARCUS.pubkey })).toMatchObject({ ok: true, music: true });
    expect([await isStored(audio), await isStored(cover)]).toEqual([false, false]);
    for (const file of [audio, cover]) {
      expect((await server.inject({ method: "GET", url: `/${file.sha}` })).statusCode).toBe(404);
    }
  });

  it("leave a file that belongs to somebody else", async () => {
    const audio = await uploadAudio(LUNA, "not-yours");
    await publish(MARCUS, 31683, track("files-borrowed", audio));
    expect((await remove(MARCUS, "files-borrowed")).statusCode).toBe(200);
    expect(await isStored(audio)).toBe(true);
    // Nor may naming a file that has no owner left remove it.
    await db.delete(blobOwners).where(eq(blobOwners.sha256, audio.sha));
    await publish(MARCUS, 31683, track("files-borrowed", audio));
    expect((await remove(MARCUS, "files-borrowed")).statusCode).toBe(200);
    expect(await isStored(audio)).toBe(true);
  });
});

describe("files that the author names", () => {
  const list = (...files: Stored[]) => `?files=${files.map((f) => f.sha)}`;

  it("go with a release that was never on this relay", async () => {
    const [audio, cover] = [await uploadAudio(LUNA, "own-relay"), await uploadCover(LUNA, "#bbbbbb")];
    const res = await remove(LUNA, "files-own-relay", `${list(audio, cover)}&keep=`);
    expect(res.json()).toEqual({ data: { deleted: true, wasPublic: false } });
    expect([await isStored(audio), await isStored(cover)]).toEqual([false, false]);
    expect((await remove(LUNA, "files-own-relay", list(audio, cover))).statusCode).toBe(404);
  });

  it("stay when they are somebody else's, or used by something the server knows of", async () => {
    const [theirs, shared] = [await uploadAudio(MARCUS, "theirs"), await uploadAudio(LUNA, "shared")];
    const [avatar, shown] = [await uploadCover(LUNA, "#cccccc"), await uploadCover(LUNA, "#dddddd")];
    await publish(LUNA, 31683, track("files-other", shared));
    await publish(LUNA, 0, [], JSON.stringify({ picture: avatar.url }));
    await publish(MARCUS, 31683, track("files-guest", undefined, shown));
    const files = [theirs, shared, avatar, shown];
    expect((await remove(LUNA, "files-own-relay", list(...files))).statusCode).toBe(404);
    expect(await Promise.all(files.map(isStored))).toEqual([true, true, true, true]);
  });
});

describe("a deletion that breaks off", () => {
  it("has done nothing, and works the second time", async () => {
    const [audio, cover] = [await uploadAudio(LUNA, "breaks-off"), await uploadCover(LUNA, "#eeeeee")];
    const event = await publish(LUNA, 31683, track("files-breaks-off", audio, cover));
    await revisionService.captureRevision(`31683:${LUNA.pubkey}:files-breaks-off`, event);
    await db.execute(sql`CREATE FUNCTION app.test_refuse() RETURNS trigger LANGUAGE plpgsql
                         AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    try {
      // The files go in the order of their hashes: refuse the last one.
      const last = [audio.sha, cover.sha].sort()[1];
      await db.execute(sql`CREATE TRIGGER test_refuse BEFORE DELETE ON app.blob_owners FOR EACH ROW
                           WHEN (OLD.sha256 = ${sql.raw(`'${last}'`)}) EXECUTE FUNCTION app.test_refuse()`);
      expect((await remove(LUNA, "files-breaks-off")).statusCode).toBe(500);
    } finally {
      await db.execute(sql`DROP FUNCTION app.test_refuse() CASCADE`);
    }
    expect(await tracksOf(LUNA)).toContain("files-breaks-off");
    expect([await isStored(audio), await isStored(cover)]).toEqual([true, true]);

    expect((await remove(LUNA, "files-breaks-off")).json()).toEqual({ data: { deleted: true, wasPublic: true } });
    expect([await isStored(audio), await isStored(cover)]).toEqual([false, false]);
  });

  it("leaves no bytes behind when the author names them again", async () => {
    // The rows went, and then the server stopped before it removed the file.
    const audio = await uploadAudio(LUNA, "half-gone");
    const path = join(BLOB_DIR, audio.sha);
    const bytes = await readFile(path);
    await remove(LUNA, "files-half-gone", `?files=${audio.sha}`);
    await writeFile(path, bytes);
    expect((await remove(LUNA, "files-half-gone", `?files=${audio.sha}`)).statusCode).toBe(404);
    expect(existsSync(path)).toBe(false);
  });
});

describe("the identifier of a release", () => {
  const removed = async (slug: string) => (await remove(LUNA, encodeURIComponent(slug))).statusCode;

  it.each([
    ["empty, as from a title without a letter", ""],
    ["one that ends in a space", "neighbour "],
    ["a long one", "n".repeat(1000)],
    ["one with slashes, percent signs and any script", "夜/50% off/ÄÖ ?#"],
  ])("can be %s", async (_what, slug) => {
    await deleteRelayEventsByPubkey([LUNA.pubkey]);
    await publish(LUNA, 31683, track("neighbour"));
    await publish(LUNA, 31683, track(slug));
    // The relay stores an empty one like any other; the helper does not.
    await db.execute(sql`UPDATE relay.events SET d_tag = ${slug} WHERE pubkey = ${LUNA.pubkey} AND d_tag IS NULL`);
    expect(await removed(slug)).toBe(200);
    expect(await tracksOf(LUNA)).toEqual(["neighbour"]);
  });

  it("is only that: no other tag with the same text counts, and one that is too long is refused", async () => {
    await deleteRelayEventsByPubkey([LUNA.pubkey]);
    await publish(LUNA, 31683, [["d", "one"], ["title", "d"]]);
    expect(await removed("title")).toBe(404);
    expect(await removed("n".repeat(1001))).toBe(414);
    expect(await tracksOf(LUNA)).toEqual(["one"]);
  });
});

describe("the answer to a deletion", () => {
  it("says whether other relays may still hold a public version", async () => {
    await publish(LUNA, 31683, [...track("files-private"), ["visibility", "private"]]);
    expect((await remove(LUNA, "files-private")).json().data).toEqual({ deleted: true, wasPublic: false });

    const first = await publish(LUNA, 31683, track("files-was-public"));
    await revisionService.captureRevision(`31683:${LUNA.pubkey}:files-was-public`, first);
    await deleteRelayEventsByPubkey([LUNA.pubkey]);
    await publish(LUNA, 31683, [...track("files-was-public"), ["visibility", "private"]]);
    expect((await remove(LUNA, "files-was-public")).json().data).toEqual({ deleted: true, wasPublic: true });
  });
});
