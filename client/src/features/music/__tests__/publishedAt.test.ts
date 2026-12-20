import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { store, resetAll } from "@/store";
import { addAlbum, addTrack } from "@/store/slices/musicSlice";
import type { MusicAlbum, MusicTrack } from "@/types/music";
import type { NostrEvent } from "@/types/nostr";
import { buildAlbumEvent, buildTrackEvent } from "../musicEventBuilder";
import { parseTrackEvent } from "../trackParser";

const PK = "a".repeat(64);
const NOW = 1_800_000_000;

const trackParams = (extra: Record<string, unknown> = {}) => ({
  slug: "song",
  title: "Song",
  artist: "Ada",
  audioUrl: "https://blobs.example/song.mp3",
  ...extra,
});
const publishedAtOf = (e: { tags: string[][] }) => e.tags.find((t) => t[0] === "published_at")?.[1];
const known = (extra: Partial<MusicTrack>): MusicTrack =>
  ({
    addressableId: `31683:${PK}:song`,
    eventId: "e1",
    pubkey: PK,
    title: "Song",
    artist: "Ada",
    artistPubkeys: [],
    featuredArtists: [],
    collaborators: [],
    hashtags: [],
    variants: [],
    createdAt: NOW - 5000,
    spaceIds: [],
    visibility: "public",
    ...extra,
  }) as MusicTrack;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  store.dispatch(resetAll());
});
afterEach(() => vi.useRealTimers());

describe("published_at on tracks and projects", () => {
  it("a new release is published now", () => {
    const e = buildTrackEvent(PK, trackParams());
    expect(publishedAtOf(e)).toBe(String(NOW));
    expect(e.created_at).toBe(NOW);
  });

  it("an edit keeps the first-publish time of the version it replaces", () => {
    store.dispatch(addTrack(known({ publishedAt: NOW - 9000 })));
    expect(publishedAtOf(buildTrackEvent(PK, trackParams({ title: "Song (remaster)" })))).toBe(String(NOW - 9000));
  });

  it("an edit of a version from before the tag carries that version's own time", () => {
    store.dispatch(addTrack(known({})));
    expect(publishedAtOf(buildTrackEvent(PK, trackParams()))).toBe(String(NOW - 5000));
  });

  it("a private release made public is published now; a public one made private keeps its time", () => {
    store.dispatch(addTrack(known({ visibility: "private" })));
    expect(publishedAtOf(buildTrackEvent(PK, trackParams({ visibility: "public" })))).toBe(String(NOW));
    store.dispatch(addTrack(known({ publishedAt: NOW - 9000 })));
    expect(publishedAtOf(buildTrackEvent(PK, trackParams({ visibility: "private" })))).toBe(String(NOW - 9000));
  });

  it("a time the caller knows wins, never later than now", () => {
    store.dispatch(addTrack(known({ publishedAt: NOW - 9000 })));
    expect(publishedAtOf(buildTrackEvent(PK, trackParams({ publishedAt: NOW - 100 })))).toBe(String(NOW - 100));
    expect(publishedAtOf(buildTrackEvent(PK, trackParams({ publishedAt: NOW + 100 })))).toBe(String(NOW));
  });

  it("projects carry it the same way", () => {
    const album = { slug: "lp", title: "LP", artist: "Ada" };
    expect(publishedAtOf(buildAlbumEvent(PK, album))).toBe(String(NOW));
    store.dispatch(
      addAlbum({
        addressableId: `33123:${PK}:lp`,
        eventId: "a1",
        pubkey: PK,
        title: "LP",
        artist: "Ada",
        artistPubkeys: [],
        featuredArtists: [],
        collaborators: [],
        trackRefs: [],
        hashtags: [],
        trackCount: 0,
        createdAt: NOW - 7000,
        publishedAt: NOW - 8000,
        visibility: "public",
        spaceIds: [],
      } as unknown as MusicAlbum),
    );
    expect(publishedAtOf(buildAlbumEvent(PK, album))).toBe(String(NOW - 8000));
  });

  it("the parser reads it back", () => {
    store.dispatch(addTrack(known({ publishedAt: NOW - 9000 })));
    const unsigned = buildTrackEvent(PK, trackParams());
    const parsed = parseTrackEvent({ ...unsigned, id: "e2", sig: "" } as NostrEvent);
    expect(parsed?.publishedAt).toBe(NOW - 9000);
  });
});
