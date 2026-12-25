import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDB, type TheWiredDB } from "../database";
import { KEPT_DELETIONS, putEvent } from "../eventStore";
import { addLocalEventId } from "../musicStore";
import { putProfile } from "../profileStore";
import { clearAccountState, clearAllUserState, saveUserState, setActivePubkey } from "../userStateStore";
import * as audioCache from "../audioCache";
import { store } from "@/store";
import { setHeldProjectKeys } from "@/store/slices/musicSlice";
import {
  clearCache,
  describeEvent,
  eventsToRemove,
  runUpkeep,
  type CachedEvent,
  type MustStay,
} from "../eviction";

type Row = TheWiredDB["events"]["value"];

const ME = "a".repeat(64);
const ALT = "c".repeat(64);
const OTHER = "b".repeat(64);
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const daysAgo = (days: number) => NOW - days * DAY;

const TRACK = 31683;
const ALBUM = 33123;
const PLAYLIST = 30119;

let n = 0;
/** A cached event, made a year ago unless told otherwise and cached `days` ago. */
function row(kind: number, days: number, over: Partial<Row> = {}): Row {
  return {
    id: `id-${++n}`,
    kind,
    pubkey: OTHER,
    created_at: Math.floor(daysAgo(365) / 1000),
    tags: [],
    content: "",
    sig: "",
    _cachedAt: daysAgo(days),
    ...over,
  };
}
/** An addressable event at `<kind>:<author>:<d>`. */
const at = (d: string, kind: number, days: number, over: Partial<Row> = {}) =>
  row(kind, days, { ...over, tags: [["d", d], ...(over.tags ?? [])] });
const address = (kind: number, pubkey: string, d: string) => `${kind}:${pubkey}:${d}`;

function stay(over: Partial<MustStay> = {}): MustStay {
  return { ids: new Set(), accounts: new Set([ME]), addresses: new Set(), spaces: new Set(), ...over };
}

const removed = (rows: Row[], must = stay(), everything = false) =>
  eventsToRemove(rows.map(describeEvent), must, NOW, everything).sort();
const ids = (...rows: Row[]) => rows.map((r) => r.id).sort();

