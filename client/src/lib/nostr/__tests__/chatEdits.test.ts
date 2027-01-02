import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { processIncomingEvent, flushEventPipeline, resetEventPipelineCaches } from "../eventPipeline";
import { store, resetAll } from "@/store";
import { selectChatMessages } from "@/features/chat/chatSelectors";
import { login } from "@/store/slices/identitySlice";
import { setActiveChannel, setActiveSpace, setSpaces } from "@/store/slices/spacesSlice";
import type { NostrEvent } from "@/types/nostr";

// An edit is a kind 9 naming the message it changes. Relays hand out history
// newest first, so edits mostly come before their message, and the newest edit
// before the older ones: whatever the order, the message reads as last changed.

const WS = "wss://relay.example";
const hex = (n: number) => n.toString(16).padStart(64, "0");
const ALICE = hex(0xa);
const MALLORY = hex(0xb);
const ME = hex(0xc);
const at = (ago: number) => Math.floor(Date.now() / 1000) - ago;

const message = (id: number, content: string, over: Partial<NostrEvent> = {}): NostrEvent => ({
  id: hex(id), pubkey: ALICE, created_at: at(600), kind: 9, tags: [["h", "s1"], ["channel", "general"]], content, sig: "0".repeat(128), ...over,
});
const edit = (id: number, of: number, content: string, ago: number, pubkey = ALICE) =>
  message(id, content, { pubkey, created_at: at(ago), tags: [["h", "s1"], ["channel", "general"], ["e", hex(of), "", "edit"]] });

async function arrive(...events: NostrEvent[]) {
  for (const event of events) {
    await processIncomingEvent(event, WS);
    flushEventPipeline();
  }
}
const shown = () => selectChatMessages(store.getState()).map((v) => [v.displayContent, v.isEdited]);

beforeEach(() => {
  vi.useFakeTimers();
  store.dispatch(resetAll());
  resetEventPipelineCaches();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" } as never));
  store.dispatch(setSpaces([{ id: "s1", name: "one", hostRelay: WS, mode: "read-write" } as never]));
  store.dispatch(setActiveSpace("s1"));
  store.dispatch(setActiveChannel("s1:general"));
});
afterEach(() => {
  resetEventPipelineCaches();
  vi.useRealTimers();
});

describe("chat edits, in whatever order they come", () => {
  it("an edit after its message", async () => {
    await arrive(message(1, "old"), edit(2, 1, "new", 60));
    expect(shown()).toEqual([["new", true]]);
  });

  it("an edit before its message, as a relay's replay sends them", async () => {
    await arrive(edit(2, 1, "new", 60), message(1, "old"));
    expect(shown()).toEqual([["new", true]]);
  });

  it("the newest edit wins when an older one comes later", async () => {
    await arrive(message(1, "old"), edit(3, 1, "second", 60), edit(2, 1, "first", 120));
    expect(shown()).toEqual([["second", true]]);
  });

  it("a whole replay, newest first", async () => {
    await arrive(edit(3, 1, "second", 60), edit(2, 1, "first", 120), message(1, "old"));
    expect(shown()).toEqual([["second", true]]);
  });

  it("somebody else's edit changes nothing, before or after", async () => {
    await arrive(edit(2, 1, "forged", 60, MALLORY), message(1, "old"), edit(3, 1, "forged too", 30, MALLORY));
    expect(shown()).toEqual([["old", false]]);
  });

  it("what waited is forgotten with the account", async () => {
    await arrive(edit(2, 1, "new", 60));
    resetEventPipelineCaches();
    store.dispatch(setActiveSpace("s1"));
    await arrive(message(1, "old"));
    expect(shown()).toEqual([["old", false]]);
  });

  it("an edit is no new message: nothing turns unread", async () => {
    store.dispatch(setActiveChannel("s1:other"));
    await arrive(message(1, "old"));
    const before = store.getState().notifications.channelUnread;
    await arrive(edit(2, 1, "new", 5));
    expect(store.getState().notifications.channelUnread).toEqual(before);
  });
});
