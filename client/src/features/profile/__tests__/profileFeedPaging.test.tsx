import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ReactNode } from "react";
import { Provider } from "react-redux";
import { act, renderHook } from "@testing-library/react";
import { ScriptedRelay, ScriptedSocket, clearScriptedRelays } from "@/__tests__/helpers/scriptedRelays";
import { PROFILE_RELAYS } from "@/lib/nostr/constants";
import { relayManager } from "@/lib/nostr/relayManager";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { resetEventPipelineCaches } from "@/lib/nostr/eventPipeline";
import { forgetFeeds } from "@/lib/nostr/feedPager";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import type { NostrEvent } from "@/types/nostr";
import { useProfileFeed } from "../useProfileNotes";

/** A profile pages through its posts the way a feed does: see feedPaging.test.ts
 *  for the relays, here is what the tabs get. */

const NOW = 1_780_000_000;
const HOUR = 3_600;
const DAY = 24 * HOUR;
const YEAR = 365 * DAY;

const hex64 = (n: number) => n.toString(16).padStart(64, "0");
const THEM = hex64(0xa);

let nextId = 1;
/** `n` posts, one every `step` seconds, the newest `from` seconds ago. */
const posts = (n: number, step: number, from: number, over: (i: number) => Partial<NostrEvent> = () => ({})): NostrEvent[] =>
  Array.from({ length: n }, (_, i) => ({
    id: hex64(0x1_0000_0000 + nextId++), pubkey: THEM, created_at: NOW - from - i * step, kind: 1, tags: [], content: "hi", sig: "0".repeat(128), ...over(i),
  }));

type Feed = ReturnType<typeof useProfileFeed>;
let big: ScriptedRelay;
let small: ScriptedRelay;

/** Let the relays answer. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(6_000); });

async function visit(): Promise<{ readonly current: Feed }> {
  const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
  const { result } = renderHook(() => useProfileFeed(THEM), { wrapper });
  await settle();
  return result;
}

const newestFirst = (events: NostrEvent[]) => [...events].sort((a, b) => b.created_at - a.created_at).map((e) => e.id);

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW * 1_000);
  vi.stubGlobal("WebSocket", ScriptedSocket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no network")));
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: hex64(0xe), signerType: "nip07" }));
  [big, small] = PROFILE_RELAYS.map((url) => new ScriptedRelay(url));
  for (const url of PROFILE_RELAYS) relayManager.connect(url);
  await vi.advanceTimersByTimeAsync(1_000);
});

afterEach(() => {
  subscriptionManager.closeAll();
  relayManager.disconnectAll();
  resetEventPipelineCaches();
  forgetFeeds();
  clearScriptedRelays();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("older posts on a profile", () => {
  it("notes and reposts come without a gap, next to a relay that has few and a quoted old note", async () => {
    const notes = posts(150, 2 * HOUR, HOUR);
    const reposts = posts(60, 5 * HOUR, 2 * HOUR, () => ({ kind: 6, tags: [["e", hex64(7)]], content: "" }));
    const old = posts(3, YEAR, YEAR);
    const all = [...notes, ...reposts, ...old];
    big.stored = all;
    small.stored = old;
    const profile = await visit();
    await act(async () => { subscriptionManager.subscribe({ filters: [{ ids: [notes[140].id] }] }); });
    await settle();

    const shown = () => profile.current.allItems.map((i) => i.event.id);
    for (let clicks = 0; profile.current.notesMeta!.hasMore; clicks++) {
      expect(clicks).toBeLessThan(10);
      expect(shown()).toEqual(newestFirst(all).slice(0, shown().length));
      act(() => profile.current.fetchOlderNotes());
      await settle();
    }
    expect(shown()).toEqual(newestFirst(all));
    expect(profile.current).toMatchObject({ totalNotes: 153, totalReposts: 60 });
  });

  it("articles come too, page by page", async () => {
    const articles = posts(50, DAY, HOUR, (i) => ({ kind: 30023, tags: [["d", `a${i}`], ["title", `Article ${i}`]] }));
    big.stored = articles;
    small.stored = articles.slice(45);
    const profile = await visit();
    expect(profile.current.totalArticles).toBe(20);

    for (let clicks = 0; profile.current.articlesMeta!.hasMore; clicks++) {
      expect(clicks).toBeLessThan(10);
      act(() => {
        profile.current.fetchOlderArticles();
        profile.current.loadMoreArticles();
      });
      await settle();
      const { articles: shown } = profile.current;
      expect(shown.map((a) => a.eventId)).toEqual(articles.slice(0, shown.length).map((e) => e.id));
    }
    expect(profile.current.articles).toHaveLength(50);
  });

  it("a relay that is silent keeps older posts on offer, with the reason", async () => {
    big.stored = posts(120, HOUR, HOUR);
    const profile = await visit();
    big.silent = true;
    act(() => profile.current.fetchOlderNotes());
    for (let i = 0; i < 6; i++) await settle();
    expect(profile.current.notesMeta).toMatchObject({ hasMore: true, isLoadingMore: false, loadMoreError: "timeout" });
    expect(profile.current.totalNotes).toBe(50);
  });
});
