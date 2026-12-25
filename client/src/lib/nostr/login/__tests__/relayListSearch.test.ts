/**
 * Where a person's lists live, from the login's search for their relay list to
 * the changes that need to know (ownListRelays). The login step, the relay
 * manager and the storage are the app's own; the relays are made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pass, person, relayWorld, type Person, type RelayWorld } from "@/__tests__/helpers/relayWorld";
import { setLoginMethod } from "@/features/onboarding/onboardingSlice";
import { getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { store } from "@/store";
import { login, setRelayList, type SignerType } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../../constants";
import { keepOwnDMRelayList } from "../../dmRelayListEnsure";
import { changeOwnList, ownRelaysKnown, type ListChange, type ListNotSaved } from "../../ownListRelays";
import { DISABLED_KEY, loadAndApplyDisabledRelays } from "../../relayList";
import { publishRelayList, relaysInUse, setRelayDisabled } from "../../relayListEdit";
import { relayManager } from "../../relayManager";
import { isNewerEvent } from "../../replaceable";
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
  takeDMRelayList: async (pubkey: string, event: NostrEvent) =>
    (await import("../relayBootstrap")).takeDMRelayList(pubkey, event),
}));
vi.mock("../userData", () => ({ subscribeUserData: vi.fn() }));

const FOLLOWS = 3;
const MUTES = 10000;
const RELAY_LIST = 10002;
const DM_RELAYS = 10050;
const OWN = "wss://own.example";
const OLD = "wss://old.example";
const NEW = "wss://new.example";
const [INDEXER, OTHER_INDEXER] = INDEXER_RELAYS as [string, string];
const [, PUBLIC, , DEFAULT] = BOOTSTRAP_RELAYS as [string, string, string, string];

let world: RelayWorld;
let me: Person;
let turnedOff: string[];

/** The account is known, and nothing about its relays. */
function enter(who: Person, signerType: SignerType = "nip07"): void {
  setActivePubkey(who.pubkey);
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: who.pubkey, signerType }));
  h.signer = { signEvent: async (event) => who.sign(event) };
}

/** The steps of a login that matter here, `kept` being the relay list from the
 *  last session. */