describe("which cached events go", () => {
  it("goes by age: a week for most, thirty days for what sits at an address", () => {
    const oldNote = row(1, 8);
    const note = row(1, 6);
    const oldArticle = at("x", 30023, 31);
    const article = at("y", 30023, 29);
    const rows = [oldNote, note, oldArticle, article];
    expect(removed(rows)).toEqual(ids(oldNote, oldArticle));
    // Clearing the cache does not ask for the age.
    expect(removed(rows, stay(), true)).toEqual(ids(...rows));
  });

  it("keeps a release that exists only on this computer, whatever else is true of it", () => {
    const made = at("mine", TRACK, 300, { pubkey: ME, created_at: 100 });
    const rows = [
      made,
      // A newer version, and a deletion that covers it.
      at("mine", TRACK, 1, { pubkey: ME, created_at: 200 }),
      row(5, 1, { pubkey: ME, created_at: 300, tags: [["a", address(TRACK, ME, "mine")], ["e", made.id]] }),
    ];
    const must = stay({ ids: new Set([made.id]) });
    expect(removed(rows, must)).not.toContain(made.id);
    expect(removed(rows, must, true)).not.toContain(made.id);
  });

  it("keeps the newest version of what an account here published, and drops the older ones", () => {
    const v1 = at("prefs", 30078, 200, { pubkey: ME, created_at: 100 });
    const v2 = at("prefs", 30078, 100, { pubkey: ME, created_at: 200 });
    const v3 = at("prefs", 30078, 90, { pubkey: ME, created_at: 300 });
    expect(removed([v2, v3, v1])).toEqual(ids(v1, v2));
  });

  it("keeps the earlier versions of one's own releases, but not of saved ones", () => {
    const versions = (kind: number, pubkey: string) => [100, 200, 300].map((created_at) => at("r", kind, 90, { pubkey, created_at }));
    const [track, album] = [versions(TRACK, ME), versions(ALBUM, ME)];
    const [saved, playlist] = [versions(TRACK, OTHER), versions(PLAYLIST, ME)];
    const rows = [...track, ...album, ...saved, ...playlist];
    const must = stay({ addresses: new Set([address(TRACK, OTHER, "r")]) });
    const replaced = ids(...saved.slice(0, 2), ...playlist.slice(0, 2));
    expect(removed(rows, must)).toEqual(replaced);
    expect(removed(rows, must, true)).toEqual(replaced);
  });

  it.each([
    ["at its address", (last: Row) => ["a", address(TRACK, last.pubkey, "r")]],
    ["in its last version only", (last: Row) => ["e", last.id]],
  ])("keeps no earlier version of a release that was deleted %s", (_, name) => {
    const versions = [100, 200, 300].map((created_at) => at("r", TRACK, 90, { pubkey: ME, created_at }));
    const deletion = row(5, 1, { pubkey: ME, created_at: 400, tags: [name(versions[2])] });
    expect(removed([...versions, deletion])).toEqual(ids(...versions));
    // What was published there again has no earlier versions but its own.
    const again = [500, 600].map((created_at) => at("r", TRACK, 90, { pubkey: ME, created_at }));
    expect(removed([...versions, deletion, ...again])).not.toContain(again[0].id);
  });

  it("drops older versions of anybody's event, however recently they came in", () => {
    const older = at("s1", 39002, 1, { created_at: 100 });
    const newer = at("s1", 39002, 2, { created_at: 200 });
    const elsewhere = at("s2", 39002, 2, { created_at: 50 });
    const sameNameOtherAuthor = at("s1", 39002, 2, { pubkey: ME, created_at: 50 });
    expect(removed([older, newer, elsewhere, sameNameOtherAuthor])).toEqual(ids(older));
  });

  it("keeps what is saved, with the tracks of an album or playlist that is saved or one's own", () => {
    const album = at("lp", ALBUM, 90, { tags: [["a", address(TRACK, OTHER, "one")]] });
    const mine = at("mine", ALBUM, 90, { pubkey: ME, tags: [["a", address(TRACK, OTHER, "guest")]] });
    const guest = at("guest", TRACK, 90);
    const playlist = at("mix", PLAYLIST, 90, { tags: [["a", address(TRACK, OTHER, "two")]] });
    const [one, two, saved, stray] = ["one", "two", "three", "four"].map((d) => at(d, TRACK, 90));
    const otherAlbum = at("ep", ALBUM, 90, { tags: [["a", address(TRACK, OTHER, "four")]] });
    const must = stay({
      addresses: new Set([address(ALBUM, OTHER, "lp"), address(PLAYLIST, OTHER, "mix"), address(TRACK, OTHER, "three")]),
    });
    const rows = [album, mine, playlist, guest, one, two, saved, stray, otherAlbum];
    expect(removed(rows, must)).toEqual(ids(stray, otherAlbum));
    expect(removed(rows, must, true)).toEqual(ids(stray, otherAlbum));
  });

  it("removes what a held deletion of the same author names", () => {
    const note = row(1, 1);
    const release = at("gone", TRACK, 1, { created_at: 100 });
    const notTheirs = row(1, 1, { pubkey: ME });
    const publishedAgain = at("again", TRACK, 1, { created_at: 500 });
    const rows = [
      note,
      release,
      notTheirs,
      publishedAgain,
      row(5, 1, {
        created_at: 400,
        tags: [
          ["e", note.id],
          ["e", notTheirs.id],
          ["a", address(TRACK, OTHER, "gone")],
          ["a", address(TRACK, OTHER, "again")],
        ],
      }),
    ];
    expect(removed(rows)).toEqual(ids(note, release));
  });

  it("ignores a deletion of somebody else's address", () => {
    const release = at("mine", TRACK, 1, { pubkey: ME });
    const forged = row(5, 1, { created_at: 9_999_999_999, tags: [["a", address(TRACK, ME, "mine")]] });
    expect(removed([release, forged])).toEqual([]);
  });

  it("keeps deletions past any age, and clearing the cache keeps them too", () => {
    const deletion = row(5, 300, { tags: [["e", "x"]] });
    expect(removed([deletion])).toEqual([]);
    expect(removed([deletion], stay(), true)).toEqual([]);
  });

  it("bounds the deletions, with a share for the accounts here that nobody can fill", () => {
    const mine = row(5, 300, { pubkey: ME, created_at: 1, tags: [["e", "x"]] });
    const theirs = Array.from({ length: KEPT_DELETIONS + 5 }, (_, i) => row(5, 1, { created_at: 1000 + i, tags: [["e", `t${i}`]] }));
    expect(removed([mine, ...theirs])).toEqual(ids(...theirs.slice(0, 5)));
    // One that names nothing takes up room as well.
    expect(removed(theirs.map((d) => ({ ...d, tags: [] })))).toEqual(ids(...theirs.slice(0, 5)));
    // One event that names more than the whole share is not kept for it.
    const flood = row(5, 1, { created_at: 9000, tags: Array.from({ length: KEPT_DELETIONS + 1 }, (_, i) => ["e", `f${i}`]) });
    expect(removed([flood])).toEqual(ids(flood));
  });

  describe("with a deletion that names very many events", () => {
    const naming = (count: number, over: Partial<Row>, tag = "e") =>
      row(5, 1, { created_at: 9000, ...over, tags: Array.from({ length: count }, (_, i) => [tag, `f${++n}-${i}`]) });
    /** 300 deletions of one event each, all older than `naming`. */
    const ordinary = (author: (i: number) => string) => Array.from({ length: 300 }, (_, i) => naming(1, { pubkey: author(i), created_at: i }));

    it.each([
      ["a stranger's, next to other people's", OTHER, (i: number) => `${i % 7}`.repeat(64)],
      ["a stranger's, next to their own others", OTHER, () => OTHER],
      ["the person's own, next to their others", ME, () => ME],
      ["the person's own, next to those of another account here", ME, () => ALT],
    ])("lets that one go and none of the rest: %s", (_, who, others) => {
      const must = stay({ accounts: new Set([ME, ALT]) });
      for (const count of [KEPT_DELETIONS - 299, KEPT_DELETIONS, KEPT_DELETIONS + 1]) {
        for (const tag of ["e", "a"]) {
          const flood = naming(count, { pubkey: who }, tag);
          expect(removed([flood, ...ordinary(others)], must)).toEqual(ids(flood));
        }
      }
    });

    it("does not count it once it is let go", () => {
      const others = Array.from({ length: KEPT_DELETIONS - 300 }, (_, i) => naming(1, { pubkey: ALT, created_at: i }));
      const flood = naming(KEPT_DELETIONS - 500, {});
      expect(removed([flood, ...others])).toEqual(ids(flood));
    });

    it("keeps it as long as there is room", () => {
      expect(removed([naming(KEPT_DELETIONS - 300, {}), ...ordinary(() => OTHER)])).toEqual([]);
    });

    it("lets authors take turns, so that nobody's many deletions push out other people's", () => {
      const others = ordinary((i) => `${i % 3}`.repeat(64));
      const many = Array.from({ length: 40 }, (_, i) => naming(100, { created_at: 5000 + i }));
      const gone = removed([...many, ...others]);
      expect(gone).toEqual(ids(...many.slice(0, 23)));
    });
  });

  it("removes what a deletion names before it lets go of the deletion", () => {
    const note = row(1, 1);
    const old = row(5, 1, { created_at: 1, tags: [["e", note.id]] });
    const newer = Array.from({ length: KEPT_DELETIONS }, (_, i) => row(5, 1, { created_at: 2, tags: [["e", `f${i}`]] }));
    expect(eventsToRemove([old, ...newer, note].map(describeEvent), stay(), NOW)).toEqual([note.id, old.id]);
  });

  it("drops what was cached longest ago once there is too much, by number and by size", () => {
    const facts = (count: number, characters: number): CachedEvent[] =>
      Array.from({ length: count }, (_, i) => ({
        // The first ones were cached longest ago.
        id: `f${i}`, pubkey: OTHER, kind: 1, created_at: 1, cachedAt: NOW - 200_000 + i, characters, spaces: [],
      }));
    expect(eventsToRemove(facts(50_002, 1), stay(), NOW).sort()).toEqual(["f0", "f1"]);
    expect(eventsToRemove(facts(5, 80_000_000), stay(), NOW).sort()).toEqual(["f0", "f1", "f2"]);
  });

  it("lets go of what may exist only here after everything else", () => {
    const madeAt = daysAgo(200);
    const made = describeEvent(at("lost-mark", TRACK, 200, { created_at: Math.floor(madeAt / 1000), _cachedAt: madeAt }));
    const notes = Array.from({ length: 50_000 }, (_, i): CachedEvent => ({
      id: `n${i}`, pubkey: OTHER, kind: 1, created_at: 1, cachedAt: NOW - 200_000 + i, characters: 1, spaces: [],
    }));
    expect(eventsToRemove([made, ...notes], stay(), NOW)).toEqual(["n0"]);
  });

  it("does not keep what was written in a space that nobody here is in any more", () => {
    const left = { tags: [["h", "left"]] };
    const chat = row(9, 1, left);
    const release = at("theirs", TRACK, 1, left);
    const rows = [
      chat,
      release,
      row(9, 1, { tags: [["h", "joined"]] }),
      row(1, 1, { tags: [["h", "left"], ["h", "joined"]] }),
      row(1, 1),
      // What stays for another reason still does.
      at("saved", TRACK, 1, left),
      at("own", TRACK, 1, { ...left, pubkey: ME }),
      at("made-here", TRACK, 1, { ...left, id: "local-only" }),
      row(5, 1, left),
    ];
    const must = stay({ spaces: new Set(["joined"]), addresses: new Set([address(TRACK, OTHER, "saved")]), ids: new Set(["local-only"]) });
    expect(removed(rows, must)).toEqual(ids(chat, release));
  });

  it("leaves alone what arrived in the last minute", () => {
    const fresh = row(1, 0, { _cachedAt: NOW - 10_000 });
    expect(removed([fresh], stay(), true)).toEqual([]);
  });

  // Logging out used to clear the list of local-only releases, not the releases.
  it("does not throw out for its age a release that may have been made here", () => {
    const madeAt = daysAgo(200);
    const made = at("lost-mark", TRACK, 200, { created_at: Math.floor(madeAt / 1000) - 20, _cachedAt: madeAt });
    const received = at("received", TRACK, 200);
    const note = row(1, 200, { created_at: Math.floor(madeAt / 1000), _cachedAt: madeAt });
    expect(removed([made, received, note])).toEqual(ids(received, note));
    expect(removed([made, received, note], stay(), true)).toEqual(ids(received, note));
  });
});

