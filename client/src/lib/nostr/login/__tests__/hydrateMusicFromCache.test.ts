import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { resetAll, store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { indexTrackByArtist } from "@/store/slices/musicSlice";
import { getDB } from "@/lib/db/database";
import { putEvents } from "@/lib/db/eventStore";
import { addLocalEventId } from "@/lib/db/musicStore";
import { saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import * as audioCache from "@/lib/db/audioCache";
import { missingLibraryAddresses } from "@/features/music/libraryFill";
import type { NostrEvent } from "@/types/nostr";
import { saveProjectKey } from "@/features/music/sharedKey/projectKeyStore";
import * as secretStore from "../../secretStore";
import { subscriptionManager } from "../../subscriptionManager";
import { hydrateMusicFromCache, subscribeMusic } from "../music";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);

/** Ids that sort by `n`, so "lowest id" and "oldest" can be told apart. */
const id = (n: number) => n.toString(16).padStart(64, "0");

function event(over: Partial<NostrEvent> & { id: string; kind: number }): NostrEvent {
  return { pubkey: ME, created_at: 1000, tags: [], content: "", sig: "", ...over };
}

const track = (n: number, over: Partial<NostrEvent> = {}) =>
  event({ id: id(n), kind: 31683, created_at: n, tags: [["d", `t${n}`], ["title", `T${n}`], ["url", "https://x.example/a.mp3"]], ...over });

/** A shared project whose key is on this computer. */
async function holdProjectKey(): Promise<string> {
  const secretKey = generateSecretKey();
  const projectPubkey = getPublicKey(secretKey);
  await saveProjectKey(ME, { projectPubkey, coord: `33123:${projectPubkey}:lp`, secretKey, sentAt: 1 });
  return projectPubkey;
}

beforeEach(async () => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  const db = await getDB();
  await db.clear("events");
  await db.clear("user_state");
  setActivePubkey(ME);
  for (const address of await audioCache.getAllCachedIds()) await audioCache.removeCachedAudio(address);
});
afterEach(() => void vi.restoreAllMocks());