function signIn(who: Person, kept: string[] = [], signerType?: SignerType): void {
  enter(who, signerType);
  store.dispatch(setDisabledRelays(turnedOff));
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
const people = (kind: number, ago: number, ...names: string[]) =>
  me.sign({ kind, created_at: now() - ago, tags: names.map((name) => ["p", name]) });
const mutes = (ago: number, ...names: string[]) => people(MUTES, ago, ...names);
const mutedOn = (url: string) => world.relay(url).copy(MUTES)?.tags.map(([, name]) => name);
const identity = () => store.getState().identity;
const EVERYWHERE = [OWN, OLD, NEW, ...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS];
const sentAnywhere = () => EVERYWHERE.flatMap((url) => world.relay(url).received);

const add = (kind: number, name: string, options: Partial<ListChange>) =>
  changeOwnList({
    pubkey: identity().pubkey!,
    kind,
    needsOwnRelay: true,
    change: (base) => ({ tags: [...(base?.tags ?? []), ["p", name]], content: "" }),
    ...options,
  });
const mute = (name: string) => add(MUTES, name, { protectsPerson: true });
const follow = (name: string) => add(FOLLOWS, name, { extraRelays: INDEXER_RELAYS });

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

/** Something that an earlier session of theirs has left on this computer. */
async function leftBehind(key: string, data: unknown): Promise<void> {
  setActivePubkey(me.pubkey);
  await over(saveUserState(key, data));
}

/** It was certain then that `list` was the newest relay list, or that there was
 *  none. */
async function knew(list: NostrEvent | null): Promise<void> {
  if (list) await leftBehind(`own_list:${RELAY_LIST}`, list);
  await leftBehind("relay_list_certain", list?.created_at ?? 0);
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-01T12:00:00Z") });
  world = relayWorld();
  me = person();
  turnedOff = [];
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
  it("has their lists on the default relays", async () => {
    signIn(me);
    await pass(1_000);
    expect((await over(mute("ann"))).error).toBeUndefined();
    await pass(1_000);
    for (const url of BOOTSTRAP_RELAYS) expect(mutedOn(url)).toEqual(["ann"]);
  });

  it("can mute and pin although an indexer is gone for good", async () => {
    world.relay(INDEXER).mood = "down";
    signIn(me);
    await pass(60_000);
    const { updatePinnedNotes, writeMute } = await import("../../ownListWriters");
    expect((await over(writeMute(me.pubkey, { type: "pubkey", value: "ann" }, true))).error).toBeUndefined();
    expect((await over(updatePinnedNotes(me.pubkey, { id: "7".repeat(64), pin: true }))).error).toBeUndefined();
    expect(mutedOn(DEFAULT)).toEqual(["ann"]);
    expect(world.relay(DEFAULT).copy(10001)?.tags).toHaveLength(1);
  });

  it("can save again once they have turned off the relay that says nothing", async () => {
    world.relay(DEFAULT).mood = "silent";
    signIn(me);
    expect((await over(mute("ann"))).error?.message).toContain("No answer from nos.lol about your relay list.");
    void setRelayDisabled(DEFAULT, true);
    expect((await over(mute("ann"))).error).toBeUndefined();
  });

  it("is not taken for having one because of what somebody else signed", async () => {
    const theirs = person().sign({ kind: RELAY_LIST, created_at: now(), tags: [["r", OWN]] });
    world.relay(DEFAULT).hold({ ...theirs, pubkey: me.pubkey });
    signIn(me);
    expect((await over(mute("ann"))).error).toBeUndefined();
    expect(identity().relayList).toEqual([]);
    expect(mutedOn(PUBLIC)).toEqual(["ann"]);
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
    const kept = relayList(100, OWN);
    await over(saveUserState(`own_list:${RELAY_LIST}`, kept));
    world.relay(INDEXER).hold(relayList(5000, OLD));
    signIn(me, [OWN]);
    await pass(1_000);
    expect(identity().relayList.map((relay) => relay.url)).toEqual([OWN]);
    expect(identity().relayListCreatedAt).toBe(kept.created_at);
  });
});

/** A click on a mute, on a follow and on Save in Settings, and what the app does
 *  by itself. */
const CHANGES: Record<"mute" | "follow" | "save" | "automatic", { kind: number; run: () => Promise<unknown> }> = {
  mute: { kind: MUTES, run: () => mute("cy") },
  follow: { kind: FOLLOWS, run: () => follow("cy") },
  save: {
    kind: RELAY_LIST,
    run: () => {
      const shown = relaysInUse(identity().relayList);
      return publishRelayList(shown, [...shown, { url: NEW, mode: "read" }]);
    },
  },
  automatic: { kind: DM_RELAYS, run: () => keepOwnDMRelayList(me.pubkey) },
};

/** The newest copy on any relay. */
const newest = (kind: number) =>
  EVERYWHERE.map((url) => world.relay(url).copy(kind)).reduce((a, b) => (a && b ? (isNewerEvent(b, a) ? b : a) : (a ?? b)));

/** Their lists are on `home`, and every relay says so. */
function live(home: string): void {
  if (home === OWN) for (const url of [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]) world.relay(url).hold(relayList(1000, OWN));
  for (const kind of [MUTES, FOLLOWS]) world.relay(home).hold(people(kind, 500, "ann", "bob"));
}

/** They have moved from OLD to OWN on another device, and only `told` knows. */
function moved(told: string): void {
  for (const url of [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]) world.relay(url).hold(relayList(5000, OLD));
  world.relay(told).hold(relayList(1000, OWN));
  for (const kind of [MUTES, FOLLOWS]) {
    world.relay(OLD).hold(people(kind, 5000, "ann"));
    world.relay(OWN).hold(people(kind, 500, "ann", "bob"));
  }
}

