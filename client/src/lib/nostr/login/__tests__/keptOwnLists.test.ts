/**
 * What the login shows of the person's own follow, mute and pin lists. The
 * newest copy of each is kept on this computer: a relay that is behind may be
 * the first to answer after a start, and does not put an older one in its place.
 * How the copies are kept is in ownListStore.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listWorld, settled, type ListWorld, type TestSigner } from "@/__tests__/helpers/listWorld";
import { pass, person, type Person } from "@/__tests__/helpers/relayWorld";
import { getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { APP_RELAY } from "@/lib/nostr/constants";
import { relayManager } from "@/lib/nostr/relayManager";
import { store } from "@/store";
import type { NostrEvent } from "@/types/nostr";
import { hydrateCachedUserLists, subscribeUserData } from "../userData";

const h = vi.hoisted(() => ({ signer: null as TestSigner | null }));

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSigner: () => h.signer,
  getSignerTimeoutMs: () => 600_000,
  takeRelayList: () => Promise.resolve(),
}));

const ANA = "a".repeat(64);
const BEN = "b".repeat(64);

let w: ListWorld;
let next: Person;

/** The app starts: what this computer kept, then what the relays send. */
async function start(): Promise<void> {
  await settled(hydrateCachedUserLists(w.me.pubkey));
  subscribeUserData(w.me.pubkey);
  await pass(1_000);
}

/** The login's question, to have it answered at a given moment. */
function loginAsks(): (copy: NostrEvent) => void {
  const subscribe = vi.spyOn(relayManager, "subscribe");
  subscribeUserData(w.me.pubkey);
  const { onEvent } = subscribe.mock.calls[0][0];
  subscribe.mockRestore();
  return (copy) => onEvent(copy, APP_RELAY);
}

const kept = (key: string) => settled(getUserState(key));

beforeEach(() => {
  w = listWorld(h);
  next = person();
});
afterEach(() => w.end());

describe.each([
  ["follows", 3, "p", "follow_list", () => store.getState().identity.followList],
  ["mutes", 10000, "p", "mute_list", () => store.getState().identity.muteList.map((m) => m.value)],
  ["pins", 10001, "e", "pinned_notes", () => store.getState().identity.pinnedNoteIds],
] as const)("%s", (_name, kind, tag, entriesKey, shown) => {
  const LIST_KEY = `own_list:${kind}`;
  const list = (values: string[], created_at: number, who = w.me) =>
    who.sign({ kind, created_at, tags: values.map((value) => [tag, value]) });

  it("an older copy that arrives at login neither shows nor replaces the one that was kept", async () => {
    const newest = list([ANA, BEN], 900);
    await settled(saveUserState(LIST_KEY, newest));
    w.hold(list([ANA], 500));
    await start();
    expect(shown()).toEqual([ANA, BEN]);
    expect(await kept(LIST_KEY)).toEqual(newest);
    expect(await kept(entriesKey)).toHaveLength(2);
  });

  it("nor does one from a slower relay replace what the first one sent", async () => {
    w.hold(list([ANA, BEN], 900), APP_RELAY);
    await start();
    w.hold(list([ANA], 500), "wss://relay.damus.io");
    await pass(1_000);
    expect(shown()).toEqual([ANA, BEN]);
    expect(await kept(entriesKey)).toHaveLength(2);
  });

  it("the kept copy shows before any relay has answered, and a newer one takes its place", async () => {
    await settled(saveUserState(LIST_KEY, list([ANA, BEN], 900)));
    await start();
    expect(shown()).toEqual([ANA, BEN]);
    const newer = list([BEN], 950);
    w.hold(newer);
    await pass(1_000);
    expect(shown()).toEqual([BEN]);
    expect(await kept(LIST_KEY)).toEqual(newer);
  });

  it("a kept copy that does not count makes room for one that does", async () => {
    // Saved while this computer's clock was a day ahead.
    await settled(saveUserState(LIST_KEY, list([ANA], Math.floor(Date.now() / 1000) + 86_400)));
    const real = list([BEN], 900);
    w.hold(real);
    await start();
    expect(shown()).toEqual([BEN]);
    expect(await kept(LIST_KEY)).toEqual(real);
  });

  it("a copy the person did not sign counts for nothing", async () => {
    w.hold({ ...list([BEN], 900), tags: [[tag, ANA]] });
    await start();
    expect(shown()).toEqual([]);
    expect(await kept(entriesKey)).toBeUndefined();
  });

  it.each([
    ["after an account switch", false],
    ["right before one, which is over when the disk was read", true],
  ])("a copy that arrives %s is not shown or kept for the next account", async (_when, isBefore) => {
    const arrives = loginAsks();
    const copy = list([ANA], 900);
    if (isBefore) arrives(copy);
    w.leave();
    w.signIn(next);
    if (!isBefore) arrives(copy);
    await pass(1_000);
    expect(shown()).toEqual([]);
    expect(await kept(entriesKey)).toBeUndefined();
  });

  it.each<[string, () => unknown]>([
    ["its storage is closed first", () => setActivePubkey(null)],
    ["the screen is emptied first", () => store.dispatch({ type: "store/RESET_ALL" })],
  ])("nor while they log out, also when %s", async (_what, happens) => {
    const arrives = loginAsks();
    arrives(list([ANA], 900));
    happens();
    await pass(1_000);
    expect(shown()).toEqual([]);
    expect(await kept(entriesKey)).toBeUndefined();
  });
});
