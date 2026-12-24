/**
 * Where a person's lists live, from the login's search for their relay list to
 * the first change that needs to know (ownListRelays). The login step, the
 * relay manager and the storage are the app's own; the relays are made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pass, person, relayWorld, type Person, type RelayWorld } from "@/__tests__/helpers/relayWorld";
import { saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { store } from "@/store";
import { login, setRelayList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../../constants";
import { changeOwnList, type ListNotSaved } from "../../ownListRelays";
import { relayManager } from "../../relayManager";
import { subscribeRelayList } from "../relayBootstrap";

const h = vi.hoisted(() => ({
  signer: null as null | { signEvent(event: UnsignedEvent): Promise<NostrEvent> },
}));

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("../../loginFlow", () => ({
  getSigner: () => h.signer,
  getSignerTimeoutMs: () => 600_000,
  // The entry file itself would load the whole login.
  takeRelayList: async (pubkey: string, event: NostrEvent) =>
    (await import("../relayBootstrap")).takeRelayList(pubkey, event),
}));
vi.mock("../userData", () => ({ subscribeUserData: vi.fn() }));

const MUTES = 10000;
const RELAY_LIST = 10002;
const OWN = "wss://own.example";
const OLD = "wss://old.example";
const [INDEXER, OTHER_INDEXER] = INDEXER_RELAYS;
const DEFAULT = BOOTSTRAP_RELAYS[3];

let world: RelayWorld;
let me: Person;

/** The steps of a login that matter here, `kept` being the relay list from the
 *  last session. */
function signIn(who: Person, kept: string[] = []): void {
  setActivePubkey(who.pubkey);
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: who.pubkey, signerType: "nip07" }));
  h.signer = { signEvent: async (event) => who.sign(event) };
  const entries = kept.map((url) => ({ url, mode: "read+write" as const }));
  if (kept.length > 0) store.dispatch(setRelayList({ entries, createdAt: 0 }));
  for (const url of [...BOOTSTRAP_RELAYS, ...kept]) relayManager.connect(url);
  subscribeRelayList(who.pubkey);
}

function leave(): void {
  h.signer = null;
  relayManager.disconnectAll();
}

const now = () => Math.floor(Date.now() / 1000);
const relayList = (ago: number, ...urls: string[]) =>
  me.sign({ kind: RELAY_LIST, created_at: now() - ago, tags: urls.map((url) => ["r", url]) });
const mutes = (ago: number, ...names: string[]) =>
  me.sign({ kind: MUTES, created_at: now() - ago, tags: names.map((name) => ["p", name]) });
const mutedOn = (url: string) => world.relay(url).copy(MUTES)?.tags.map(([, name]) => name);
const identity = () => store.getState().identity;
const sentAnywhere = () => [OWN, OLD, ...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS].flatMap((url) => world.relay(url).received);

const mute = (name: string) =>
  changeOwnList({
    pubkey: identity().pubkey!,
    kind: MUTES,
    needsOwnRelay: true,
    change: (base) => ({ tags: [...(base?.tags ?? []), ["p", name]], content: "" }),
  });

async function over<T>(work: Promise<T>): Promise<{ value?: T; error?: ListNotSaved; ms: number }> {
  const from = Date.now();
  let end: { value?: T; error?: ListNotSaved } | undefined;
  work.then(
    (value) => (end = { value }),
    (error: ListNotSaved) => (end = { error }),
  );
  while (!end) {
    if (Date.now() - from > 120_000) throw new Error("still running after two minutes");
    await pass(50);
  }
  return { ...end, ms: Date.now() - from };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-01T12:00:00Z") });
  world = relayWorld();
  me = person();
});

afterEach(async () => {
  leave();
  await pass(60_000);
  world.close();
  vi.useRealTimers();
});

