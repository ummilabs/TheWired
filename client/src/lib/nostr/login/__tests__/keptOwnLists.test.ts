/**
 * The newest copy of the person's own mute and pin lists is kept on this
 * computer. A relay that is behind may be the first to answer after a start,
 * and a second tab may know less: neither puts an older copy in its place.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({ arrive: null as null | ((event: unknown) => void) }));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    onReconnect: () => () => {},
    subscribe: (opts: { onEvent: (event: unknown) => void }) => {
      h.arrive = opts.onEvent;
      return "sub";
    },
  },
}));
vi.mock("@/lib/nostr/relayList", () => ({ loadAndApplyDisabledRelays: async () => {} }));

import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { clearAllUserState, getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { __forgetOwnListsForTest, ownListKey, takeOwnList } from "@/lib/nostr/ownLists";
import { hydrateCachedUserLists, subscribeUserData } from "../userData";

const ANA = "a".repeat(64);
const BEN = "b".repeat(64);
let sk: Uint8Array;
let me: string;

const TAG: Record<number, string> = { 10000: "p", 10001: "e" };
const list = (kind: number, values: string[], created_at: number): NostrEvent =>
  finalizeEvent({ kind, created_at, tags: values.map((v) => [TAG[kind], v]), content: "" }, sk);

const shown = (kind: number) => {
  const { muteList, pinnedNoteIds } = store.getState().identity;
  return kind === 10000 ? muteList.map((m) => m.value) : pinnedNoteIds;
};
/** The id of the kept copy. A read waits for the saves before it. */
const kept = async (kind: number) => (await getUserState<NostrEvent>(ownListKey(kind)))?.id;

/** The app starts: what this computer kept, then what the relays send. */
async function start(...copies: NostrEvent[]) {
  __forgetOwnListsForTest();
  await hydrateCachedUserLists(me);
  subscribeUserData(me);
  for (const copy of copies) h.arrive!(copy);
}

beforeEach(async () => {
  sk = generateSecretKey();
  me = getPublicKey(sk);
  __forgetOwnListsForTest();
  await clearAllUserState();
  setActivePubkey(me);
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: me, signerType: "nip07" }));
});

describe.each([
  ["mutes", 10000],
  ["pins", 10001],
])("%s", (_name, kind) => {
  it("an older copy that arrives at login neither shows nor replaces the one that was kept", async () => {
    const newest = list(kind, [ANA, BEN], 900);
    await saveUserState(ownListKey(kind), newest);
    await start(list(kind, [ANA], 500));
    expect(shown(kind)).toEqual([ANA, BEN]);
    expect(await kept(kind)).toBe(newest.id);
  });

  it("the kept copy shows before any relay has answered, and a newer one takes its place", async () => {
    await saveUserState(ownListKey(kind), list(kind, [ANA, BEN], 900));
    await start();
    expect(shown(kind)).toEqual([ANA, BEN]);
    const newer = list(kind, [BEN], 950);
    h.arrive!(newer);
    expect(shown(kind)).toEqual([BEN]);
    expect(await kept(kind)).toBe(newer.id);
  });

  it("a tab that knows only an older copy does not save it over a newer one", async () => {
    const newest = list(kind, [ANA, BEN], 900);
    await saveUserState(ownListKey(kind), newest); // by the other tab
    expect(takeOwnList(list(kind, [ANA], 500), me)).not.toBeNull();
    expect(await kept(kind)).toBe(newest.id);
  });

  it("a kept copy that does not count makes room for one that does", async () => {
    // Saved while this computer's clock was a day ahead.
    await saveUserState(ownListKey(kind), list(kind, [ANA], Math.floor(Date.now() / 1000) + 86_400));
    const real = list(kind, [BEN], 900);
    await start(real);
    expect(shown(kind)).toEqual([BEN]);
    expect(await kept(kind)).toBe(real.id);
  });
});