function put(mood: "silent" | "down" | "hanging", ...urls: string[]): void {
  for (const url of urls) world.relay(url).mood = mood;
}

interface Case {
  name: string;
  /** What the relays and this computer are like. */
  before: () => void | Promise<void>;
  /** Milliseconds from the login to the change. */
  after?: number;
  /** Where the lists live. */
  home: string;
  /** Who is named when a change is refused. */
  names?: string[];
  mute: "saved" | "refused";
  follow: "saved" | "refused";
  save: "saved" | "refused";
  /** Nobody is told about this one. */
  automatic: "saved" | "nothing";
}

const NOTHING = { mute: "refused", follow: "refused", save: "refused", automatic: "nothing" } as const;
const ALL = { mute: "saved", follow: "saved", save: "saved", automatic: "saved" } as const;
/** Known well enough for a click. */
const CLICKS = { mute: "saved", follow: "saved", save: "refused", automatic: "nothing" } as const;

const CASES: Case[] = [
  {
    name: "the newest relay list is on an indexer that says nothing",
    before() {
      moved(INDEXER);
      put("silent", INDEXER);
    },
    home: OWN,
    names: [INDEXER],
    ...NOTHING,
  },
  {
    name: "that, on a computer that knew this list before",
    before() {
      moved(INDEXER);
      put("silent", INDEXER);
      return knew(relayList(1000, OWN));
    },
    home: OWN,
    names: [INDEXER],
    ...CLICKS,
  },
  {
    name: "an indexer says nothing, on a computer that knew an older list than the other one sends",
    before() {
      moved(OTHER_INDEXER);
      put("silent", INDEXER);
      return knew(relayList(5000, OLD));
    },
    home: OWN,
    names: [INDEXER],
    ...NOTHING,
  },
  {
    name: "an indexer says nothing, on a computer that has a copy of the mutes and the follows",
    async before() {
      live(OWN);
      put("silent", INDEXER);
      for (const kind of [MUTES, FOLLOWS]) await leftBehind(`own_list:${kind}`, people(kind, 5000, "ann"));
    },
    home: OWN,
    names: [INDEXER],
    ...NOTHING,
    mute: "saved",
  },
  {
    name: "the newest relay list is on an indexer that takes three seconds, a second after the login",
    before() {
      moved(INDEXER);
      world.relay(INDEXER).thinksFor = 3_000;
    },
    after: 1_000,
    home: OWN,
    ...ALL,
  },
  {
    name: "the newest relay list is on a default relay that is a little slower than the app relay",
    before() {
      moved(DEFAULT);
      for (const url of BOOTSTRAP_RELAYS.slice(1)) world.relay(url).lag = 170;
    },
    after: 2_000,
    home: OWN,
    ...ALL,
  },
  {
    name: "an indexer is turned off",
    before() {
      live(OWN);
      turnedOff = [INDEXER];
    },
    home: OWN,
    ...ALL,
    automatic: "nothing",
  },
  {
    name: "no relay list, and an indexer refuses connections",
    before: () => put("down", INDEXER),
    home: PUBLIC,
    ...ALL,
  },
  {
    name: "no relay list, and no indexer can be reached",
    before: () => put("down", ...INDEXER_RELAYS),
    home: PUBLIC,
    names: INDEXER_RELAYS,
    ...NOTHING,
  },
  {
    name: "that, on a computer that knew that there is none",
    before() {
      live(PUBLIC);
      put("down", ...INDEXER_RELAYS);
      return knew(null);
    },
    home: PUBLIC,
    names: INDEXER_RELAYS,
    ...CLICKS,
  },
  {
    name: "no relay list, and a default relay refuses connections",
    before: () => put("down", DEFAULT),
    home: PUBLIC,
    ...ALL,
  },
  {
    name: "no relay list, and connecting to a default relay does not come to an end",
    before: () => put("hanging", DEFAULT),
    after: 1_000,
    home: PUBLIC,
    names: [DEFAULT],
    ...NOTHING,
  },
  {
    name: "that, once it has failed",
    before: () => put("hanging", DEFAULT),
    after: 30_000,
    home: PUBLIC,
    ...ALL,
  },
  {
    name: "no relay list, and a default relay says nothing",
    before: () => put("silent", DEFAULT),
    home: PUBLIC,
    names: [DEFAULT],
    ...NOTHING,
  },
  {
    // It may have the lists: nobody else does.
    name: "that, on a computer that knew that there is no relay list",
    before() {
      put("silent", DEFAULT);
      return knew(null);
    },
    home: PUBLIC,
    names: [DEFAULT],
    ...NOTHING,
  },
  {
    name: "that, when another default relay has the lists",
    before() {
      live(PUBLIC);
      put("silent", DEFAULT);
      return knew(null);
    },
    home: PUBLIC,
    names: [DEFAULT],
    ...CLICKS,
  },
  {
    name: "no relay list, and of the default relays only the app's own can be reached",
    before: () => put("down", ...BOOTSTRAP_RELAYS.slice(1)),
    home: APP_RELAY,
    names: BOOTSTRAP_RELAYS.slice(1),
    ...ALL,
    // The indexers keep follows and relay lists. Of these two nobody else has
    // said that there are none.
    mute: "refused",
    automatic: "nothing",
  },
];

