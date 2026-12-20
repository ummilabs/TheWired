import { describe, it, expect, beforeEach } from "vitest";
import type { MusicAlbum, MusicTrack } from "@/types/music";
import { store, resetAll } from "@/store";
import { addAlbum, addTrack } from "@/store/slices/musicSlice";
import { releasedAt } from "../releasedAt";
import { sortAlbums, sortTracks } from "../sortMusic";
import { mixExplore } from "../exploreMix";
import { buildShelf } from "../shelf";
import { selectMyTracks, selectProfileAlbums, selectProfileTracks } from "../musicSelectors";
import { rankTracks, trackSignalLabel } from "@/features/discover/ranking";

const PK = "a".repeat(64);
const DAY = 86_400;
const NOW = 1_800_000_000;

function track(d: string, createdAt: number, publishedAt?: number): MusicTrack {
  return {
    addressableId: `31683:${PK}:${d}`,
    eventId: `e-${d}`,
    pubkey: PK,
    title: d,
    artist: "Ada",
    artistPubkeys: [],
    featuredArtists: [],
    collaborators: [],
    hashtags: [],
    variants: [],
    createdAt,
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    visibility: "public",
    spaceIds: [],
    inCatalog: true,
  };
}
function album(d: string, createdAt: number, publishedAt?: number): MusicAlbum {
  return {
    addressableId: `33123:${PK}:${d}`,
    eventId: `e-${d}`,
    pubkey: PK,
    title: d,
    artist: "Ada",
    artistPubkeys: [],
    featuredArtists: [],
    collaborators: [],
    trackRefs: [],
    hashtags: [],
    trackCount: 0,
    createdAt,
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    visibility: "public",
    spaceIds: [],
  } as unknown as MusicAlbum;
}

// "old" was released 30 days ago and edited just now; "fresh" was released a
// day ago; "legacy" predates the tag (its only time is its version's).
const OLD_EDITED = track("old", NOW, NOW - 30 * DAY);
const FRESH = track("fresh", NOW - DAY, NOW - DAY);
const LEGACY = track("legacy", NOW - 2 * DAY);
const titles = (xs: { title: string }[]) => xs.map((x) => x.title);

describe("release order and dates follow the first publication", () => {
  beforeEach(() => store.dispatch(resetAll()));

  it("releasedAt: published_at, else the version's time", () => {
    expect(releasedAt(OLD_EDITED)).toBe(NOW - 30 * DAY);
    expect(releasedAt(LEGACY)).toBe(NOW - 2 * DAY);
  });

  it("the Date released sort: an edit does not move a release up", () => {
    expect(titles(sortTracks([OLD_EDITED, FRESH, LEGACY], "released", "desc"))).toEqual(["fresh", "legacy", "old"]);
    const albums = [album("old", NOW, NOW - 30 * DAY), album("fresh", NOW - DAY), album("legacy", NOW - 2 * DAY)];
    expect(titles(sortAlbums(albums, "released", "desc"))).toEqual(["fresh", "legacy", "old"]);
  });

  it("Explore's wall, newest release first", () => {
    const wall = mixExplore([album("lp", NOW, NOW - 10 * DAY)], [OLD_EDITED, FRESH]);
    expect(wall.map((i) => i.id.split(":")[2])).toEqual(["fresh", "lp", "old"]);
  });

  it("a space shelf orders release rows by when they came out", () => {
    const rows = buildShelf({
      tracks: [OLD_EDITED, FRESH],
      albums: [],
      posts: [],
      resolvedTracks: {},
      resolvedAlbums: {},
    });
    const byAt = [...rows].sort((a, b) => b.at - a.at);
    expect(byAt.map((r) => r.key.split(":")[2])).toEqual(["fresh", "old"]);
  });

  it("the profile, my music and artist lists", () => {
    store.dispatch(addTrack(OLD_EDITED));
    store.dispatch(addTrack(FRESH));
    store.dispatch(addTrack(LEGACY));
    store.dispatch(addAlbum(album("old-lp", NOW, NOW - 30 * DAY)));
    store.dispatch(addAlbum(album("new-lp", NOW - DAY)));
    const state = store.getState();
    expect(titles(selectProfileTracks(PK)(state))).toEqual(["fresh", "legacy", "old"]);
    expect(titles(selectMyTracks(PK)(state))).toEqual(["fresh", "legacy", "old"]);
    expect(titles(selectProfileAlbums(PK)(state))).toEqual(["new-lp", "old-lp"]);
  });

  it("Discover: recency and the age label count from the release", () => {
    expect(rankTracks([OLD_EDITED, FRESH], {}, NOW * 1000).map((t) => t.title)).toEqual(["fresh", "old"]);
    expect(trackSignalLabel(OLD_EDITED, {}, NOW * 1000)).not.toMatch(/now|^0|second|minute|hour/i);
    expect(trackSignalLabel(OLD_EDITED, {}, NOW * 1000)).toBe(trackSignalLabel(track("x", NOW - 30 * DAY), {}, NOW * 1000));
  });
});
