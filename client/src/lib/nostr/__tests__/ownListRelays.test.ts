/**
 * Changing a person's whole lists (ownListRelays) through the app's own relay
 * manager, signing queue and storage. Only the relays, at the other end of a
 * fake WebSocket, and the signer are made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pass, person, relayWorld, type Person, type RelayWorld } from "@/__tests__/helpers/relayWorld";
import { saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { store } from "@/store";
import { login, relayListAnswered, setRelayList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../constants";
import { changeOwnList, ListNotSaved, readOwnList, whileSignedIn, type ListChange, type Reading } from "../ownListRelays";
import { relayManager } from "../relayManager";

const h = vi.hoisted(() => ({
  signer: null as null | { signEvent(event: UnsignedEvent): Promise<NostrEvent> },
}));

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("../loginFlow", () => ({
  getSigner: () => h.signer,
  getSignerTimeoutMs: () => 600_000,
  takeRelayList: () => Promise.resolve(),
}));

const MUTES = 10000;
/** A kind the indexers serve. */
const FOLLOWS = 3;
/** What a relay is given that wants to know who is asking (NIP-42). */
const SIGN_IN = 22242;
const OWN = "wss://own.example";
const ALSO_OWN = "wss://also-own.example";
const ELSEWHERE = "wss://elsewhere.example";
const [INDEXER] = INDEXER_RELAYS;

let world: RelayWorld;
let me: Person;
/** What signers were asked to sign. */
let asked: UnsignedEvent[];

/** Sign in with a relay list that is the newest one for certain. How that is
 *  found out: relayListSearch.test.ts. */
function signIn(who: Person, ownRelays: string[]): void {
  setActivePubkey(who.pubkey);
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: who.pubkey, signerType: "nip07" }));
  h.signer = {
    signEvent: async (event) => {
      asked.push(event);
      return who.sign(event);
    },
  };
  for (const url of [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]) store.dispatch(relayListAnswered(url));
  useRelays(ownRelays, 100);
}

function useRelays(urls: string[], createdAt: number): void {
  store.dispatch(setRelayList({ entries: urls.map((url) => ({ url, mode: "read+write" as const })), createdAt }));
  for (const url of [APP_RELAY, ...urls]) relayManager.connect(url);
}

/** The first two steps of leaving an account, in the app's order. */
function leave(): void {
  h.signer = null;
  relayManager.disconnectAll();
}

const now = () => Math.floor(Date.now() / 1000);
/** A list saved `ago` seconds ago, by this app or another. */
const list = (ago: number, ...names: string[]) => made(MUTES, ago, names);
const made = (kind: number, ago: number, names: string[]) =>
  me.sign({ kind, created_at: now() - ago, tags: names.map((name) => ["p", name]) });
const namesOn = (url: string, kind = MUTES) => world.relay(url).copy(kind)?.tags.map(([, name]) => name);

const adding =
  (name: string): ListChange["change"] =>
  (base) => {
    const tags = base?.tags ?? [];
    const has = tags.some((tag) => tag[1] === name);
    return { tags: has ? tags : [...tags, ["p", name]], content: base?.content ?? "" };
  };
const add = (name: string, options: Partial<ListChange> = {}) =>
  changeOwnList({ pubkey: me.pubkey, kind: MUTES, needsOwnRelay: true, change: adding(name), ...options });

/** Let time go by until `work` is over. */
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

/** A signer that waits for the person. `sign` is the click. */
function slowSigner(): { sign: () => void } {
  const clicks: (() => void)[] = [];
  h.signer = {
    signEvent: (event) => {
      asked.push(event);
      return new Promise((resolve) => clicks.push(() => resolve(me.sign(event))));
    },
  };
  return { sign: () => clicks.shift()!() };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-01T12:00:00Z") });
  world = relayWorld();
  me = person();
  asked = [];
  signIn(me, [OWN, ALSO_OWN]);
});

afterEach(async () => {
  leave();
  await pass(60_000); // what still runs notices that the account is gone
  world.close();
  vi.useRealTimers();
});

