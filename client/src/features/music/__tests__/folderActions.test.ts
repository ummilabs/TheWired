/**
 * Folder publish / unpublish / delete ordering (docs/MUSIC_LIBRARY_SYNC.md
 * §4): the folder doc reaches the app relay before its public 30119, a
 * failed publish leaves the folder as it was, and deleting a published
 * folder never leaves its playlist up with no folder to take it down from.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  docLands: true,
  publishError: null as string | null,
  published: [] as Array<{ kind: number; tags: string[][]; created_at: number }>,
}));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: vi.fn(async (unsigned: { kind: number; tags: string[][]; created_at: number }) => {
    if (h.publishError) throw new Error(h.publishError);
    h.published.push(unsigned);
    return unsigned;
  }),
}));
vi.mock("../librarySync", () => ({
  publishFolderDocNow: vi.fn(async () => h.docLands),
}));

import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addAlbum, addPlaylist, addTrack, musicLibraryHydrated } from "@/store/slices/musicSlice";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import {
  createFolder,
  deleteFolderById,
  folderById,
  publishFolderById,
  publishableTracks,
  unpublishFolderById,
} from "../folderActions";

const ME = "e".repeat(64);
const ARTIST = "c".repeat(64);
const track = `31683:${ARTIST}:song`;

beforeEach(() => {
  h.docLands = true;
  h.publishError = null;
  h.published = [];
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(
    musicLibraryHydrated({ arrays: {}, record: null, rowUpdatedAt: 100, folderDocs: {}, recentlyPlayedIds: [], readFailed: false }),
  );
  store.dispatch(addTrack(makeTrack(ARTIST, "song")));
});

const playlists = () => h.published.filter((e) => e.kind === 30119);

describe("publishing a folder", () => {
  it("publishes the labelled 30119 after the folder doc landed", async () => {
    const id = createFolder("road trip", [track])!;
    await expect(publishFolderById(id)).resolves.toBe(true);
    expect(playlists()).toHaveLength(1);
    expect(playlists()[0].tags).toContainEqual(["l", "music_folder", "thewired"]);
    expect(folderById(id)?.publishedAs).toBe(`30119:${ME}:${id}`);
  });

  it("does not publish the 30119 when the folder doc didn't reach the app relay, and keeps the folder private", async () => {
    const id = createFolder("road trip", [track])!;
    h.docLands = false;
    await expect(publishFolderById(id)).rejects.toThrow();
    expect(playlists()).toHaveLength(0);
    expect(folderById(id)?.publishedAs).toBeUndefined();
  });

  it("rolls the published state back when the 30119 can't be signed or sent", async () => {
    const id = createFolder("road trip", [track])!;
    h.publishError = "User rejected the request";
    await expect(publishFolderById(id)).rejects.toThrow("User rejected");
    expect(folderById(id)?.publishedAs).toBeUndefined();
    expect(folderById(id)?.publishedAt).toBeUndefined();
  });

  it("a failed re-publish keeps the previous published copy's stamp", async () => {
    const id = createFolder("road trip", [track])!;
    await publishFolderById(id);
    const before = folderById(id)!;
    h.publishError = "relay unreachable";
    await expect(publishFolderById(id)).rejects.toThrow();
    expect(folderById(id)?.publishedAs).toBe(before.publishedAs);
    expect(folderById(id)?.publishedAt).toBe(before.publishedAt);
  });
});

describe("deleting a published folder", () => {
  it("retracts the playlist, then deletes the folder", async () => {
    const id = createFolder("road trip", [track])!;
    await publishFolderById(id);
    await deleteFolderById(id);
    expect(folderById(id)).toBeUndefined();
    const last = playlists()[playlists().length - 1];
    expect(last.tags).toContainEqual(["deleted", "true"]);
  });

  it("keeps the folder (and says so) when the retraction fails", async () => {
    const id = createFolder("road trip", [track])!;
    await publishFolderById(id);
    h.publishError = "relay unreachable";
    await expect(deleteFolderById(id)).rejects.toThrow();
    expect(folderById(id)).toBeDefined();
    expect(folderById(id)?.publishedAs).toBe(`30119:${ME}:${id}`);
  });

  it("unpublish keeps the folder published when the retraction fails", async () => {
    const id = createFolder("road trip", [track])!;
    await publishFolderById(id);
    h.publishError = "relay unreachable";
    await expect(unpublishFolderById(id)).rejects.toThrow();
    expect(folderById(id)?.publishedAs).toBe(`30119:${ME}:${id}`);
  });
});

describe("releases that aren't public", () => {
  const last = () => playlists()[playlists().length - 1];
  const listed = () => last().tags.filter((t) => t[0] === "a").map((t) => t[1]);
  const open = makeTrack(ARTIST, "open");
  const secret = makeTrack(ME, "secret", { visibility: "private" });
  const members = makeTrack(ME, "members", { visibility: "space", spaceIds: ["one"] });

  beforeEach(() => {
    for (const t of [open, secret, members]) store.dispatch(addTrack(t));
  });

  it("stay out of a published folder, those of a project in it too", async () => {
    const album = makeAlbum(ME, "lp", { trackRefs: [members.addressableId, open.addressableId] });
    store.dispatch(addAlbum(album));
    const id = createFolder("road trip", [secret.addressableId, album.addressableId])!;
    expect(publishableTracks(folderById(id)!)).toEqual({ refs: [open.addressableId], leftOut: 2 });
    await publishFolderById(id);
    expect(listed()).toEqual([open.addressableId]);
  });

  it("leave nothing to publish when there is nothing else", async () => {
    const id = createFolder("drafts", [secret.addressableId])!;
    await expect(publishFolderById(id)).resolves.toBe(false);
    expect(playlists()).toHaveLength(0);
    expect(folderById(id)?.publishedAs).toBeUndefined();
  });

  it("count as such when they aren't loaded, unless the copy or an open project lists them already", async () => {
    const [direct, ofSecret, ofOpen] = ["direct", "of-secret", "of-open"].map((d) => `31683:${ARTIST}:${d}`);
    const projects = [
      makeAlbum(ARTIST, "secret-lp", { visibility: "private", trackRefs: [ofSecret, open.addressableId] }),
      makeAlbum(ARTIST, "open-lp", { trackRefs: [ofOpen] }),
    ];
    for (const project of projects) store.dispatch(addAlbum(project));
    const id = createFolder("road trip", [direct, ...projects.map((p) => p.addressableId)])!;
    expect(publishableTracks(folderById(id)!)).toEqual({ refs: [open.addressableId, ofOpen], leftOut: 2 });

    // Published with it when it was loaded
    await publishFolderById(id);
    const copy = { ...makeAlbum(ME, id), addressableId: folderById(id)!.publishedAs!, trackRefs: [direct] };
    store.dispatch(addPlaylist(copy));
    expect(publishableTracks(folderById(id)!)).toEqual({ refs: [direct, open.addressableId, ofOpen], leftOut: 1 });
  });

  it("may be in a copy for their own space, whose retraction stays there too", async () => {
    const id = createFolder("road trip", [members.addressableId, secret.addressableId, open.addressableId])!;
    await publishFolderById(id);
    // Another app gave the published copy to a space.
    store.dispatch(addPlaylist({
      addressableId: `30119:${ME}:${id}`,
      eventId: "x",
      pubkey: ME,
      title: "road trip",
      trackRefs: [],
      createdAt: folderById(id)!.publishedAt! + 1,
      visibility: "space",
      spaceIds: ["one"],
      channelId: "music",
    }));
    await publishFolderById(id);
    expect(listed()).toEqual([members.addressableId, open.addressableId]);
    await unpublishFolderById(id);
    expect(last().tags).toEqual(expect.arrayContaining([["deleted", "true"], ["h", "one"], ["channel", "music"]]));
  });
});