// Thousands of rows in a database written in JavaScript take their time on a busy machine.
describe("what is loaded however old it is", { timeout: 30_000 }, () => {
  const THIRD = "c".repeat(64);
  const at = (kind: number, author: string, d: string) => `${kind}:${author}:${d}`;
  let old = 0;
  /** A release of long before the newest ones of each kind. */
  const release = (kind: number, author: string, d: string, over: Partial<NostrEvent> = {}) =>
    event({ id: id(900_000 + ++old), kind, pubkey: author, created_at: old, ...over, tags: [["d", d], ["title", d], ["url", "https://x.example/a.mp3"], ...(over.tags ?? [])] });
  const shown = () => {
    const { tracks, albums } = store.getState().music;
    return [...Object.keys(tracks), ...Object.keys(albums)].filter((address) => !/:new\d+$/.test(address)).sort();
  };

  beforeEach(async () => {
    old = 0;
    await putEvents([
      ...Array.from({ length: 500 }, (_, i) => release(31683, OTHER, `new${i}`, { created_at: 5000 + i })),
      ...Array.from({ length: 200 }, (_, i) => release(33123, OTHER, `new${i}`, { created_at: 5000 + i })),
    ]);
  });

  it("what is saved, filed or downloaded, with the tracks of such an album, and nothing else", async () => {
    await saveUserState("music_library", {
      savedTrackIds: [at(31683, OTHER, "saved")], savedAlbumIds: [], favoritedTrackIds: [], favoritedAlbumIds: [], followedArtists: [], recentlyPlayedIds: [],
      sync: { v: 1, record: { saved: { [at(31683, OTHER, "saved")]: 5, [at(33123, OTHER, "lp")]: 5 }, favorited: { [at(31683, THIRD, "loved")]: 5 }, artists: {}, floors: [] } },
    });
    await saveUserState("music_folders", { v: 1, docs: { f: { id: "f", createdAt: 1, name: ["F", 1], pinned: [false, 0], published: [null, 0], items: { [at(31683, THIRD, "filed")]: 5 }, order: [[], 0], deleted: 0, floor: 0 } } });
    await audioCache.cacheAudio(at(31683, THIRD, "downloaded"), new Blob(["x"]), "audio/mpeg");
    await putEvents([
      ...["saved", "stray", "on-stray-album"].map((d) => release(31683, OTHER, d)),
      ...["loved", "filed", "downloaded", "on-album"].map((d) => release(31683, THIRD, d)),
      release(33123, OTHER, "lp", { tags: [["a", at(31683, THIRD, "on-album")]] }),
      release(33123, OTHER, "stray-lp", { tags: [["a", at(31683, OTHER, "on-stray-album")]] }),
    ]);
    await hydrateMusicFromCache(ME);
    expect(shown()).toEqual([
      at(31683, OTHER, "saved"),
      ...["downloaded", "filed", "loved", "on-album"].map((d) => at(31683, THIRD, d)),
      at(33123, OTHER, "lp"),
    ]);
    expect(store.getState().music.folders.map((f) => f.itemIds)).toEqual([[at(31683, THIRD, "filed")]]);
    // So no relay is asked for any of it.
    expect(missingLibraryAddresses()).toEqual([]);
  });

  it("the account's own releases, playlists and release notes, but not another one's", async () => {
    await putEvents([
      release(31683, ME, "single"),
      release(33123, ME, "debut", { tags: [["a", at(31683, THIRD, "guest")]] }),
      release(31683, THIRD, "guest"),
      release(30119, ME, "mix", { tags: [["a", at(31683, THIRD, "mixed")]] }),
      release(31683, THIRD, "mixed"),
      release(33123, THIRD, "theirs"),
      release(1, ME, "a note"),
      release(31686, ME, "story", { content: "How it was made", tags: [["a", at(33123, ME, "debut")]] }),
      ...Array.from({ length: 500 }, (_, i) => release(31686, OTHER, `n${i}`, { created_at: 5000 + i, content: "x", tags: [["a", at(31683, OTHER, "new1")]] })),
      ...Array.from({ length: 200 }, (_, i) => release(30119, OTHER, `p${i}`, { created_at: 5000 + i })),
    ]);
    await hydrateMusicFromCache(ME);
    expect(shown()).toEqual([at(31683, ME, "single"), at(31683, THIRD, "guest"), at(31683, THIRD, "mixed"), at(33123, ME, "debut")]);
    const { playlists, annotations } = store.getState().music;
    expect(playlists[at(30119, ME, "mix")]).toBeDefined();
    expect(annotations[at(33123, ME, "debut")].map((a) => a.content)).toEqual(["How it was made"]);
  });

  it("what a shared project released, when its key is on this computer", async () => {
    const project = await holdProjectKey();
    await putEvents([
      release(33123, project, "lp", { tags: [["a", at(31683, project, "song")]] }),
      release(31683, project, "song"),
      release(31683, THIRD, "theirs"),
    ]);
    await hydrateMusicFromCache(ME);
    expect(shown()).toEqual([at(31683, project, "song"), at(33123, project, "lp")].sort());
    const subscribe = vi.spyOn(subscriptionManager, "subscribe").mockReturnValue("sub");
    subscribeMusic(ME);
    expect(subscribe.mock.calls.flatMap(([{ filters }]) => filters.map((f) => f.authors?.join()))).toEqual([ME, undefined, project]);
  });

  it("without the shared projects when their keys cannot be read: signing in goes on", async () => {
    vi.spyOn(secretStore, "getSecret").mockRejectedValue(new Error("no keychain"));
    await putEvents([release(31683, ME, "single")]);
    await hydrateMusicFromCache(ME);
    expect(shown()).toEqual([at(31683, ME, "single")]);
  });

  it("in its newest version, and not once it is deleted", async () => {
    await saveUserState("music_library", { savedTrackIds: ["twice", "gone"].map((d) => at(31683, OTHER, d)) });
    await putEvents([
      release(31683, OTHER, "twice", { created_at: 50, tags: [["genre", "newer"]] }),
      release(31683, OTHER, "twice", { created_at: 40, tags: [["genre", "older"]] }),
      release(31683, OTHER, "gone"),
      event({ id: id(5000), kind: 5, pubkey: OTHER, created_at: 4000, tags: [["a", at(31683, OTHER, "gone")]] }),
    ]);
    await hydrateMusicFromCache(ME);
    expect(shown()).toEqual([at(31683, OTHER, "twice")]);
    expect(store.getState().music.tracks[at(31683, OTHER, "twice")].genre).toBe("newer");
  });

  it("of an edited release of one's own only the last version", async () => {
    await putEvents([
      release(31683, ME, "song", { created_at: 40, tags: [["genre", "older"], ["a", at(33123, ME, "demo")]] }),
      release(31683, ME, "song", { created_at: 50, tags: [["genre", "newer"], ["a", at(33123, ME, "lp")]] }),
      release(33123, ME, "lp", { created_at: 40, tags: [["a", at(31683, THIRD, "taken off")]] }),
      release(33123, ME, "lp", { created_at: 50, tags: [["a", at(31683, ME, "song")]] }),
      release(31683, THIRD, "taken off"),
    ]);
    await hydrateMusicFromCache(ME);
    expect(shown()).toEqual([at(31683, ME, "song"), at(33123, ME, "lp")]);
    const { tracks, tracksByAlbum } = store.getState().music;
    expect(tracks[at(31683, ME, "song")].genre).toBe("newer");
    // Not on the album that it was on before.
    expect(Object.keys(tracksByAlbum)).toEqual([at(33123, ME, "lp")]);
  });

  it("nothing of a release that was deleted in its last version", async () => {
    const versions = [31683, 33123, 30119].map((kind) => [40, 50].map((created_at) => release(kind, ME, "gone", { created_at })));
    await putEvents([
      ...versions.flat(),
      event({ id: id(5000), kind: 5, created_at: 60, tags: versions.map(([, last]) => ["e", last.id]) }),
    ]);
    await hydrateMusicFromCache(ME);
    expect([shown(), Object.keys(store.getState().music.playlists)]).toEqual([[], []]);
  });

  it("without the downloads when they cannot be read: signing in goes on", async () => {
    vi.spyOn(audioCache, "getAllCachedIds").mockRejectedValue(new Error("no audio database"));
    await saveUserState("music_library", { savedTrackIds: [at(31683, OTHER, "saved")] });
    await putEvents([release(31683, OTHER, "saved")]);
    await hydrateMusicFromCache(ME);
    expect(shown()).toEqual([at(31683, OTHER, "saved")]);
  });
});

