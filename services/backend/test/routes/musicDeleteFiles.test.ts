/**
 * Which files a deleted release takes with it: its audio and its cover, unless
 * something else still names them. The same bytes are stored once, so a cover
 * can also be the artist's avatar, and two releases can share a recording.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, type TestUser } from "../helpers/testUsers.js";
import { wavBytes } from "../helpers/audio.js";
import { png, seedSpace } from "../helpers/media.js";
import { deleteRelayEventsByPubkey, ensureRelayEventsTable, insertRelayEvent } from "../helpers/relayEvents.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { blobOwners, blobs } from "../../src/db/schema/blobs.js";
import { musicUploads } from "../../src/db/schema/music.js";
import { onboardingConfig } from "../../src/db/schema/onboarding.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { nanoid } from "../../src/lib/id.js";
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
  const event = { id: nanoid(32), pubkey: user.pubkey, kind, tags, content, created_at: 1_800_000_000, sig: "0" };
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

async function isStored(file: Stored): Promise<boolean> {
  const rows = await db.select().from(blobs).where(eq(blobs.sha256, file.sha));
  const onDisk = existsSync(join(BLOB_DIR, file.sha));
  expect(onDisk).toBe(rows.length > 0);
  return onDisk;
}

beforeAll(async () => {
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
    for (const bad of ["?keep=", "?keep=all", `?keep=${audio.sha.toUpperCase()}`, `?keep=${audio.sha},`]) {
      expect((await remove(LUNA, "files-keep", bad)).statusCode, bad).toBe(400);
    }
    expect((await remove(LUNA, "files-keep", `?keep=${audio.sha},${"0".repeat(64)}`)).statusCode).toBe(200);
    expect([await isStored(audio), await isStored(cover)]).toEqual([true, false]);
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
