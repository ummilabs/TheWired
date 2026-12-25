import { beforeEach, describe, expect, it, vi } from "vitest";
import { person } from "@/__tests__/helpers/relayWorld";
import { getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import type { NostrEvent } from "@/types/nostr";
import { keptOwnList, newestOwnList, takeOwnList } from "../ownListStore";

const MUTES = 10000;
const KEY = `own_list:${MUTES}`;
const now = () => Math.floor(Date.now() / 1000);

let me = person();
const list = (created_at: number, ...names: string[]) =>
  me.sign({ kind: MUTES, created_at, tags: names.map((name) => ["p", name]) });
const kept = () => getUserState<NostrEvent>(KEY);

/** The app in a second tab, or after a restart: nothing in memory, same disk. */
async function anotherTab(): Promise<typeof import("../ownListStore")> {
  vi.resetModules();
  const tab = await import("../ownListStore");
  (await import("@/lib/db/userStateStore")).setActivePubkey(me.pubkey);
  return tab;
}

beforeEach(() => {
  me = person();
  setActivePubkey(me.pubkey);
});

describe("the copy kept on this computer", () => {
  it("counts before the first copy a relay sends after a start", async () => {
    const newer = list(200, "ann", "bob");
    await takeOwnList(newer, me.pubkey);

    const tab = await anotherTab();
    // This relay has missed the last change.
    expect(await tab.takeOwnList(list(100, "ann"), me.pubkey)).toEqual(newer);
    expect(tab.newestOwnList(me.pubkey, MUTES)).toEqual(newer);
    expect(await kept()).toEqual(newer);
  });

  it("counts for every copy that arrives while the disk is still being read", async () => {
    const newest = list(300, "ann", "bob");
    await takeOwnList(newest, me.pubkey);
    const tab = await anotherTab();
    const copies = [list(200, "ann"), list(100)];
    const shown = await Promise.all(copies.map((copy) => tab.takeOwnList(copy, me.pubkey)));
    expect(shown).toEqual([newest, newest]);
  });

  it("is replaced by a newer one from a relay", async () => {
    await takeOwnList(list(100, "ann"), me.pubkey);
    const tab = await anotherTab();
    const newer = list(200, "ann", "bob");
    expect(await tab.takeOwnList(newer, me.pubkey)).toEqual(newer);
    expect(await kept()).toEqual(newer);
  });

  it("is not undone by a second tab whose memory is older", async () => {
    await takeOwnList(list(100, "ann"), me.pubkey);
    const second = await anotherTab();
    await second.keptOwnList(me.pubkey, MUTES);

    const saved = list(300, "ann", "bob");
    await takeOwnList(saved, me.pubkey);
    // Newer than what the second tab knows, older than what the first has saved.
    expect(await second.takeOwnList(list(200, "ann", "cy"), me.pubkey)).toEqual(saved);
    expect(await kept()).toEqual(saved);
    expect(second.newestOwnList(me.pubkey, MUTES)).toEqual(saved);
  });

  it("is looked up again for every change, so that another tab's save is known", async () => {
    await takeOwnList(list(100, "ann"), me.pubkey);
    const second = await anotherTab();
    await second.keptOwnList(me.pubkey, MUTES);
    const saved = list(300, "ann", "bob");
    await takeOwnList(saved, me.pubkey);
    expect(await second.keptOwnList(me.pubkey, MUTES)).toEqual(saved);
  });

  it("holds when two tabs save at the same moment", async () => {
    const second = await anotherTab();
    const [older, newer] = [list(100, "ann"), list(200, "ann", "bob")];
    await Promise.all([takeOwnList(newer, me.pubkey), second.takeOwnList(older, me.pubkey)]);
    expect(await kept()).toEqual(newer);
    expect(await second.keptOwnList(me.pubkey, MUTES)).toEqual(newer);
  });

  it("takes the lower id of two copies with the same date, as relays do", async () => {
    const [low, high] = [list(100, "ann"), list(100, "bob")].sort((a, b) => (a.id < b.id ? -1 : 1));
    await takeOwnList(low, me.pubkey);
    expect(await takeOwnList(high, me.pubkey)).toEqual(low);
    expect(await kept()).toEqual(low);
  });

  it("does not count when it is not the person's, and is replaced", async () => {
    await saveUserState(KEY, { ...list(900, "ann"), tags: [["p", "somebody else"]] });
    expect(await keptOwnList(me.pubkey, MUTES)).toBeNull();
    const real = list(100, "ann");
    expect(await takeOwnList(real, me.pubkey)).toEqual(real);
    expect(await kept()).toEqual(real);
  });

  it("is never one from the future: every change would have to be dated after it", async () => {
    const early = list(now() + 14 * 60, "ann");
    const future = list(now() + 3600, "ann", "bob");
    await takeOwnList(early, me.pubkey);
    expect(await takeOwnList(future, me.pubkey)).toEqual(future);
    expect(await kept()).toEqual(early);
  });
});

describe("taking in a copy", () => {
  it("wants the person's signature", async () => {
    const real = list(100, "ann");
    const forged = { ...list(200, "ann"), tags: [] };
    const theirs = person().sign({ kind: MUTES, created_at: 300 });
    expect(await takeOwnList(forged, me.pubkey)).toBeNull();
    expect(await takeOwnList(theirs, me.pubkey)).toBeNull();
    expect(newestOwnList(me.pubkey, MUTES)).toBeNull();
    await takeOwnList(real, me.pubkey);
    // What there is to show stays the same.
    expect(await takeOwnList(forged, me.pubkey)).toEqual(real);
    expect(await takeOwnList({ ...list(50), content: "x" }, me.pubkey)).toEqual(real);
    expect(newestOwnList(me.pubkey, MUTES)).toEqual(real);
  });

  it("keeps the accounts apart, also when a copy arrives after a switch", async () => {
    const mine = list(100, "ann");
    const other = person();
    setActivePubkey(other.pubkey);
    await takeOwnList(mine, me.pubkey);
    expect(await kept()).toBeUndefined();
    expect(newestOwnList(other.pubkey, MUTES)).toBeNull();
    setActivePubkey(me.pubkey);
    // The account was left: nothing is written for it any more.
    expect(await kept()).toBeUndefined();
  });
});