describe.each(CASES.map((each) => [each.name, each] as const))("%s", (_name, each) => {
  const { before, after = 10_000, home, names = [], ...outcomes } = each;

  it.each(Object.entries(CHANGES))("%s", async (what, { kind, run }) => {
    await before();
    signIn(me);
    await pass(after);
    const was = newest(kind);
    const { error } = await over(run());
    await pass(1_000);
    const outcome = outcomes[what as keyof typeof CHANGES];
    if (outcome !== "saved") {
      expect(sentAnywhere().filter((event) => event.kind === kind)).toEqual([]);
      if (outcome === "refused") for (const url of names) expect(error?.message).toContain(new URL(url).host);
      return;
    }
    expect(error).toBeUndefined();
    const list = newest(kind)!;
    expect(list).not.toEqual(was);
    // Nothing that was on it is gone.
    expect(list.tags).toEqual(expect.arrayContaining(was?.tags ?? []));
    expect(world.relay(home).copy(kind)).toEqual(list);
  });
});

describe("the relay list that was certain", () => {
  const noted = async () => (await over(getUserState<number>("relay_list_certain"))).value;

  it("is noted once every relay has answered, and after every save", async () => {
    world.relay(OTHER_INDEXER).hold(relayList(1000, OWN));
    signIn(me);
    await over(mute("ann"));
    expect(await noted()).toBe(world.relay(OTHER_INDEXER).copy(RELAY_LIST)!.created_at);
    expect((await over(CHANGES.save.run())).error).toBeUndefined();
    expect(await noted()).toBe(world.relay(OWN).copy(RELAY_LIST)!.created_at);
  });

  it("is noted as none if there is none, but not while a relay is silent", async () => {
    world.relay(INDEXER).mood = "silent";
    signIn(me);
    await over(mute("ann"));
    expect(await noted()).toBeUndefined();
    world.relay(INDEXER).mood = "well";
    await over(mute("ann"));
    expect(await noted()).toBe(0);
  });

  it("is not noted for the account they switch to meanwhile", async () => {
    const next = person();
    // Whatever it is waiting for just then.
    for (let ms = 0; ms < 20; ms++) {
      me = person();
      signIn(me);
      await pass(1_000);
      void ownRelaysKnown({ pubkey: me.pubkey, kind: MUTES }).catch(() => {});
      await pass(ms);
      leave();
      enter(next);
      await pass(100);
      expect(await noted()).toBeUndefined();
    }
  });

  it("counts for a click although a silent relay may have a newer one by now", async () => {
    moved(INDEXER);
    world.relay(INDEXER).mood = "silent";
    await knew(relayList(5000, OLD));
    signIn(me);
    const { error, ms } = await over(mute("cy"));
    expect(error).toBeUndefined();
    expect(mutedOn(OLD)).toEqual(["ann", "cy"]);
    expect(ms).toBeGreaterThan(6_000);
    // The silent relay had its time. It is not waited for again.
    expect((await over(mute("dan"))).ms).toBeLessThan(1_000);
    expect((await over(follow("dan"))).ms).toBeLessThan(1_000);
  });
});

