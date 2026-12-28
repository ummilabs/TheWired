/**
 * How long a burst of 5,000 events takes to reach the store, in flushes of 256
 * (the pipeline's buffer size), newest first as a relay backfills them.
 *
 *   pnpm --filter @thewired/client exec vitest bench --run --disable-console-intercept eventStoreBurst
 */
import { describe, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { configureStore } from "@reduxjs/toolkit";
import { renderWithProviders } from "./helpers/renderWithProviders";
import { createTestStore, type TestStore } from "./helpers/createTestStore";
import { addEvents, eventsSlice, indexNotes } from "@/store/slices/eventsSlice";
import type { NostrEvent } from "@/types/nostr";

vi.mock("@/lib/nostr/subscriptionManager", () => ({
  subscriptionManager: { subscribe: () => "sub", subscribeOnce: async () => {}, close: () => {} },
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: new Proxy({}, { get: () => () => undefined }),
}));

import { useNoteThread } from "@/features/spaces/useNoteThread";
import { useEmbeddedEvent } from "@/components/content/useEmbeddedEvent";

const BURST = 5_000;
const FLUSH = 256;

function events(count: number, prefix: string, newest: number): NostrEvent[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i.toString(16)}`.padStart(64, "0"),
    pubkey: (i % 200).toString(16).padStart(64, "0"),
    kind: i % 10 === 0 ? 30023 : 1,
    // Newest first, with the overlap several relays give.
    created_at: newest - i + (i % 7) * 40,
    tags: [["d", `d${i}`]],
    content: "text",
    sig: "s",
  }));
}

const burst = events(BURST, "b", 1_000_000);
const held = events(15_000, "a", 990_000);

const batches = Array.from({ length: Math.ceil(BURST / FLUSH) }, (_, i) => burst.slice(i * FLUSH, (i + 1) * FLUSH));

function flush(store: TestStore, batch: NostrEvent[]) {
  store.dispatch(addEvents(batch));
  store.dispatch(indexNotes(batch.map((e) => ({ pubkey: e.pubkey, eventId: e.id }))));
}

function flushAll(store: TestStore) {
  for (const batch of batches) flush(store, batch);
}

const base = createTestStore().getState();
const reduce = eventsSlice.reducer;
const emptyEvents = base.events;
const heldEvents = reduce(emptyEvents, addEvents(held));

/** The app's state with only the events slice live, and without the checks
 *  Redux Toolkit adds in development: they walk the whole state on every
 *  dispatch and are not in a release build. */
function storeWith(events: typeof emptyEvents): TestStore {
  return configureStore({
    reducer: (state: typeof base = base, action) => ({ ...state, events: reduce(state.events, action) }),
    preloadedState: { ...base, events },
    middleware: (defaults) => defaults({ immutableCheck: false, serializableCheck: false }),
  }) as unknown as TestStore;
}

/** Median of ROUNDS timings, each on a store built outside the clock. */
function time(name: string, prepare: () => { run: () => void; cleanup?: () => void }) {
  const ROUNDS = 7;
  const timings: number[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const { run, cleanup } = prepare();
    const start = performance.now();
    run();
    const took = performance.now() - start;
    cleanup?.();
    if (round >= 1) timings.push(took); // the first warms the JIT up
  }
  timings.sort((a, b) => a - b);
  console.info(`${name}: ${timings[timings.length >> 1].toFixed(0)} ms (fastest ${timings[0].toFixed(0)} ms)`);
}

function View({ n }: { n: number }) {
  useNoteThread(held[n].id, false);
  useEmbeddedEvent({ kind: 30023, pubkey: held[n * 10].pubkey, identifier: `d${n * 10}` });
  return null;
}

describe("5,000 events", () => {
  it("into an empty store", () => {
    time("empty store", () => {
      const store = storeWith(emptyEvents);
      return { run: () => flushAll(store) };
    });
  }, 300_000);

  it("into a store of 15,000", () => {
    time("store of 15,000", () => {
      const store = storeWith(heldEvents);
      return { run: () => flushAll(store) };
    });
  }, 300_000);

  it("into a store of 15,000 with 20 threads and 20 embeds mounted", () => {
    time("store of 15,000, 40 subscribed views", () => {
      const store = storeWith(heldEvents);
      const { unmount } = renderWithProviders(
        <>{Array.from({ length: 20 }, (_, n) => <View key={n} n={n} />)}</>,
        { store },
      );
      return { run: () => { for (const batch of batches) act(() => flush(store, batch)); }, cleanup: unmount };
    });
  }, 300_000);
});
