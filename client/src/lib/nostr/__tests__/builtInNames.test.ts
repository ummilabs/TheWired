/**
 * What an event names becomes a key in the store: the note it answers, the
 * space it is for, the artist of a track. Anybody can write there what every
 * plain object already has, such as "constructor" (which is also a perfectly
 * good name for an artist). For the login, which reads such events from the
 * cache, see `login/__tests__/hydrateMusicFromCache.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processIncomingEvent, flushEventPipeline, resetEventPipelineCaches } from "../eventPipeline";
import { resetAll, store, type RootState } from "@/store";
import { addZaps } from "@/store/slices/zapsSlice";
import type { NostrEvent } from "@/types/nostr";

const OTHER = "b".repeat(64);
const RELAY = "wss://relay.example";
const hex = (n: number) => n.toString(16).padStart(64, "0");

let n = 0x100;
const event = (kind: number, tags: string[][]): NostrEvent => ({
  id: hex(++n), pubkey: OTHER, kind, tags, content: "+", created_at: Math.floor(Date.now() / 1000) - 5, sig: "0".repeat(128),
});
const release = (kind: number, ...tags: string[][]) => event(kind, [["d", `r${n}`], ["title", "T"], ["url", "https://x.example/a.mp3"], ...tags]);

const builtIn = () => [Object, Object.prototype].flatMap((o) => Object.getOwnPropertyNames(o));

beforeEach(() => {
  store.dispatch(resetAll());
  resetEventPipelineCaches();
});
afterEach(() => resetEventPipelineCaches());

describe.each(["constructor", "__proto__"])("an event that names %s", (word) => {
  type Case = [what: string, make: (name: string) => NostrEvent, list: (s: RootState) => Record<string, unknown>];
  it.each<Case>([
    ["answers it", (name) => event(1, [["e", name, "", "reply"]]), (s) => s.events.replies],
    ["reposts it", (name) => event(6, [["e", name]]), (s) => s.events.reposts],
    ["reacts to it", (name) => event(7, [["e", name]]), (s) => s.reactions.byTarget],
    ["votes on it", (name) => event(1018, [["e", name], ["response", "yes"]]), (s) => s.polls.byPoll],
    ["writes in it", (name) => event(9, [["h", name]]), (s) => s.events.chatMessages],
    ["shows a video in it", (name) => event(22, [["h", name]]), (s) => s.events.reels],
    ["has an article in it", (name) => event(30023, [["d", `x${n}`], ["h", name]]), (s) => s.events.longform],
    ["streams in it", (name) => event(30311, [["d", `x${n}`], ["h", name]]), (s) => s.events.liveStreams],
    ["has a track in it", (name) => release(31683, ["h", name]), (s) => s.events.musicTracks],
    ["has an album in it", (name) => release(33123, ["h", name]), (s) => s.events.musicAlbums],
    ["has it as a track's artist", (name) => release(31683, ["artist", name]), (s) => s.music.tracksByArtistName],
    ["has it as an album's artist", (name) => release(33123, ["artist", name]), (s) => s.music.albumsByArtistName],
    ["tags it as a track's artist", (name) => release(31683, ["p", name, "", "artist"]), (s) => s.music.tracksByArtist],
    ["tags it as an album's artist", (name) => release(33123, ["p", name, "", "artist"]), (s) => s.music.albumsByArtist],
    ["has a release note on it", (name) => release(31686, ["a", name]), (s) => s.music.annotations],
  ])("and %s is taken in like any other, with the rest of its batch", async (_, make, list) => {
    const before = builtIn();
    const plain = hex(0x77);
    for (const name of [plain, word, plain]) await processIncomingEvent(make(name), RELAY);
    flushEventPipeline();
    const record = list(store.getState());
    expect(Object.keys(record).sort()).toEqual([plain, word].sort());
    const size = (name: string) => Object.keys(record[name] as object).length;
    // Of one person's votes on a poll the last one counts.
    expect([size(plain), size(word)]).toEqual([make(plain).kind === 1018 ? 1 : 2, 1]);
    expect(builtIn()).toEqual(before);
  });

  it("and is zapped is counted like any other", () => {
    const before = builtIn();
    store.dispatch(addZaps([{ targetEventId: word, receiptId: hex(1), msat: 5, zapper: OTHER, comment: "", createdAt: 1 }]));
    expect(Object.keys(store.getState().zaps.byTarget)).toEqual([word]);
    expect(builtIn()).toEqual(before);
  });
});