describe("reading a list", () => {
  it("waits for every relay it lives on and builds on the newest copy", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    world.relay(APP_RELAY).hold(list(300));
    world.relay(ALSO_OWN).hold(list(100, "ann", "bob")).thinksFor = 4_000;
    await over(add("cy"));
    await pass(5_000);
    for (const url of [OWN, ALSO_OWN, APP_RELAY]) expect(namesOn(url)).toEqual(["ann", "bob", "cy"]);
  });

  it("dials a relay that waits for its next attempt, and waits for what it has", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    const away = world.relay(ALSO_OWN).hold(list(100, "ann", "bob"));
    away.mood = "down";
    await pass(60_000);
    const { dials } = away;
    away.mood = "well";
    const { ms } = await over(add("cy"));
    expect(away.dials).toBe(dials + 1);
    expect(ms).toBeLessThan(1_000);
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("does not take an attempt from before the change for an answer", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    const away = world.relay(ALSO_OWN).hold(list(100, "ann", "bob"));
    away.mood = "down";
    away.lag = 2_000;
    // The change is made while an attempt is under way that will fail.
    while (away.dials < 3) await pass(100);
    await pass(500);
    const saving = over(add("cy"));
    await pass(1_600);
    away.mood = "well";
    away.lag = 20;
    await saving;
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("dials a relay again that hangs up before it has answered", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    const away = world.relay(ALSO_OWN).hold(list(100, "ann", "bob"));
    away.thinksFor = 1_000;
    await pass(100); // connected
    const saving = over(add("cy"));
    await pass(500);
    away.lag = 800; // it takes its time to come back
    away.cut();
    await saving;
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("goes on without a relay that is down, and never sends it the change", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    const away = world.relay(ALSO_OWN);
    away.mood = "down";
    await pass(60_000);
    const { ms, value } = await over(add("cy"));
    expect(value?.tags).toEqual([["p", "ann"], ["p", "cy"]]);
    expect(ms).toBeLessThan(2_500);

    // It may be back with something the change never saw.
    away.mood = "well";
    await pass(600_000);
    expect(away.received).toEqual([]);
  });

  it("goes on without a relay that is silent, after a while, and does not write to it", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    world.relay(ALSO_OWN).mood = "silent";
    const { ms, value } = await over(add("cy"));
    expect(value).toBeDefined();
    expect(ms).toBeGreaterThan(5_000);
    expect(ms).toBeLessThan(8_000);
    expect(world.relay(ALSO_OWN).received).toEqual([]);
  });

  it("does not wait for a relay that refuses the question", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    world.relay(ALSO_OWN).closesRequests = "blocked: members only";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ms } = await over(add("cy"));
    expect(ms).toBeLessThan(1_000);
    expect(world.relay(ALSO_OWN).received).toEqual([]);
  });

  it("signs in to a relay that wants that first, also when it is new to the app", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    const inbox = world.relay(ELSEWHERE).hold(list(100, "ann", "bob"));
    inbox.wantsSignIn = true;
    await over(add("cy", { alsoOn: [ELSEWHERE] }));
    expect(asked.map((event) => event.kind)).toEqual([SIGN_IN, MUTES]);
    for (const url of [OWN, ELSEWHERE]) expect(namesOn(url)).toEqual(["ann", "bob", "cy"]);
  });

  it("does not take a relay that keeps the list back for an empty one", async () => {
    world.relay(ELSEWHERE).hold(list(100, "ann")).wantsSignIn = true;
    h.signer = {
      signEvent: async (event) => {
        if (event.kind === SIGN_IN) throw new Error("declined");
        asked.push(event);
        return me.sign(event);
      },
    };
    const { error } = await over(add("cy", { alsoOn: [ELSEWHERE] }));
    expect(error?.message).toContain("No answer from elsewhere.example");
    expect(asked).toEqual([]);
  });

  it("needs an answer from one of the person's own relays, if the list says so", async () => {
    world.relay(APP_RELAY).hold(list(200, "ann"));
    world.relay(OWN).mood = "silent";
    world.relay(ALSO_OWN).mood = "down";
    const { error } = await over(add("cy"));
    expect(error?.message).toBe("None of your own relays answered. Try again in a moment, or check Settings → Relays.");
    expect(error?.later).toBe(true);
    expect((await over(add("cy", { needsOwnRelay: false }))).value).toBeDefined();
  });

  it("starts over when the person's relays change while it waits", async () => {
    world.relay(OWN).hold(list(200, "ann"));
    world.relay(ALSO_OWN).mood = "silent";
    world.relay(ELSEWHERE).hold(list(100, "ann", "bob"));
    const saving = over(add("cy"));
    await pass(1_000);
    useRelays([ELSEWHERE], 200);
    expect((await saving).ms).toBeLessThan(2_000);
    expect(namesOn(ELSEWHERE)).toEqual(["ann", "bob", "cy"]);
    expect(asked).toHaveLength(1);
  });

  it("works with a relay that ends every question right after its answer", async () => {
    world.relay(OWN).hold(list(200, "ann")).endsRequests = "closed: that was all";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { value, ms } = await over(add("cy"));
    expect(value).toBeDefined();
    expect(ms).toBeLessThan(1_000);
    expect(namesOn(OWN)).toEqual(["ann", "cy"]);
  });

  it("says that no relay answered", async () => {
    for (const url of [APP_RELAY, OWN, ALSO_OWN]) world.relay(url).mood = "down";
    const { error } = await over(add("cy", { needsOwnRelay: false }));
    expect(error).toBeInstanceOf(ListNotSaved);
    expect(error?.message).toBe("No relay answered. Try again in a moment.");
  });

  it("does not wait for other relays the app writes to, but counts what they have", async () => {
    const [other, silent, empty] = ["wss://other.example", "wss://quiet.example", "wss://empty.example"];
    world.relay(silent).mood = "silent";
    world.relay(OWN).hold(list(200, "ann"));
    world.relay(other).hold(list(100, "ann", "bob"));
    for (const url of [other, silent, empty]) relayManager.connect(url);
    await pass(1_000);
    const { ms } = await over(add("cy"));
    await pass(1_000);
    expect(ms).toBeLessThan(1_000);
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
    // Only in place of an older copy.
    expect(namesOn(other)).toEqual(["ann", "bob", "cy"]);
    for (const url of [silent, empty]) expect(world.relay(url).received).toEqual([]);
  });

  it("reads for others too", async () => {
    const newest = list(100, "ann", "bob");
    world.relay(OWN).hold(list(200, "ann"));
    world.relay(ALSO_OWN).hold(newest);
    expect((await over(readOwnList({ pubkey: me.pubkey, kind: MUTES }))).value).toEqual(newest);
    expect((await over(readOwnList({ pubkey: me.pubkey, kind: FOLLOWS }))).value).toBeNull();
  });
});

