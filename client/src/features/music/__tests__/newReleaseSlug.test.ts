import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import type { NostrEvent, NostrFilter } from "@/types/nostr";

const h = vi.hoisted(() => ({ asked: [] as [unknown, string[]][], onRelay: [] as unknown[], answers: true }));
vi.mock("@/lib/nostr/relayFetch", () => ({
  fetchPage: async (filter: unknown, urls: string[]) => {
    h.asked.push([filter, urls]);
    return { events: h.onRelay, complete: h.answers };
  },
}));

import { deleteEvent, putEvent } from "@/lib/db/eventStore";
import { APP_RELAY } from "@/lib/nostr/constants";
import { store } from "@/store";
import { addAlbum, addTrack } from "@/store/slices/musicSlice";
import type { MusicVisibility } from "@/types/music";
import { newReleaseSlug, type DraftSlugs } from "../newReleaseSlug";

const ME = "a".repeat(64);
const PROJECT = "c".repeat(64);
const RANDOM = /^[0-9a-z]{16}$/;
const ENDING = /^intro-[0-9a-z]{6}$/;
const TRACK = 31683;
const ALBUM = 33123;

const track = (title: string, visibility: MusicVisibility = "public", pubkey?: string) => ({ kind: TRACK, pubkey: pubkey ?? ME, title, visibility });
const event = (id: string, kind: number, pubkey: string, d: string): NostrEvent => ({
  id: id.repeat(64), kind, pubkey, created_at: 1, content: "", sig: "", tags: [["d", d]],
});

beforeEach(async () => {
  h.asked = [];
  h.onRelay = [];
  h.answers = true;
  store.dispatch({ type: "store/RESET_ALL" });
  await deleteEvent("1".repeat(64));
});

describe("the address of a new release", () => {
  it("is named after the title only when the release is public", async () => {
    expect(await newReleaseSlug(track("Night Drive (Demo)"), new Map())).toBe("night-drive-demo");
    h.asked = [];
    for (const visibility of ["private", "space", "local"] as const) {
      const slug = await newReleaseSlug(track("Night Drive (Demo)", visibility), new Map());
      expect(slug).toMatch(RANDOM);
    }
    // Nor is a relay asked about such a title.
    expect(h.asked).toEqual([]);
  });

  it("stays the same when a form is sent again, and differs between drafts", async () => {
    const drafts: DraftSlugs = new Map();
    const album = await newReleaseSlug({ ...track("Demo", "private"), kind: ALBUM }, drafts);
    const first = await newReleaseSlug(track("Demo", "private"), drafts, "track-1");
    const second = await newReleaseSlug(track("Demo", "private"), drafts, "track-2");
    expect(await newReleaseSlug({ ...track("Demo (renamed)", "private"), kind: ALBUM }, drafts)).toBe(album);
    expect(await newReleaseSlug(track("Demo", "private"), drafts, "track-1")).toBe(first);
    expect(new Set([album, first, second]).size).toBe(3);

    drafts.clear();
    expect(await newReleaseSlug({ ...track("Demo", "private"), kind: ALBUM }, drafts)).not.toBe(album);
  });

  it("gives public titles with no letters to use an address of their own", async () => {
    const a = await newReleaseSlug(track("夜"), new Map());
    const b = await newReleaseSlug(track("海"), new Map());
    expect(a).toMatch(RANDOM);
    expect(b).not.toBe(a);
  });
});

describe("a title that has a release already", () => {
  it.each<[string, () => unknown]>([
    ["loaded", () => store.dispatch(addTrack(makeTrack(ME, "intro")))],
    ["only in the cache", () => putEvent(event("1", TRACK, ME, "intro"))],
    ["only on the relay", () => (h.onRelay = [event("2", TRACK, ME, "intro")])],
  ])("gets an ending when that one is %s", async (_, known) => {
    await known();
    expect(await newReleaseSlug(track("Intro"), new Map())).toMatch(ENDING);
  });

  it("may have one when the relay doesn't answer, and gets an ending too", async () => {
    h.answers = false;
    expect(await newReleaseSlug(track("Intro"), new Map())).toMatch(ENDING);
  });

  it("is looked for among the releases of whoever signs", async () => {
    const other = "d".repeat(64);
    store.dispatch(addTrack(makeTrack(other, "intro")));
    store.dispatch(addAlbum(makeAlbum(PROJECT, "intro")));
    expect(await newReleaseSlug(track("Intro", "public", PROJECT), new Map())).toBe("intro");
    const [filter, urls] = h.asked[0] as [NostrFilter, string[]];
    expect(filter).toMatchObject({ kinds: [TRACK], authors: [PROJECT], "#d": ["intro"] });
    expect(urls).toEqual([APP_RELAY]);

    store.dispatch(addTrack(makeTrack(PROJECT, "intro")));
    expect(await newReleaseSlug(track("Intro", "public", PROJECT), new Map())).toMatch(ENDING);
  });

  it("isn't looked for when the project's key is made for it", async () => {
    store.dispatch(addAlbum(makeAlbum(ME, "intro")));
    expect(await newReleaseSlug({ kind: ALBUM, title: "Intro", visibility: "public" }, new Map())).toBe("intro");
    expect(h.asked).toEqual([]);
  });

  it("keeps its address when a form is sent again, although the first try arrived", async () => {
    const drafts: DraftSlugs = new Map();
    const slug = await newReleaseSlug(track("Outro"), drafts);
    store.dispatch(addTrack(makeTrack(ME, slug)));
    expect(await newReleaseSlug(track("Outro"), drafts)).toBe(slug);
    expect(await newReleaseSlug(track("Outro"), new Map())).not.toBe(slug);
  });

  it("is told apart within one form, but not from the project of that name", async () => {
    const drafts: DraftSlugs = new Map();
    const album = await newReleaseSlug({ ...track("Reprise"), kind: ALBUM }, drafts);
    const [first, second] = await Promise.all([
      newReleaseSlug(track("Reprise"), drafts, "track-1"),
      newReleaseSlug(track("Reprise"), drafts, "track-2"),
    ]);
    expect([album, first]).toEqual(["reprise", "reprise"]);
    expect(second).toMatch(/^reprise-[0-9a-z]{6}$/);
  });
});
