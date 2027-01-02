/** A space's own emoji: who may change the list, and what may go on it. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { blobOwners, blobs, type BlobUploadState } from "../../src/db/schema/blobs.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { spaceEmoji } from "../../src/db/schema/spaceEmoji.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { config } from "../../src/config.js";
import { MAX_EMOJI_BYTES, MAX_SPACE_EMOJI } from "../../src/services/spaceEmojiService.js";
import { flushSpaceSignal, setSpaceSignalPublisherForTests, type SpaceSignalEvent } from "../../src/services/spaceSignalService.js";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { JAYDEE, LUNA, MARCUS } from "../helpers/testUsers.js";

let server: FastifyInstance;
const SPACE = "emoji-space";
const sha = (n: number) => n.toString(16).padStart(64, "0");

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

async function createSpace(id: string, by: string) {
  const res = await server.inject({
    method: "POST",
    url: "/spaces",
    headers: { "x-auth-pubkey": by },
    payload: { id, name: id, hostRelay: "wss://relay.example.com" },
  });
  expect(res.statusCode).toBe(200);
}

async function upload(
  n: number,
  { by = LUNA.pubkey, type = "image/png", size = 2000, state = "public" as BlobUploadState } = {},
) {
  await db.insert(blobs).values({ sha256: sha(n), size, type, uploaded: 1 }).onConflictDoNothing();
  await db.insert(blobOwners).values({ sha256: sha(n), pubkey: by, uploadState: state });
  return sha(n);
}

const as = (pubkey?: string) => (pubkey ? { "x-auth-pubkey": pubkey } : {});
const add = (shortcode: string, sha256: string, by: string | undefined = LUNA.pubkey, space = SPACE) =>
  server.inject({ method: "POST", url: `/spaces/${space}/emoji`, headers: as(by), payload: { shortcode, sha256 } });
const remove = (shortcode: string, by = LUNA.pubkey, space = SPACE) =>
  server.inject({ method: "DELETE", url: `/spaces/${space}/emoji/${shortcode}`, headers: as(by) });
const list = async (by?: string, space = SPACE) =>
  (await server.inject({ method: "GET", url: `/spaces/${space}/emoji`, headers: as(by) })).json().data;

beforeEach(async () => {
  await createSpace(SPACE, LUNA.pubkey);
  await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: MARCUS.pubkey });
});

describe("the list", () => {
  it("is in the order things were added, with addresses on this server", async () => {
    expect(await list()).toEqual([]);
    expect((await add("crate", await upload(1))).json().data).toEqual({ shortcode: "crate", url: `${config.publicUrl}/${sha(1)}.png` });
    await add("amp", await upload(2, { type: "image/gif" }));
    expect(await list(MARCUS.pubkey)).toEqual([
      { shortcode: "crate", url: `${config.publicUrl}/${sha(1)}.png` },
      { shortcode: "amp", url: `${config.publicUrl}/${sha(2)}.gif` },
    ]);
  });

  it("keeps two spaces' emoji of one name apart", async () => {
    await createSpace("emoji-other", LUNA.pubkey);
    await add("crate", await upload(1));
    await add("crate", await upload(2), LUNA.pubkey, "emoji-other");
    await remove("crate");
    expect(await list()).toEqual([]);
    expect(await list(undefined, "emoji-other")).toHaveLength(1);
  });

  it("loses an emoji whose file is gone, and all of them with the space", async () => {
    await add("crate", await upload(1));
    await add("amp", await upload(2));
    await db.delete(blobs).where(eq(blobs.sha256, sha(1)));
    expect((await list()).map((e: { shortcode: string }) => e.shortcode)).toEqual(["amp"]);
    await db.delete(spaces).where(eq(spaces.id, SPACE));
    expect(await db.select().from(spaceEmoji)).toEqual([]);
  });

  it("of an invite-only space is for its members once the gate is on", async () => {
    await add("crate", await upload(1));
    await db.update(spaces).set({ listed: false }).where(eq(spaces.id, SPACE));
    const before = config.spaceReadGate;
    config.spaceReadGate = "enforce";
    try {
      expect(await list(MARCUS.pubkey)).toHaveLength(1);
      const outside = await server.inject({ method: "GET", url: `/spaces/${SPACE}/emoji`, headers: as(JAYDEE.pubkey) });
      expect(outside.statusCode).toBe(404);
    } finally {
      config.spaceReadGate = before;
    }
  });
});

describe("changing it", () => {
  it("is for whoever manages the space", async () => {
    const file = await upload(1, { by: MARCUS.pubkey });
    expect((await add("crate", file, MARCUS.pubkey)).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: `/spaces/${SPACE}/emoji`, payload: { shortcode: "crate", sha256: file } })).statusCode).toBe(401);
    await add("crate", await upload(2));
    expect((await remove("crate", MARCUS.pubkey)).statusCode).toBe(403);
    expect(await list()).toHaveLength(1);
  });

  it("takes only an image the caller uploaded for everyone to see", async () => {
    expect((await add("none", sha(9))).json().code).toBe("NO_IMAGE");
    expect((await add("theirs", await upload(1, { by: MARCUS.pubkey }))).json().code).toBe("NO_IMAGE");
    expect((await add("private", await upload(2, { state: "scoped" }))).json().code).toBe("NO_IMAGE");
    expect((await add("drawing", await upload(3, { type: "image/svg+xml" }))).json().code).toBe("NOT_AN_IMAGE");
    expect((await add("song", await upload(4, { type: "audio/mpeg" }))).json().code).toBe("NOT_AN_IMAGE");
    expect((await add("huge", await upload(5, { size: MAX_EMOJI_BYTES + 1 }))).statusCode).toBe(413);
    expect(await list()).toEqual([]);
  });

  it("takes a plain name, once whatever its case, and not the built-in pack's", async () => {
    const file = await upload(1);
    for (const bad of ["a", "two words", "dash-ed", "x".repeat(33), "", "soot_lurk", "SOOT_x"]) {
      expect((await add(bad, file)).statusCode).toBe(400);
    }
    expect((await add("Crate", file)).statusCode).toBe(200);
    expect((await add("crate", file)).json().code).toBe("NAME_TAKEN");
  });

  it("stops at the limit, also for several at once", async () => {
    const file = await upload(1);
    await db.insert(spaceEmoji).values(
      Array.from({ length: MAX_SPACE_EMOJI - 1 }, (_, i) => ({ spaceId: SPACE, shortcode: `e_${i}`, sha256: file, createdBy: LUNA.pubkey })),
    );
    const answers = await Promise.all([add("one", file), add("two", file), add("three", file)]);
    expect(answers.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
    expect(await list()).toHaveLength(MAX_SPACE_EMOJI);
  });

  it("says 404 for a space or an emoji that isn't there", async () => {
    expect((await add("crate", await upload(1), LUNA.pubkey, "no-such-space")).statusCode).toBe(404);
    expect((await remove("crate")).statusCode).toBe(404);
  });
});

describe("telling the clients", () => {
  let sent: SpaceSignalEvent[] = [];
  let restore = () => {};
  const key = config.ingestSecretKey;
  beforeEach(() => {
    config.ingestSecretKey = "11".repeat(32);
    sent = [];
    restore = setSpaceSignalPublisherForTests(async (e) => {
      sent.push(e);
    });
  });
  afterEach(() => {
    restore();
    config.ingestSecretKey = key;
  });
  const whats = async () => {
    await flushSpaceSignal(SPACE);
    return sent.splice(0).flatMap((e) => e.tags.filter((t) => t[0] === "what").map((t) => t[1]));
  };

  it("names emoji when one is added or removed, and nothing for a refusal", async () => {
    const file = await upload(1);
    await add("crate", file);
    expect(await whats()).toContain("emoji");
    await add("crate", file);
    expect(await whats()).toEqual([]);
    await remove("crate");
    expect(await whats()).toEqual(["emoji"]);
  });
});