describe("music at login, from the cache", { timeout: 30_000 }, () => {
  it("is filed under its artists and its album, next to what is there already", async () => {
    const [ANN, BOB, CEM, DEE] = ["1", "2", "3", "4"].map((c) => c.repeat(64));
    const named = (d: string, ...tags: string[][]) => track(0, { id: id(d.charCodeAt(0)), tags: [["d", d], ["title", d], ...tags] });
    const lp = `33123:${ME}:lp`;
    await putEvents([
      named("a", ["p", ANN, "", "artist"], ["p", BOB, "", "featured"], ["p", CEM, "", "collaborator"], ["a", lp]),
      named("b", ["p", ANN, "", "artist"], ["artist", "Ann"]),
      named("c", ["artist", " Zoë "], ["p", DEE, "", "collaborator"], ["a", lp]),
      named("d"),
      event({ id: id(500), kind: 33123, tags: [["d", "lp"], ["title", "LP"], ["artist", "Zoë"], ["p", BOB, "", "featured"]] }),
      event({ id: id(501), kind: 33123, tags: [["d", "ep"], ["title", "EP"], ["p", ANN, "", "artist"], ["p", CEM, "", "collaborator"]] }),
    ]);
    store.dispatch(indexTrackByArtist({ pubkey: ANN, addressableId: "there already" }));
    store.dispatch(indexTrackByArtist({ pubkey: ANN, addressableId: `31683:${ME}:a` }));
    await hydrateMusicFromCache(ME);
    const { tracksByArtist, tracksByArtistName, tracksByAlbum, albumsByArtist, albumsByArtistName } = store.getState().music;
    const short = (index: Record<string, string[]>) => Object.fromEntries(Object.entries(index).map(([key, list]) => [key, list.map((a) => a.split(":").pop()).sort().join()]));
    expect(short(tracksByArtist)).toEqual({ [ANN]: "a,b,there already", [BOB]: "a", [CEM]: "a", [DEE]: "c", [ME]: "d" });
    expect(short(tracksByArtistName)).toEqual({ zoë: "c" });
    expect(short(tracksByAlbum)).toEqual({ [lp]: "a,c" });
    expect(short(albumsByArtist)).toEqual({ [ANN]: "ep", [BOB]: "lp", [CEM]: "ep" });
    expect(short(albumsByArtistName)).toEqual({ zoë: "lp" });
  });

  // The deletions were read 500 at a time in id order: which of them the app
  // still knew about after a restart came down to chance.
  it("leaves out a deleted release however many other deletions are saved", async () => {
    await putEvents([
      ...Array.from({ length: 600 }, (_, i) =>
        event({ id: id(i), kind: 5, pubkey: OTHER, created_at: 100 + i, tags: [["e", id(100_000 + i)]] }),
      ),
      event({ id: id(5000), kind: 5, created_at: 50, tags: [["a", `31683:${ME}:t7`]] }),
      track(7),
      track(8),
    ]);
    await hydrateMusicFromCache(ME);
    expect(Object.keys(store.getState().music.tracks)).toEqual([`31683:${ME}:t8`]);
  });

  it("loads a release that exists only here, however old it is", async () => {
    // Signed by the key of a shared project, so not among the account's own.
    await putEvents(Array.from({ length: 521 }, (_, i) => track(1000 + i, { pubkey: OTHER })));
    await addLocalEventId(id(1000));
    await hydrateMusicFromCache(ME);
    const tracks = store.getState().music.tracks;
    expect(tracks[`31683:${OTHER}:t1000`]).toBeDefined();
    expect(tracks[`31683:${OTHER}:t1520`]).toBeDefined();
    expect(Object.keys(tracks)).toHaveLength(501);
  });

  it("remembers this account's own deletions first when there are too many", async () => {
    const project = await holdProjectKey();
    await putEvents([
      event({ id: id(1), kind: 5, created_at: 1, tags: [["e", id(900_000)]] }),
      event({ id: id(2), kind: 5, pubkey: project, created_at: 2, tags: [["e", id(900_001)]] }),
      ...Array.from({ length: 2100 }, (_, i) =>
        event({ id: id(10 + i), kind: 5, pubkey: OTHER, created_at: 100 + i, tags: [["e", id(100_000 + i)], ["k", "1"]] }),
      ),
    ]);
    await hydrateMusicFromCache(ME);
    const pending = store.getState().events.pendingDeletions;
    expect(pending[id(900_000)]).toEqual([ME]);
    expect(pending[id(900_001)]).toEqual([project]);
    // Of the others, the newest.
    expect(pending[id(102_099)]).toEqual([OTHER]);
    expect(pending[id(100_100)]).toEqual([OTHER]);
    expect(pending[id(100_099)]).toBeUndefined();
    // The first ones are dropped when more come in.
    expect(Object.keys(pending).slice(-3)).toEqual([id(102_099), id(900_000), id(900_001)]);
  });

  // The upkeep has the same rule, but the app may be started again before it runs.
  it.each([["a stranger's", OTHER], ["the person's own", ME]])(
    "still knows everybody's deletions after one that names very many events: %s",
    async (_, who) => {
      const mine = Array.from({ length: 200 }, (_, i) => id(700_000 + i));
      const theirs = Array.from({ length: 200 }, (_, i) => id(800_000 + i));
      await putEvents([
        ...mine.map((e, i) => event({ id: id(10 + i), kind: 5, created_at: 10 + i, tags: [["e", e]] })),
        ...theirs.map((e, i) => event({ id: id(1000 + i), kind: 5, pubkey: OTHER, created_at: 10 + i, tags: [["e", e]] })),
        event({ id: id(5), kind: 5, pubkey: who, created_at: 9000, tags: Array.from({ length: 5000 }, (_, i) => ["e", id(100_000 + i)]) }),
      ]);
      await hydrateMusicFromCache(ME);
      const pending = store.getState().events.pendingDeletions;
      expect(mine.filter((e) => !pending[e])).toEqual([]);
      expect(theirs.filter((e) => !pending[e])).toEqual([]);
    },
  );

  // The login waits for this step, and anybody can write such a deletion.
  it("is not stopped by a deletion that names a word every object knows", async () => {
    const words = ["constructor", "__proto__", "toString"];
    await putEvents([event({ id: id(1), kind: 5, pubkey: OTHER, tags: words.map((w) => ["e", w]) })]);
    await hydrateMusicFromCache(ME);
    // Another account in the same run, with that deletion no longer cached.
    await (await getDB()).clear("events");
    await putEvents([event({ id: id(2), kind: 5, tags: [["e", id(3)]] }), track(8)]);
    await hydrateMusicFromCache(ME);
    expect(store.getState().events.pendingDeletions[id(3)]).toEqual([ME]);
    expect(Object.keys(store.getState().music.tracks)).toEqual([`31683:${ME}:t8`]);
  });

  // Nor by a release that does. An artist may well be called Constructor.
  it.each(["constructor", "__proto__"])("files releases and release notes under %s like under any other name", async (word) => {
    const named = (n: number, kind: number, ...tags: string[][]) => event({ id: id(n), kind, pubkey: OTHER, content: "x", tags: [["d", `r${n}`], ["title", "T"], ...tags] });
    await putEvents([
      named(1, 31683, ["artist", word], ["p", word, "", "collaborator"]),
      named(2, 31683, ["p", word, "", "artist"]),
      named(3, 33123, ["artist", word], ["p", word, "", "featured"]),
      named(4, 31686, ["a", word]),
    ]);
    await hydrateMusicFromCache(ME);
    const { tracksByArtist, tracksByArtistName, albumsByArtist, albumsByArtistName, annotations } = store.getState().music;
    expect([tracksByArtist, tracksByArtistName, albumsByArtist, albumsByArtistName, annotations].map((record) => [Object.keys(record), record[word].length])).toEqual([
      [[word], 2], [[word], 1], [[word], 1], [[word], 1], [[word], 1],
    ]);
  });
});