describe("a run of the upkeep", { timeout: 30_000 }, () => {
  const eventIds = async () => ((await (await getDB()).getAllKeys("events")) as string[]).sort();
  const put = async (...rows: Row[]) => {
    const db = await getDB();
    for (const r of rows) await db.put("events", r);
  };

  beforeEach(async () => {
    const db = await getDB();
    for (const store of db.objectStoreNames) await db.clear(store);
    for (const id of await audioCache.getAllCachedIds()) await audioCache.removeCachedAudio(id);
    setActivePubkey(ME);
    await saveUserState("follow_list", []);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("reads what must stay from every account's rows and from the downloads", async () => {
    await saveUserState("music_library", {
      savedTrackIds: [address(TRACK, OTHER, "saved")],
      sync: { record: { items: { [address(ALBUM, OTHER, "synced")]: { at: 1 } } } },
    });
    setActivePubkey(ALT);
    await saveUserState("music_folders", { v: 1, docs: [{ items: [address(TRACK, OTHER, "filed")] }] });
    await addLocalEventId("alt-local");
    await audioCache.cacheAudio(address(TRACK, OTHER, "downloaded"), new Blob(["x"]), "audio/mpeg");
    setActivePubkey(null);

    const kept = [
      ...["saved", "filed", "downloaded"].map((d) => at(d, TRACK, 90)),
      at("synced", ALBUM, 90),
      at("own", TRACK, 90, { pubkey: ME }),
      at("local", TRACK, 90, { id: "alt-local" }),
    ];
    const gone = [at("stray", TRACK, 90), row(1, 90, { pubkey: ME })];
    await put(...kept, ...gone);

    await runUpkeep();
    expect(await eventIds()).toEqual(ids(...kept));
    await clearCache();
    expect(await eventIds()).toEqual(ids(...kept));
  });

  it("knows the spaces of every account here", async () => {
    const chat = (space: string) => row(9, 1, { id: space, tags: [["h", space]] });
    await saveUserState("spaces", [{ id: "mine" }, { id: "both" }]);
    setActivePubkey(ALT);
    await saveUserState("spaces", [{ id: "both" }, { id: "alts" }]);
    await put(...["mine", "both", "alts", "left"].map(chat));
    await runUpkeep();
    expect(await eventIds()).toEqual(["alts", "both", "mine"]);
    // Logged out: their messages do not wait for the week to be over.
    await clearAccountState(ME);
    await runUpkeep();
    expect(await eventIds()).toEqual(["alts", "both"]);
    await clearAllUserState();
    await runUpkeep();
    expect(await eventIds()).toEqual([]);
  });

  it("counts a shared project as an account here while its key is held", async () => {
    store.dispatch(setHeldProjectKeys({ [ALT]: address(ALBUM, ALT, "lp") }));
    await put(
      at("ours", TRACK, 90, { id: "ours", pubkey: ALT }),
      row(5, 90, { id: "our-deletion", pubkey: ALT, tags: Array.from({ length: KEPT_DELETIONS }, (_, i) => ["e", `x${i}`]) }),
      row(5, 90, { id: "their-deletion", tags: [["e", "y"]] }),
      at("theirs", TRACK, 90),
    );
    await runUpkeep();
    expect(await eventIds()).toEqual(["our-deletion", "ours", "their-deletion"]);
    store.dispatch(setHeldProjectKeys({}));
    await runUpkeep();
    expect(await eventIds()).not.toContain("ours");
  });

  it("keeps a local-only release after its account has logged out", async () => {
    await addLocalEventId("local-1");
    await put(at("t", TRACK, 90, { id: "local-1", pubkey: ME }));
    await clearAllUserState();
    setActivePubkey(null);
    await clearCache();
    expect(await eventIds()).toEqual(["local-1"]);
  });

  it("touches no other store", async () => {
    const db = await getDB();
    const long = daysAgo(900);
    await db.put("outbox", { id: "unsent", event: row(1, 900), queuedAt: long });
    await db.put("user_state", { key: `${ME}:dm_state`, data: { messages: ["secret"] }, _cachedAt: long });
    await db.put("aiConversations", { id: "c", _account: ME, _cachedAt: long } as never);
    await db.put("aiMessages", { id: "m", _account: ME, _cachedAt: long } as never);
    await db.put("aiPendingWrites", { id: "w", _account: ME, _cachedAt: long } as never);
    await db.put("articleDrafts", { id: "d", _account: ME, _cachedAt: long } as never);
    await audioCache.cacheAudio("31683:x:y", new Blob(["x"]), "audio/mpeg");
    const others = ["outbox", "user_state", "aiConversations", "aiMessages", "aiPendingWrites", "articleDrafts"] as const;
    const before = await Promise.all(others.map((store) => db.getAll(store)));

    await runUpkeep();
    await clearCache();

    expect(await Promise.all(others.map((store) => db.getAll(store)))).toEqual(before);
    expect(await audioCache.getAllCachedIds()).toEqual(["31683:x:y"]);
  });

  it("removes nothing when a list of what must stay cannot be read", async () => {
    await put(row(1, 90));
    vi.spyOn(audioCache, "getAllCachedIds").mockRejectedValue(new Error("no audio database"));
    await expect(runUpkeep()).rejects.toThrow("no audio database");
    expect(await eventIds()).toHaveLength(1);
    // And the next run is not held up by it.
    vi.restoreAllMocks();
    await runUpkeep();
    expect(await eventIds()).toHaveLength(0);
  });

  it("goes through more rows than it reads or deletes at a time", async () => {
    const db = await getDB();
    const tx = db.transaction("events", "readwrite");
    for (let i = 0; i < 1100; i++) void tx.store.put(row(1, i % 2 ? 1 : 90, { id: `r${String(i).padStart(4, "0")}` }));
    await tx.done;
    await runUpkeep();
    const left = await eventIds();
    expect(left).toHaveLength(550);
    expect(left.every((id) => Number(id.slice(1)) % 2 === 1)).toBe(true);
  });

  it("keeps an event that was cached while it ran", async () => {
    await put(row(1, 90));
    const running = clearCache();
    await putEvent({ id: "just-now", kind: 1, pubkey: ME, created_at: 1, tags: [], content: "", sig: "" });
    await running;
    expect(await eventIds()).toEqual(["just-now"]);
  });

  describe("while the app is being used", () => {
    /** Does this at the first pause of a run, and lets the run go on after it. */
    const inTheMeantime = (change: () => Promise<unknown>) => {
      let changed: Promise<unknown> | undefined;
      vi.stubGlobal("requestIdleCallback", (goOn: () => void) => void (changed ??= change()).then(goOn));
    };
    /** More than are read at a time, so that there is a pause between two lots. */
    const crowd = () => Array.from({ length: 600 }, (_, i) => row(1, 90, { id: `n${String(i).padStart(3, "0")}` }));
    afterEach(() => void vi.unstubAllGlobals());

    it("looks at what was saved after it had begun", async () => {
      await put(at("t", TRACK, 90, { id: "a-track" }), ...crowd());
      inTheMeantime(() => saveUserState("music_library", { savedTrackIds: [address(TRACK, OTHER, "t")] }));
      await runUpkeep();
      expect(await eventIds()).toEqual(["a-track"]);
    });

    it.each([["the upkeep", runUpkeep], ["clearing the cache", clearCache]])("%s leaves an event that came in again", async (_, begin) => {
      const again = row(1, 90, { id: "a-note" });
      await put(again, ...crowd());
      inTheMeantime(() => putEvent(again));
      await begin();
      expect(await eventIds()).toEqual(["a-note"]);
    });

    it.each([["the upkeep", runUpkeep], ["clearing the cache", clearCache]])("%s leaves a profile that came in again", async (_, begin) => {
      const db = await getDB();
      for (const pubkey of ["again", "old"]) await db.put("profiles", { pubkey, _cachedAt: daysAgo(2) });
      inTheMeantime(() => putProfile("again", { name: "Again" }));
      await begin();
      expect(await db.getAllKeys("profiles")).toEqual(["again"]);
    });
  });

  it("removes profiles that are past their time, and all of them when the cache is cleared", async () => {
    const db = await getDB();
    await db.put("profiles", { pubkey: "old", _cachedAt: daysAgo(2) });
    await db.put("profiles", { pubkey: "new", _cachedAt: NOW - 1000 });
    await runUpkeep();
    expect(await db.getAllKeys("profiles")).toEqual(["new"]);
    await clearCache();
    expect(await db.getAllKeys("profiles")).toEqual([]);
  });
});

describe("when the upkeep runs", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.useRealTimers());

  it("starts a minute after startup, then every six hours, however often it is started", async () => {
    vi.useFakeTimers();
    const audio = await import("../audioCache");
    // Fails on purpose: only whether a run was begun matters here.
    const begun = vi.spyOn(audio, "getAllCachedIds").mockRejectedValue(new Error("stop"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { startUpkeep } = await import("../eviction");
    startUpkeep();
    startUpkeep();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(begun).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(begun).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    await vi.waitFor(() => expect(begun).toHaveBeenCalledTimes(2));
  });
});