describe("a new computer", () => {
  beforeEach(() => {
    world.relay(OWN).hold(mutes(1000, "ann", "bob"));
    world.relay(INDEXER).hold(relayList(2000, OWN));
  });

  it("finds the person's relays and what is on them", async () => {
    signIn(me);
    expect((await over(mute("cy"))).error).toBeUndefined();
    await pass(1_000);
    for (const url of [OWN, APP_RELAY]) expect(mutedOn(url)).toEqual(["ann", "bob", "cy"]);
    // They have relays of their own: the defaults are not theirs.
    expect(world.relay(DEFAULT).received).toEqual([]);
  });

  it("saves nothing while the one relay that knows them is silent, however long ago the login was", async () => {
    world.relay(INDEXER).mood = "silent";
    signIn(me);
    await pass(60_000);
    const { error } = await over(mute("cy"));
    expect(error?.message).toBe(
      "No answer from purplepag.es about your relay list. Try again later, or turn it off in Settings.",
    );
    expect(error?.later).toBe(true);
    await pass(60_000);
    expect(sentAnywhere()).toEqual([]);

    // It is asked again for every change, not only at the login. Its answer is
    // not over before the list in it has been taken in.
    world.relay(INDEXER).mood = "well";
    const dates = new Set<number>();
    const stop = store.subscribe(() => dates.add(identity().relayListCreatedAt));
    expect((await over(mute("cy"))).error).toBeUndefined();
    stop();
    expect(mutedOn(OWN)).toEqual(["ann", "bob", "cy"]);
    expect([...dates]).toEqual([world.relay(INDEXER).copy(RELAY_LIST)!.created_at]);
  });

  it("uses an answer that comes late", async () => {
    world.relay(INDEXER).thinksFor = 40_000;
    signIn(me);
    await pass(30_000);
    expect((await over(mute("cy"))).error?.later).toBe(true);
    await pass(10_000);
    expect((await over(mute("cy"))).error).toBeUndefined();
    expect(mutedOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("gives relays that are slow to connect more time at the start", async () => {
    for (const url of [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]) world.relay(url).lag = 4_000;
    signIn(me);
    const { error, ms } = await over(mute("cy"));
    expect(error).toBeUndefined();
    expect(ms).toBeGreaterThan(6_000);
    expect(mutedOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("says so when no relay answers at all", async () => {
    for (const url of [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]) world.relay(url).mood = "down";
    signIn(me);
    const { error } = await over(mute("cy"));
    expect(error?.message).toBe("No relay answered. Try again in a moment.");
    expect(error?.later).toBe(true);
  });
});

describe("somebody without a relay list", () => {
  it("is known to have none once every relay has said so", async () => {
    signIn(me);
    await pass(1_000);
    expect(identity().relayListCreatedAt).toBe(1);
    expect((await over(mute("ann"))).error).toBeUndefined();
    await pass(1_000);
    for (const url of BOOTSTRAP_RELAYS) expect(mutedOn(url)).toEqual(["ann"]);
  });

  it("can save although an indexer is gone for good", async () => {
    world.relay(INDEXER).mood = "down";
    signIn(me);
    expect((await over(mute("ann"))).error).toBeUndefined();
    expect(identity().relayListCreatedAt).toBe(1);
  });

  it("can mute and pin then as well: the login alone does not find that out", async () => {
    world.relay(INDEXER).mood = "down";
    signIn(me);
    await pass(60_000);
    expect(identity().relayListCreatedAt).toBe(0);
    const { updatePinnedNotes, writeMute } = await import("../../ownListWriters");
    expect((await over(writeMute(me.pubkey, { type: "pubkey", value: "ann" }, true))).error).toBeUndefined();
    expect((await over(updatePinnedNotes(me.pubkey, { id: "7".repeat(64), pin: true }))).error).toBeUndefined();
    expect(mutedOn(DEFAULT)).toEqual(["ann"]);
    expect(world.relay(DEFAULT).copy(10001)?.tags).toHaveLength(1);
  });

  it("can save although connecting to an indexer never ends, once that has failed", async () => {
    world.relay(INDEXER).mood = "hanging";
    signIn(me);
    expect((await over(mute("ann"))).error?.message).toContain("No answer from purplepag.es");
    await pass(30_000);
    expect((await over(mute("ann"))).error).toBeUndefined();
  });

  it("needs an answer from one indexer", async () => {
    for (const url of INDEXER_RELAYS) world.relay(url).mood = "down";
    signIn(me);
    expect((await over(mute("ann"))).error?.message).toBe(
      "No answer from purplepag.es, user.kindpag.es about your relay list. Try again later, or turn them off in Settings.",
    );
    expect(sentAnywhere()).toEqual([]);
  });

  it("needs an answer from every default relay that is not turned off", async () => {
    world.relay(DEFAULT).mood = "down";
    signIn(me);
    expect((await over(mute("ann"))).error?.message).toContain("No answer from nos.lol about your relay list.");
    store.dispatch(setDisabledRelays([DEFAULT]));
    expect((await over(mute("ann"))).error).toBeUndefined();
  });

  it("is not taken for having one because of what somebody else signed", async () => {
    const theirs = person().sign({ kind: RELAY_LIST, created_at: now(), tags: [["r", OWN]] });
    world.relay(DEFAULT).hold({ ...theirs, pubkey: me.pubkey });
    signIn(me);
    await pass(1_000);
    expect(identity().relayList).toEqual([]);
    expect(identity().relayListCreatedAt).toBe(1);
  });
});

describe("a relay list kept from the last session", () => {
  it("does not tell where the lists live now", async () => {
    // They have moved to another relay on another device.
    world.relay(OTHER_INDEXER).hold(relayList(1000, OWN)).mood = "silent";
    world.relay(OWN).hold(mutes(500, "ann", "bob"));
    world.relay(OLD).hold(mutes(5000, "ann"));
    signIn(me, [OLD]);
    await pass(60_000);
    expect((await over(mute("cy"))).error?.message).toContain("No answer from user.kindpag.es");
    expect(sentAnywhere()).toEqual([]);

    world.relay(OTHER_INDEXER).mood = "well";
    expect((await over(mute("cy"))).error).toBeUndefined();
    expect(mutedOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("is used when no relay has one any more", async () => {
    world.relay(OLD).hold(mutes(5000, "ann"));
    signIn(me, [OLD]);
    expect((await over(mute("cy"))).error).toBeUndefined();
    expect(mutedOn(OLD)).toEqual(["ann", "cy"]);
  });

  it("is not replaced by an older one from a relay that missed the change", async () => {
    setActivePubkey(me.pubkey);
    await over(saveUserState(`own_list:${RELAY_LIST}`, relayList(100, OWN)));
    world.relay(INDEXER).hold(relayList(5000, OLD));
    signIn(me, [OWN]);
    await pass(1_000);
    expect(identity().relayList.map((relay) => relay.url)).toEqual([OWN]);
    expect(identity().relayListCreatedAt).toBeGreaterThan(1);
  });
});

describe("the search", () => {
  it("is made once for changes to several lists", async () => {
    world.relay(INDEXER).mood = "silent";
    signIn(me);
    await pass(20_000);
    const subscribe = vi.spyOn(relayManager, "subscribe");
    await Promise.all([over(mute("ann")), over(changeOwnList({ pubkey: me.pubkey, kind: 10003, change: () => null }))]);
    expect(subscribe).toHaveBeenCalledTimes(1);
    subscribe.mockRestore();
  });

  it("is another one for the next account", async () => {
    world.relay(INDEXER).mood = "silent";
    signIn(me);
    await pass(20_000);
    const saving = over(mute("ann"));
    await pass(1_000);
    leave();
    signIn(person());
    world.relay(INDEXER).mood = "well";
    expect((await over(mute("bob"))).error).toBeUndefined();
    expect((await saving).error?.message).toBe("Another account is signed in now.");
  });

  it("ends with the account, and says nothing about the next one", async () => {
    world.relay(INDEXER).mood = "silent";
    signIn(me);
    await pass(20_000);
    const saving = over(mute("ann"));
    await pass(1_000);
    leave();
    for (const url of INDEXER_RELAYS) world.relay(url).mood = "silent";
    const next = person();
    signIn(next);
    expect((await saving).error?.message).toBe("Another account is signed in now.");
    await pass(20_000);
    expect(identity().relayListCreatedAt).toBe(0);
    expect(identity().relayListAnsweredBy).toHaveLength(BOOTSTRAP_RELAYS.length);
  });
});
