import { beforeEach, describe, expect, it } from "vitest";
import { resetAll, store } from "@/store";
import { getDB } from "@/lib/db/database";
import { putEvents } from "@/lib/db/eventStore";
import { addLocalEventId } from "@/lib/db/musicStore";
import { setActivePubkey } from "@/lib/db/userStateStore";
import type { NostrEvent } from "@/types/nostr";
import { hydrateMusicFromCache } from "../music";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);

/** Ids that sort by `n`, so "lowest id" and "oldest" can be told apart. */
const id = (n: number) => n.toString(16).padStart(64, "0");

function event(over: Partial<NostrEvent> & { id: string; kind: number }): NostrEvent {
  return { pubkey: ME, created_at: 1000, tags: [], content: "", sig: "", ...over };
}

const track = (n: number, over: Partial<NostrEvent> = {}) =>
  event({ id: id(n), kind: 31683, created_at: n, tags: [["d", `t${n}`], ["title", `T${n}`], ["url", "https://x.example/a.mp3"]], ...over });

beforeEach(async () => {
  store.dispatch(resetAll());
  const db = await getDB();
  await db.clear("events");
  await db.clear("user_state");
  setActivePubkey(ME);
});

describe("music at login, from the cache", () => {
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
    await putEvents([track(1), ...Array.from({ length: 520 }, (_, i) => track(1000 + i))]);
    await addLocalEventId(id(1));
    await hydrateMusicFromCache(ME);
    const tracks = store.getState().music.tracks;
    expect(tracks[`31683:${ME}:t1`]).toBeDefined();
    expect(tracks[`31683:${ME}:t1519`]).toBeDefined();
    expect(Object.keys(tracks)).toHaveLength(501);
  });

  it("remembers this account's own deletions first when there are too many", async () => {
    await putEvents([
      event({ id: id(1), kind: 5, created_at: 1, tags: [["e", id(900_000)]] }),
      ...Array.from({ length: 2100 }, (_, i) =>
        event({ id: id(10 + i), kind: 5, pubkey: OTHER, created_at: 100 + i, tags: [["e", id(100_000 + i)], ["k", "1"]] }),
      ),
    ]);
    await hydrateMusicFromCache(ME);
    const pending = store.getState().events.pendingDeletions;
    expect(pending[id(900_000)]).toEqual([ME]);
    // Of the others, the newest.
    expect(pending[id(102_099)]).toEqual([OTHER]);
    expect(pending[id(100_100)]).toEqual([OTHER]);
    expect(pending[id(100_099)]).toBeUndefined();
    // The first ones are dropped when more come in.
    expect(Object.keys(pending).slice(-2)).toEqual([id(102_099), id(900_000)]);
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
});
