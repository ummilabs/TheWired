/** Deleting several tracks at once: what was published goes with one deletion, a draft without any. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  deletions: [] as string[][],
  refuse: false,
  server: [] as string[],
  drafts: new Set<string>(),
}));

vi.mock("../releaseDeletion", () => ({
  publishDeletion: async (releases: { eventId: string }[]) => {
    if (h.refuse) throw new Error("The signer said no");
    h.deletions.push(releases.map((r) => r.eventId));
  },
}));
vi.mock("@/lib/api/music", () => ({
  deleteMusic: async (_type: string, _pubkey: string, slug: string) => void h.server.push(slug),
}));
vi.mock("@/lib/db/musicStore", async (original) => ({
  ...(await original<typeof import("@/lib/db/musicStore")>()),
  getLocalEventIds: async () => h.drafts,
  removeLocalEventId: async (id: string) => void h.drafts.delete(id),
}));

import { store } from "@/store";
import { login, logout } from "@/store/slices/identitySlice";
import { addTrack } from "@/store/slices/musicSlice";
import { makeTrack } from "@/__tests__/fixtures/music";
import { deleteTracks } from "../useDeleteMusic";

const ME = "a".repeat(64);
const [one, two, draft] = ["one", "two", "draft"].map((slug) => makeTrack(ME, slug));
const here = () => Object.keys(store.getState().music.tracks);

beforeEach(() => {
  h.deletions = [];
  h.refuse = false;
  h.server = [];
  h.drafts = new Set([draft.eventId]);
  store.dispatch(logout());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  for (const track of [one, two, draft]) store.dispatch(addTrack(track));
});

describe("deleteTracks", () => {
  it("sends one deletion for what was published and tells nobody about a draft", async () => {
    await deleteTracks([one, two, draft]);
    expect(h.deletions).toEqual([[one.eventId, two.eventId]]);
    expect(h.server).toEqual(["one", "two"]);
    expect(h.drafts.size).toBe(0);
    expect(here()).toEqual([]);
  });

  it("changes nothing here when the deletion isn't signed", async () => {
    h.refuse = true;
    await expect(deleteTracks([one, two, draft])).rejects.toThrow("The signer said no");
    expect(h.server).toEqual([]);
    expect(h.drafts.size).toBe(1);
    expect(here()).toHaveLength(3);
  });
});