describe("a list that was not found", () => {
  const FIRST = { change: vi.fn(adding("cy")) };
  beforeEach(() => FIRST.change.mockClear());

  it("is a new one when every relay has said so", async () => {
    await over(add("cy", FIRST));
    expect(FIRST.change).toHaveBeenCalledWith(null, { missing: [], extraAnswered: false });
    expect(namesOn(OWN)).toEqual(["cy"]);
  });

  it.each([
    ["a list that needs one of their own relays", true],
    ["any other list", false],
  ])("is unknown while a relay is silent: %s", async (_name, needsOwnRelay) => {
    world.relay(ALSO_OWN).mood = "silent";
    const { error } = await over(add("cy", { ...FIRST, needsOwnRelay }));
    expect(error?.message).toBe("No answer from also-own.example. Try again later, or turn it off in Settings.");
    expect(error?.later).toBe(true);
    expect(FIRST.change).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
  });

  it("is unknown while a relay cannot be reached, unless another place says there is none", async () => {
    world.relay(ALSO_OWN).mood = "down";
    const follow = { ...FIRST, kind: FOLLOWS };
    expect((await over(add("cy", follow))).error?.message).toContain("No answer from also-own.example.");
    const { value } = await over(add("cy", { ...follow, extraRelays: [INDEXER] }));
    expect(value?.tags).toEqual([["p", "cy"]]);
    expect(FIRST.change).toHaveBeenCalledWith(null, {
      missing: [{ url: ALSO_OWN, unreachable: true }],
      extraAnswered: true,
    });
    // Further relays where the list lives tell as much.
    expect((await over(add("cy", FIRST))).error?.later).toBe(true);
    expect((await over(add("cy", { ...FIRST, alsoOn: ["wss://nos.lol"] }))).value).toBeDefined();
  });

  it("stays a new one while the person thinks about signing it", async () => {
    world.relay(ALSO_OWN).mood = "down";
    const signer = slowSigner();
    const saving = over(add("cy", { kind: FOLLOWS, extraRelays: [INDEXER] }));
    await pass(20_000);
    signer.sign();
    expect((await saving).value).toBeDefined();
  });

  it.each(["silent", "hanging"] as const)("is unknown while a relay is %s, whatever another place says", async (mood) => {
    world.relay(ALSO_OWN).mood = mood;
    const { error } = await over(add("cy", { ...FIRST, kind: FOLLOWS, extraRelays: [INDEXER] }));
    expect(error?.message).toContain("No answer from also-own.example.");
  });

  it("is a new one once connecting to that relay has failed, however long that took", async () => {
    world.relay(ALSO_OWN).mood = "hanging";
    await pass(30_000);
    expect((await over(add("cy", { kind: FOLLOWS, extraRelays: [INDEXER] }))).value).toBeDefined();
    expect(namesOn(OWN, FOLLOWS)).toEqual(["cy"]);
  });

  it("names a few relays and counts the rest", async () => {
    const more = ["wss://a.example", "wss://b.example", "wss://c.example", "wss://d.example"];
    for (const url of more) world.relay(url).mood = "silent";
    useRelays([OWN, ...more], 200);
    expect((await over(add("cy"))).error?.message).toBe(
      "No answer from a.example, b.example and 2 more. Try again later, or turn them off in Settings.",
    );
  });
});

describe("extra relays", () => {
  const extra = { kind: FOLLOWS, extraRelays: [INDEXER] };

  it("count when they have a copy, and are not written to", async () => {
    world.relay(OWN).hold(made(FOLLOWS, 200, ["ann"]));
    world.relay(INDEXER).hold(made(FOLLOWS, 100, ["ann", "bob"]));
    await over(add("cy", extra));
    await pass(5_000);
    expect(namesOn(OWN, FOLLOWS)).toEqual(["ann", "bob", "cy"]);
    expect(world.relay(INDEXER).received).toEqual([]);
  });

  it("are not asked for a kind they do not serve", async () => {
    await over(add("cy", { extraRelays: [INDEXER] }));
    expect(world.relay(INDEXER).dials).toBe(0);
  });
});