describe("a key that was made in this session", () => {
  it.each<[string, SignerType, "generate" | "import", boolean]>([
    ["has no list anywhere: nobody is waited for", "tauri_keystore", "generate", true],
    ["is another matter if it was brought along", "tauri_keystore", "import", false],
    ["is another matter if somebody else holds it", "nip46", "generate", false],
  ])("%s", async (_name, signerType, method, isSaved) => {
    put("silent", INDEXER, DEFAULT);
    signIn(me, [], signerType);
    store.dispatch(setLoginMethod(method));
    await pass(1_000);
    expect((await over(mute("ann"))).error === undefined).toBe(isSaved);
    expect(mutedOn(PUBLIC)).toEqual(isSaved ? ["ann"] : undefined);
  });
});

describe("a default relay that is turned off", () => {
  it.each([
    ["of their own", OWN],
    ["that stand in for a list", PUBLIC],
  ])("is hung up on once the account is known, and not asked: relays %s", async (_which, home) => {
    live(home);
    await leftBehind(DISABLED_KEY, [DEFAULT, APP_RELAY]);
    for (const url of BOOTSTRAP_RELAYS) relayManager.connect(url);
    await pass(1_000);
    enter(me);
    await over(loadAndApplyDisabledRelays());
    subscribeRelayList(me.pubkey);
    await pass(1_000);
    expect((await over(mute("cy"))).error).toBeUndefined();
    await pass(60_000);
    expect(relayManager.getAllConnections().has(DEFAULT)).toBe(false);
    expect(world.relay(DEFAULT).dials).toBe(1);
    // Spaces and messages need this one.
    expect(relayManager.isConnected(APP_RELAY)).toBe(true);
    expect(world.relay(APP_RELAY).dials).toBe(1);
  });
});

describe("the default relays, for somebody with relays of their own", () => {
  /** The message inbox, as the login opens it a little after the search. */
  function openInbox(): string[] {
    const arrived: string[] = [];
    relayManager.subscribe({
      filters: [{ kinds: [1059], "#p": [me.pubkey] }],
      relayUrls: BOOTSTRAP_RELAYS,
      priority: "alert",
      onEvent: (event) => arrived.push(event.content),
    });
    return arrived;
  }
  const message = (content: string) => person().sign({ kind: 1059, created_at: now(), tags: [["p", me.pubkey]], content });

  it.each([
    ["at once", 0],
    ["after three seconds", 3_000],
  ])("still bring messages when the list arrives %s", async (_when, thinksFor) => {
    world.relay(INDEXER).hold(relayList(2000, OWN)).thinksFor = thinksFor;
    signIn(me);
    await pass(1_000);
    const arrived = openInbox();
    await pass(20_000);
    world.relay(DEFAULT).hold(message("hello"));
    await pass(1_000);
    expect(arrived).toEqual(["hello"]);
    // And they get nothing that the person posts.
    expect(relayManager.getWriteRelays().map((relay) => relay.url).sort()).toEqual([APP_RELAY, OWN].sort());
  });
});

describe("the search", () => {
  it("does not dial a relay that is turned off while it goes on", async () => {
    world.relay(INDEXER).mood = "down";
    world.relay(OTHER_INDEXER).thinksFor = 3_000;
    signIn(me);
    const saving = over(mute("ann"));
    await pass(500);
    void setRelayDisabled(INDEXER, true);
    await pass(50);
    const { dials } = world.relay(INDEXER);
    expect(dials).toBeGreaterThan(0);
    expect((await saving).error).toBeUndefined();
    await pass(20_000);
    expect(world.relay(INDEXER).dials).toBe(dials);
  });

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
