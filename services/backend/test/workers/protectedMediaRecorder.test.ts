/**
 * The pass that notes which files private and space releases name
 * (src/workers/protectedMediaRecorder.ts). What a note does is tested in
 * test/routes/deletedReleaseMedia.test.ts.
 *
 * One test, in the order a backend goes through it: the first pass of this
 * file is the first one after a start.
 */
import { afterAll, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { sha256Hex } from "../helpers/media.js";
import { deleteRelayEventsBySlugPrefix, insertMusicEvent } from "../helpers/relayEvents.js";
import { LUNA } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { blobOwners, blobs } from "../../src/db/schema/blobs.js";
import { recordNewReleases } from "../../src/workers/protectedMediaRecorder.js";

const SLUG = "recorder";
afterAll(() => deleteRelayEventsBySlugPrefix(SLUG));

/** A private track whose storing began `ago`. */
async function release(name: string, ago: string) {
  const sha256 = sha256Hex(`${SLUG} ${name}`);
  await db.insert(blobs).values({ sha256, size: 1, type: "audio/mpeg", uploaded: 1 });
  await db.insert(blobOwners).values({ sha256, pubkey: LUNA.pubkey });
  const id = await insertMusicEvent({
    kind: 31683, pubkey: LUNA.pubkey, slug: `${SLUG}-${name}`, imetaSha: sha256, visibility: "private",
  });
  await db.execute(sql`UPDATE relay.events SET first_seen = now() - ${ago}::interval WHERE id = ${id}`);
}

const noted = async () =>
  ((await db.execute(sql`SELECT d_tag FROM app.protected_media ORDER BY d_tag`)) as unknown as Array<{ d_tag: string }>)
    .map((r) => r.d_tag.slice(SLUG.length + 1));

it("reads every release until a pass has worked, and then the new ones", async () => {
  await deleteRelayEventsBySlugPrefix(SLUG);
  await release("old", "1 year");

  const execute = db.execute.bind(db);
  const spy = vi
    .spyOn(db, "execute")
    .mockImplementationOnce(execute as typeof db.execute)
    .mockRejectedValueOnce(new Error("connection lost"));
  await expect(recordNewReleases()).rejects.toThrow("connection lost");
  spy.mockRestore();
  expect(await noted()).toEqual([]);

  await recordNewReleases();
  expect(await noted()).toEqual(["old"]);

  // The relay began to write this one before the last pass, which could not
  // see it yet.
  await release("slow", "4 minutes");
  await release("not new", "1 hour");
  await recordNewReleases();
  expect(await noted()).toEqual(["old", "slow"]);
});