describe("the copy kept on this computer", () => {
  const keep = (event: NostrEvent) => over(saveUserState(`own_list:${MUTES}`, event));

  it("counts when it is newer than what the relays have", async () => {
    await keep(list(100, "ann", "bob"));
    for (const url of [OWN, ALSO_OWN, APP_RELAY]) world.relay(url).hold(list(200, "ann"));
    await over(add("cy"));
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("is looked up for every change: another tab may have saved", async () => {
    await over(add("ann"));
    await keep(list(-5, "ann", "bob"));
    await over(add("cy"));
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("does not replace the relays' answers", async () => {
    await keep(list(100, "ann"));
    for (const url of [OWN, ALSO_OWN]) world.relay(url).mood = "silent";
    expect((await over(add("cy"))).error?.message).toContain("None of your own relays answered.");
    world.relay(APP_RELAY).mood = "silent";
    expect((await over(add("cy", { needsOwnRelay: false }))).error?.message).toContain("No relay answered.");
    expect(asked).toEqual([]);
  });
});

describe("saving", () => {
  it("counts once one of the person's own relays took it, and reaches nobody if none did", async () => {
    for (const url of [OWN, ALSO_OWN]) world.relay(url).refuses = "blocked: not today";
    const { error } = await over(add("cy"));
    expect(error?.message).toBe("None of your own relays took the change. Try again in a moment.");
    expect(error?.later).toBe(false);
    await pass(600_000);
    expect(world.relay(APP_RELAY).received).toEqual([]);

    world.relay(ALSO_OWN).refuses = null;
    expect((await over(add("cy"))).value).toBeDefined();
    await pass(1_000);
    expect(namesOn(APP_RELAY)).toEqual(["cy"]);
  });

  it("counts any relay's OK for a list that does not need one of their own", async () => {
    for (const url of [OWN, ALSO_OWN]) world.relay(url).refuses = "blocked: not today";
    expect((await over(add("cy", { needsOwnRelay: false }))).value).toBeDefined();
    world.relay(APP_RELAY).refuses = "blocked: not today";
    expect((await over(add("dee", { needsOwnRelay: false }))).error?.message).toBe(
      "No relay took the change. Try again in a moment.",
    );
  });

  it("counts any relay's OK for somebody without relays of their own", async () => {
    useRelays([], 200);
    world.relay("wss://nos.lol").refuses = "blocked: not today";
    expect((await over(add("cy"))).value).toBeDefined();
    expect(namesOn(APP_RELAY)).toEqual(["cy"]);
  });

  it("counts when a relay sends the change back and its OK never comes", async () => {
    for (const url of [OWN, ALSO_OWN]) world.relay(url).confirms = false;
    const { value, ms } = await over(add("cy"));
    expect(value).toBeDefined();
    expect(ms).toBeLessThan(1_000);
  });

  it("tries again when a relay is busy", async () => {
    for (const url of [OWN, ALSO_OWN]) world.relay(url).busyFor = 1;
    expect((await over(add("cy"))).value).toBeDefined();
    await pass(5_000);
    expect(namesOn(OWN)).toEqual(["cy"]);
    expect(namesOn(ALSO_OWN)).toEqual(["cy"]);
  });

  it("dates the change after the copy it replaces", async () => {
    // Another device's clock is ahead.
    const ahead = list(-600, "ann");
    world.relay(OWN).hold(ahead);
    expect((await over(add("cy"))).value?.created_at).toBe(ahead.created_at + 1);
  });

  it("replaces a copy from the far future where that was taken, and only there", async () => {
    // An app with a wrong clock. Most relays refuse such dates, this one does not.
    const future = list(-86_400, "ann");
    world.relay(OWN).hold(future);
    for (const url of [APP_RELAY, ALSO_OWN]) {
      world.relay(url).hold(list(200)).refuses = "invalid: created_at is too far in the future";
    }
    expect((await over(add("cy"))).value?.created_at).toBe(future.created_at + 1);
    expect(namesOn(OWN)).toEqual(["ann", "cy"]);
    world.relay(OWN).refuses = "blocked: not on the list";
    expect((await over(add("dee"))).error?.message).toBe("None of your own relays took the change. Try again in a moment.");
  });

  it("publishes nothing when the list reads that way already", async () => {
    const same = list(100, "cy");
    world.relay(OWN).hold(same);
    expect((await over(add("cy"))).value).toEqual(same);
    expect((await over(add("cy", { change: () => null }))).value).toEqual(same);
    expect((await over(add("cy", { kind: FOLLOWS, change: () => ({ tags: [], content: "" }) }))).value).toBeNull();
    expect(asked).toEqual([]);
  });

  it("shows the newest copy, whether the change was saved or not", async () => {
    const theirs = list(100, "ann");
    world.relay(OWN).hold(theirs);
    const adopt = vi.fn();
    const { value } = await over(add("cy", { adopt }));
    expect(adopt.mock.calls).toEqual([[value]]);
    for (const url of [OWN, ALSO_OWN]) world.relay(url).refuses = "blocked: not today";
    await over(add("dee", { adopt }));
    expect(adopt.mock.calls).toEqual([[value], [value]]);
  });

  it("makes two quick changes one after the other", async () => {
    world.relay(OWN).hold(list(100, "ann"));
    await Promise.all([over(add("bob")), over(add("cy"))]);
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("goes on after a change that failed, and does not hold up another list", async () => {
    const stuck = add("ann", { change: () => new Promise(() => {}) });
    void stuck.catch(() => {});
    await over(add("bob", { kind: FOLLOWS }));
    expect(namesOn(OWN, FOLLOWS)).toEqual(["bob"]);

    const failing = over(add("ann", { kind: 10001, change: () => Promise.reject(new Error("cannot be read")) }));
    const next = over(add("bob", { kind: 10001 }));
    expect((await failing).error?.message).toBe("cannot be read");
    expect((await next).value).toBeDefined();
  });
});

describe("when something happens while the signer is busy", () => {
  beforeEach(() => {
    signIn(me, [OWN]);
    world.relay(OWN).hold(list(100, "ann"));
  });

  it("sends what is signed when the connection was lost and nothing else has changed", async () => {
    const signer = slowSigner();
    const saving = over(add("cy"));
    await pass(30_000);
    world.relay(OWN).cut();
    signer.sign();
    expect((await saving).value).toBeDefined();
    expect(asked).toHaveLength(1);
    expect(namesOn(OWN)).toEqual(["ann", "cy"]);
  });

  it.each([
    ["on the same connection", false],
    ["while the connection was lost", true],
  ])("makes the change again when another device has saved %s", async (_name, isCut) => {
    const signer = slowSigner();
    const saving = over(add("cy"));
    await pass(30_000);
    if (isCut) world.relay(OWN).cut();
    // Connected again is not enough, it has to answer again.
    if (isCut) world.relay(OWN).thinksFor = 2_000;
    // Older than the change that is being signed: the relay would take that.
    world.relay(OWN).hold(list(60, "ann", "bob"));
    if (!isCut) await pass(1_000);
    signer.sign();
    await pass(4_000);
    expect(world.relay(OWN).received).toEqual([]);
    signer.sign();
    expect((await saving).value).toBeDefined();
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("asks a relay again that has ended the question meanwhile", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const signer = slowSigner();
    const saving = over(add("cy"));
    await pass(30_000);
    world.relay(OWN).endRequests("closed: idle for too long");
    world.relay(OWN).hold(list(60, "ann", "bob"));
    signer.sign();
    await pass(1_000);
    expect(world.relay(OWN).received).toEqual([]);
    signer.sign();
    expect((await saving).value).toBeDefined();
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("is dated from before the relays were read: by the date another device knows what it has seen", async () => {
    const began = now();
    world.relay(OWN).thinksFor = 3_000;
    const signer = slowSigner();
    const saving = over(add("cy"));
    await pass(60_000);
    signer.sign();
    expect((await saving).value?.created_at).toBe(began);
    expect(namesOn(OWN)).toEqual(["ann", "cy"]);
  });

  it("dials a relay again that was lost, also one that was slow to come at first", async () => {
    signIn(me, [OWN, ALSO_OWN]);
    leave();
    signIn(me, [OWN]);
    world.relay(ALSO_OWN).mood = "down";
    useRelays([OWN, ALSO_OWN], 200);
    const signer = slowSigner();
    const saving = over(add("cy"));
    await pass(1_500);
    world.relay(ALSO_OWN).mood = "well";
    await pass(30_000);
    expect(asked).toHaveLength(1);
    world.relay(ALSO_OWN).cut();
    world.relay(ALSO_OWN).hold(list(60, "ann", "bob"));
    signer.sign();
    await pass(3_000);
    expect(asked).toHaveLength(2);
    signer.sign();
    await saving;
    await pass(1_000);
    for (const url of [OWN, ALSO_OWN]) expect(namesOn(url)).toEqual(["ann", "bob", "cy"]);
  });

  it("does not trust a connection that is closing", async () => {
    const signer = slowSigner();
    const saving = over(add("cy"));
    await pass(30_000);
    world.relay(OWN).closing();
    world.relay(OWN).hold(list(60, "ann", "bob"));
    signer.sign();
    await pass(1_000);
    world.relay(OWN).cut();
    await pass(3_000);
    expect(world.relay(OWN).received).toEqual([]);
    signer.sign();
    await saving;
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("sends nothing later when the relay does not come back in time", async () => {
    const signer = slowSigner();
    const saving = over(add("cy"));
    await pass(30_000);
    world.relay(OWN).mood = "down";
    world.relay(OWN).cut();
    signer.sign();
    const { error } = await saving;
    expect(error?.message).toContain("None of your own relays answered.");
    expect(error?.later).toBe(false);
    world.relay(OWN).mood = "well";
    await pass(600_000);
    for (const url of [OWN, APP_RELAY]) expect(world.relay(url).received).toEqual([]);
  });

  it("reads again when the person's relays have changed", async () => {
    const signer = slowSigner();
    const saving = over(add("cy"));
    await pass(30_000);
    world.relay(ALSO_OWN).hold(list(60, "ann", "bob"));
    useRelays([ALSO_OWN], 200);
    signer.sign();
    await pass(3_000);
    signer.sign();
    await saving;
    expect(namesOn(ALSO_OWN)).toEqual(["ann", "bob", "cy"]);
    // Still connected here, and it has an older copy. What was signed first
    // went nowhere.
    await pass(1_000);
    expect(world.relay(OWN).received).toEqual([world.relay(ALSO_OWN).copy(MUTES)]);
  });

  it("does not ask the signer about a list that changed while the new one was made", async () => {
    let decrypted!: () => void;
    const change: ListChange["change"] = async (base, reading) => {
      await new Promise<void>((resolve) => (decrypted = resolve));
      return adding("cy")(base, reading);
    };
    const saving = over(add("cy", { change }));
    await pass(1_000);
    world.relay(OWN).hold(list(60, "ann", "bob"));
    await pass(1_000);
    decrypted();
    await pass(1_000);
    decrypted();
    await saving;
    expect(asked).toHaveLength(1);
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
  });

  it("gives up when the list keeps changing", async () => {
    let n = 0;
    h.signer = {
      signEvent: async (event) => {
        asked.push(event);
        world.relay(OWN).hold(list(-(++n) * 2, "ann", `other ${n}`));
        await pass(100);
        return me.sign(event);
      },
    };
    const { error } = await over(add("cy"));
    expect(error?.message).toBe("The list keeps changing on another device. Try again.");
    expect(asked).toHaveLength(3);
  });
});

describe("when something happens while the change is on its way", () => {
  beforeEach(() => {
    signIn(me, [OWN]);
    world.relay(OWN).hold(list(100, "ann"));
  });

  it("sends it again when the connection was lost before the relay had it", async () => {
    // One that never answered, and is sent nothing.
    world.relay(ALSO_OWN).mood = "silent";
    useRelays([OWN, ALSO_OWN], 200);
    world.relay(OWN).onEvent = () => {
      world.relay(OWN).onEvent = null;
      world.relay(OWN).cut();
    };
    const { value, ms } = await over(add("cy"));
    expect(value).toBeDefined();
    expect(asked).toHaveLength(1);
    expect(namesOn(OWN)).toEqual(["ann", "cy"]);
    // Right after the reading, which has waited for the silent one.
    expect(ms).toBeLessThan(9_000);
    expect(world.relay(ALSO_OWN).received).toEqual([]);
  });

  it("does not reach a relay later that was lost meanwhile", async () => {
    world.relay(OWN).lag = 1_000;
    const saving = over(add("cy"));
    await pass(1_500);
    expect(world.relay(OWN).received).toHaveLength(1);
    world.relay(APP_RELAY).cut();
    expect((await saving).value).toBeDefined();
    await pass(60_000);
    expect(world.relay(APP_RELAY).dials).toBeGreaterThan(1);
    expect(world.relay(APP_RELAY).received).toEqual([]);
  });

  it("makes it again when a busy relay gets a newer copy before it is asked again", async () => {
    world.relay(OWN).busyFor = 1;
    const saving = over(add("cy"));
    await pass(500);
    expect(world.relay(OWN).received).toHaveLength(1);
    world.relay(OWN).hold(list(60, "ann", "bob"));
    await saving;
    await pass(10_000);
    expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
    expect(world.relay(OWN).received).toHaveLength(2);
  });

  it("does not send it to a busy relay any more once the person was told that it failed", async () => {
    const own = world.relay(OWN);
    own.busyFor = 9;
    // The last answer comes when the time is almost up.
    const { error } = await over(add("cy"));
    expect(error?.message).toContain("None of your own relays took the change.");
    const { length } = own.received;
    await pass(60_000);
    expect(own.received).toHaveLength(length);
  });

  describe("and a relay wants a sign-in before it takes it", () => {
    let signIn: () => void;
    const receivedOn = (url: string) => world.relay(url).received.map((event) => event.tags.map(([, name]) => name).join());
    beforeEach(() => {
      signIn = () => {};
      h.signer = {
        signEvent: (event) =>
          event.kind === SIGN_IN
            ? new Promise((resolve) => (signIn = () => resolve(me.sign(event))))
            : Promise.resolve(me.sign(event)),
      };
    });

    it("sends it again once they have signed in", async () => {
      world.relay(OWN).wantsSignInToWrite = true;
      const saving = over(add("cy"));
      await pass(3_000);
      signIn();
      expect((await saving).value).toBeDefined();
      expect(receivedOn(OWN)).toEqual(["ann,cy", "ann,cy"]);
    });

    it("sends nothing any more when they do that after it has failed", async () => {
      world.relay(OWN).wantsSignInToWrite = true;
      expect((await over(add("cy"))).error?.message).toContain("None of your own relays took the change.");
      signIn();
      await pass(60_000);
      expect(receivedOn(OWN)).toEqual(["ann,cy"]);
    });

    it("nor to another relay long after the change was saved", async () => {
      world.relay(APP_RELAY).wantsSignInToWrite = true;
      expect((await over(add("cy"))).value).toBeDefined();
      await pass(30_000);
      signIn();
      await pass(60_000);
      expect(receivedOn(APP_RELAY)).toEqual(["ann,cy"]);
    });

    // At four moments: the app looks at its connections only now and then.
    it.each([0, 60, 120, 180])("nor what was signed before another device has saved something (%i)", async (more) => {
      world.relay(OWN).wantsSignInToWrite = true;
      const saving = over(add("cy"));
      await pass(3_000 + more);
      world.relay(OWN).hold(list(60, "ann", "bob"));
      await pass(40);
      signIn();
      expect((await saving).value).toBeDefined();
      await pass(60_000);
      // With the same date as the one that followed it, either could win.
      expect(receivedOn(OWN).filter((names) => names === "ann,cy")).toHaveLength(1);
      expect(namesOn(OWN)).toEqual(["ann", "bob", "cy"]);
    });
  });

  it("goes to a busy relay later, but only while no newer copy is known", async () => {
    world.relay(APP_RELAY).busyFor = 1;
    await over(add("bob"));
    await pass(10_000);
    expect(namesOn(APP_RELAY)).toEqual(["ann", "bob"]);

    world.relay(APP_RELAY).received.length = 0;
    world.relay(APP_RELAY).busyFor = 1;
    expect((await over(add("cy"))).value).toBeDefined();
    await pass(200);
    expect(world.relay(APP_RELAY).received).toHaveLength(1);
    world.relay(OWN).hold(list(-3, "ann", "bob", "cy", "dee"));
    await pass(10_000);
    expect(world.relay(APP_RELAY).received).toHaveLength(1);
  });
});

describe("the account", () => {
  const next = person();

  it("is checked again before the signer is asked", async () => {
    let decrypted!: () => void;
    const adopt = vi.fn();
    const change = async (base: NostrEvent | null, reading: Reading) => {
      await new Promise<void>((resolve) => (decrypted = resolve));
      return adding("cy")(base, reading);
    };
    world.relay(OWN).hold(list(100, "ann"));
    const saving = over(add("cy", { change, adopt }));
    await pass(1_000);
    leave();
    signIn(next, ["wss://next.example"]);
    decrypted();
    const { error } = await saving;
    expect(error?.message).toBe("Another account is signed in now.");
    expect(error?.later).toBe(false);
    expect(asked).toEqual([]);
    expect(adopt).not.toHaveBeenCalled();
  });

  it("is checked between two waits of the change itself", async () => {
    const encrypt = vi.fn();
    const change = async () => {
      const content = await whileSignedIn(me.pubkey, pass(2_000).then(() => "opened"));
      encrypt();
      return { tags: [], content };
    };
    const saving = over(add("cy", { change }));
    await pass(1_000);
    leave();
    signIn(next, ["wss://next.example"]);
    expect((await saving).error?.message).toBe("Another account is signed in now.");
    expect(encrypt).not.toHaveBeenCalled();
  });

  it("does not leave a change waiting for the next account's signer", async () => {
    let done!: () => void;
    const first = over(add("ann", { change: () => new Promise((resolve) => (done = () => resolve(null))) }));
    const second = over(add("bob"));
    await pass(1_000);
    leave();
    signIn(next, ["wss://next.example"]);
    done();
    for (const saving of [first, second]) expect((await saving).error?.message).toBe("Another account is signed in now.");
    expect(asked).toEqual([]);
  });

  it("dials none of its relays once it was left", async () => {
    world.relay(ALSO_OWN).mood = "silent";
    const saving = over(add("cy"));
    await pass(1_000);
    leave();
    const { dials } = world.relay(OWN);
    await saving;
    await pass(60_000);
    expect(world.relay(OWN).dials).toBe(dials);
  });

  it("must be the one the signer answers for", async () => {
    h.signer = { signEvent: async (event) => next.sign(event) };
    expect((await over(add("cy"))).error?.message).toBe("Your signer answered for another account.");
    h.signer = { signEvent: () => Promise.reject(new Error("rejected")) };
    const { error } = await over(add("cy"));
    expect(error?.message).toBe("Your signer did not sign the change.");
    expect(error?.later).toBe(false);
    await pass(60_000);
    for (const url of [OWN, ALSO_OWN, APP_RELAY]) expect(world.relay(url).received).toEqual([]);
  });

  it.each<[string, (event: UnsignedEvent) => NostrEvent]>([
    ["other tags", (event) => me.sign({ ...event, tags: [["p", "bob"]] })],
    ["other text", (event) => me.sign({ ...event, content: "?" })],
    ["another kind", (event) => me.sign({ ...event, kind: FOLLOWS })],
    ["a date before the last copy", (event) => me.sign({ ...event, created_at: now() - 300 })],
    ["a signature that is none", (event) => ({ ...me.sign(event), sig: "0".repeat(128) })],
  ])("gets nothing published that the signer sends back with %s", async (_name, answer) => {
    world.relay(OWN).hold(list(200, "ann"));
    h.signer = { signEvent: async (event) => answer(event) };
    expect((await over(add("cy"))).error?.message).toBe("Your signer signed something else than this change.");
    await pass(60_000);
    for (const url of [OWN, ALSO_OWN, APP_RELAY]) expect(world.relay(url).received).toEqual([]);
  });
});

describe("relays the person has turned off", () => {
  it("are neither asked nor written to", async () => {
    store.dispatch(setDisabledRelays([ALSO_OWN]));
    relayManager.disconnect(ALSO_OWN);
    const { dials } = world.relay(ALSO_OWN);
    expect((await over(add("cy"))).value).toBeDefined();
    expect(world.relay(ALSO_OWN).dials).toBe(dials);
  });

  it("are named to a change that nobody has clicked for, and to no other", async () => {
    store.dispatch(setDisabledRelays([ALSO_OWN]));
    world.relay(OWN).hold(list(200, "ann"));
    const missing = async (options: Partial<ListChange>) => {
      const change = vi.fn((_base: NostrEvent | null, _reading: Reading) => null);
      await over(add("cy", { change, ...options }));
      return change.mock.calls[0][1].missing;
    };
    expect(await missing({})).toEqual([]);
    expect(await missing({ isAutomatic: true })).toEqual([{ url: ALSO_OWN, unreachable: false }]);
  });

  it("leave a list alone that needs one of them", async () => {
    store.dispatch(setDisabledRelays([OWN, ALSO_OWN]));
    const { error } = await over(add("cy"));
    expect(error?.message).toBe("All of your own relays are turned off in Settings → Relays.");
    expect(error?.later).toBe(false);
    expect((await over(add("cy", { needsOwnRelay: false }))).value).toBeDefined();

    store.dispatch(setDisabledRelays([OWN, ALSO_OWN, APP_RELAY]));
    relayManager.disconnect(APP_RELAY);
    expect((await over(add("cy", { needsOwnRelay: false }))).error?.message).toBe(
      "All of your relays are turned off in Settings → Relays.",
    );
  });

  describe("and a list that can be changed without them", () => {
    const mute = (name: string, options: Partial<ListChange> = {}) =>
      over(add(name, { protectsPerson: true, ...options }));

    it("is changed on the app relay alone when all of them are off", async () => {
      store.dispatch(setDisabledRelays([OWN, ALSO_OWN]));
      world.relay(APP_RELAY).hold(list(200, "ann"));
      expect((await mute("cy")).value).toBeDefined();
      expect(namesOn(APP_RELAY)).toEqual(["ann", "cy"]);
      for (const url of [OWN, ALSO_OWN]) expect(world.relay(url).received).toEqual([]);
    });

    it("is told that nobody has asked them", async () => {
      store.dispatch(setDisabledRelays([OWN, ALSO_OWN]));
      const change = vi.fn(adding("cy"));
      await mute("cy", { change });
      const missing = [OWN, ALSO_OWN].map((url) => ({ url, unreachable: false }));
      expect(change).toHaveBeenCalledWith(null, { missing, extraAnswered: false });
    });

    it("is not started over when the app relay is silent", async () => {
      store.dispatch(setDisabledRelays([OWN, ALSO_OWN]));
      world.relay(APP_RELAY).mood = "silent";
      const { error } = await mute("cy");
      expect(error?.message).toBe("No relay answered. Try again in a moment.");
      expect(error?.later).toBe(true);
      expect(asked).toEqual([]);
    });

    it("still needs one of them that is on, to answer and to take it", async () => {
      store.dispatch(setDisabledRelays([OWN]));
      world.relay(ALSO_OWN).refuses = "blocked: not on the list";
      expect((await mute("cy")).error?.message).toBe("None of your own relays took the change. Try again in a moment.");
      world.relay(ALSO_OWN).mood = "silent";
      expect((await mute("cy")).error?.message).toContain("None of your own relays answered.");
      expect(world.relay(APP_RELAY).received).toEqual([]);
    });
  });
});
