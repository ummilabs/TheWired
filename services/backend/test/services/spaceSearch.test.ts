/**
 * The search index of listed spaces: it is kept equal to the directory, and
 * the directory is what answers.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.mock("../../src/lib/meilisearch.js", async () =>
  (await import("../helpers/fakeSearchEngine.js")).meilisearchMock);

import { db } from "../../src/db/connection.js";
import { spaces, spaceTags } from "../../src/db/schema/spaces.js";
import { discoveryService } from "../../src/services/discoveryService.js";
import { syncSpaceIndex } from "../../src/services/spaceSearch.js";
import { searchEngine } from "../helpers/fakeSearchEngine.js";

const index = () => searchEngine.index("spaces");
const held = () => index().docs().map((d) => d.space_id).sort();
const found = async (search: string) => (await discoveryService.getListedSpaces({ search })).map((s) => s.id).sort();

async function space(id: string, opts: { name?: string; about?: string; tags?: string[]; listed?: boolean } = {}) {
  const { name = `Space ${id}`, about, tags = [], listed = true } = opts;
  await db.insert(spaces).values({ id, hostRelay: "wss://r", name, about, listed, createdAt: 0 });
  for (const tag of tags) await addTag(id, tag);
}
const addTag = (spaceId: string, tag: string) => db.insert(spaceTags).values({ id: `${spaceId}:${tag}`, spaceId, tag });
const update = (id: string, set: Partial<typeof spaces.$inferInsert>) => db.update(spaces).set(set).where(eq(spaces.id, id));

beforeEach(() => searchEngine.reset());

describe("the index of spaces", () => {
  it("holds the listed ones, whatever their id looks like", async () => {
    await space("a/b c'ü", { name: "Night Garden", about: "Ambient", tags: ["drone", "ambient"] });
    await space("hidden", { listed: false });
    await syncSpaceIndex();
    expect(index().docs()).toEqual([
      { id: expect.stringMatching(/^[0-9a-f]{64}$/), space_id: "a/b c'ü", name: "Night Garden", about: "Ambient", tags: ["ambient", "drone"] },
    ]);
  });

  it("follows the directory: renamed, tagged, taken off and back on", async () => {
    await space("a");
    await space("b");
    await syncSpaceIndex();
    index().writes = [];
    await syncSpaceIndex();
    expect(index().writes).toEqual([]);

    await update("a", { name: "Renamed" });
    await addTag("a", "new");
    await update("b", { listed: false });
    await syncSpaceIndex();
    expect(index().docs()).toEqual([expect.objectContaining({ space_id: "a", name: "Renamed", tags: ["new"] })]);
    expect(index().writes).toHaveLength(2);

    await update("b", { listed: true });
    await syncSpaceIndex();
    expect(held()).toEqual(["a", "b"]);
  });

  it("is filled when the engine has not made it yet, but not when it cannot be read", async () => {
    await space("a");
    const fail = (code: string) => () => Promise.reject(Object.assign(new Error(code), { cause: { code } }));
    index().getDocuments = fail("internal");
    await expect(syncSpaceIndex()).rejects.toThrow("internal");
    expect(index().writes).toEqual([]);
    index().getDocuments = fail("index_not_found");
    await syncSpaceIndex();
    expect(held()).toEqual(["a"]);
  });

  it("is read to the end when it holds more than one step reads", async () => {
    await db.insert(spaces).values(
      Array.from({ length: 450 }, (_, i) => ({ id: `s${i}`, hostRelay: "wss://r", name: `Space ${i}`, listed: true, createdAt: 0 })),
    );
    await syncSpaceIndex();
    await db.delete(spaces).where(eq(spaces.id, "s449"));
    index().writes = [];
    await syncSpaceIndex();
    expect(index().writes).toEqual([{ op: "delete", ids: [expect.any(String)] }]);
    expect(index().docs()).toHaveLength(449);
  });
});

describe("a search of the directory", () => {
  it("finds what the index finds, and what only plain matching does", async () => {
    await space("tagged", { tags: ["techno"] });
    await space("named", { name: "Technoir" });
    await space("other");
    await syncSpaceIndex();
    await space("brand-new", { about: "no document yet, but techno" });
    expect(await found("techno")).toEqual(["brand-new", "named", "tagged"]);
    expect(await found("nothing like it")).toEqual([]);
  });

  it("never shows a space that was taken off the directory, however long its document stays", async () => {
    await space("a", { tags: ["techno"] });
    await syncSpaceIndex();
    await update("a", { listed: false });
    expect(held()).toEqual(["a"]);
    expect(await found("techno")).toEqual([]);
  });

  it("goes on without the engine", async () => {
    await space("a", { name: "Techno" });
    index().search = () => Promise.reject(new Error("connect ECONNREFUSED"));
    expect(await found("techno")).toEqual(["a"]);
  });

  it("takes signs as they are: the engine would answer them with every space", async () => {
    await space("a", { name: "100% techno" });
    await space("b", { name: "Techno \u{1F525}" });
    await syncSpaceIndex();
    expect(await found("%")).toEqual(["a"]);
    expect(await found(" - ")).toEqual([]);
    expect(await found("\u{1F525}")).toEqual(["b"]);
  });

  it("does not ask the engine when there is nothing to search for", async () => {
    await space("a");
    expect(await discoveryService.getListedSpaces({})).toHaveLength(1);
    expect(index().searches).toEqual([]);
  });
});
