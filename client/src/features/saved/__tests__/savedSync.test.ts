/**
 * Changing the saved list against relays that lag, fail, keep silent or lie:
 * what was not read is unknown and nothing is published over it, and what
 * other clients put on the list stays as it is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateSecretKey } from "nostr-tools/pure";

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/constants", async () => (await import("./fakeRelays")).constantsModule);
vi.mock("@/lib/nostr/relayManager", async () => (await import("./fakeRelays")).relayManagerModule);
vi.mock("@/lib/nostr/publish", async () => (await import("./fakeRelays")).publishModule);
vi.mock("@/lib/nostr/nip44", async () => (await import("./fakeRelays")).nip44Module);
vi.mock("@/lib/db/userStateStore", async () => (await import("./fakeRelays")).userStateModule);

import { store } from "@/store";
import { login, logout, setRelayList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import type { RelayMode } from "@/types/relay";
import { APP, BOOT, INDEXER, fake, makeList, privateTagsOf, resetFake, saveElsewhere, seal } from "./fakeRelays";
import { changeList, openList, readList, type ListSession } from "../savedSync";

const OWN = "wss://own.test";
const OWN2 = "wss://own2.test";
const id = (n: number) => n.toString(16).padStart(64, "0");
const note = (n: number) => `e:${id(n)}`;
const KEPT = "own_list:10003";

let signedIn = true;
let session: ListSession;
const newSession = (): ListSession => ({ pubkey: fake.pubkey, isCurrent: () => signedIn, newest: null, opened: null });

function relayList(...entries: (string | [string, RelayMode])[]) {
  store.dispatch(
    setRelayList({
      entries: entries.map((e) => (typeof e === "string" ? { url: e, mode: "read+write" } : { url: e[0], mode: e[1] })),
      createdAt: 1,
    }),
  );
}

/** The only list published, as its two halves. */
function published() {
  expect(fake.published).toHaveLength(1);
  const { event, to } = fake.published[0];
  return { event, to, publicTags: event.tags, privateTags: privateTagsOf(event) };
}

/** `run` fails with a message for the person, and nothing was published. */
async function refuses(run: Promise<unknown>, message: string | RegExp) {
  await expect(run).rejects.toThrow(message);
  await expect(run).rejects.toMatchObject({ name: "SavedListError" });
  expect(fake.published).toEqual([]);
}

/** The same for a failure that is only known when the time is up. */
async function refusesInTime(run: () => Promise<unknown>, message: string | RegExp) {
  vi.useFakeTimers();
  const outcome = refuses(run(), message);
  await vi.advanceTimersByTimeAsync(6_000);
  await outcome;
}

/** Signed in, and login has not found the person's relay list yet. */
function signIn() {
  store.dispatch(logout());
  store.dispatch(login({ pubkey: fake.pubkey, signerType: "nip07" }));
}

beforeEach(() => {
  resetFake();
  signedIn = true;
  session = newSession();
  signIn();
  store.dispatch(setDisabledRelays([]));
  relayList(OWN, OWN2);
});

afterEach(() => {
  vi.useRealTimers();
  expect(fake.open.size).toBe(0); // no request is left open
});

describe("saving and removing", () => {
  it("starts a list for a person who has none, with the item in the encrypted half only", async () => {
    await changeList(session, note(1), true);
    const { event, to, publicTags, privateTags } = published();
    expect(event).toMatchObject({ kind: 10003, pubkey: fake.pubkey });
    expect(publicTags).toEqual([]);
    expect(privateTags).toEqual([["e", id(1)]]);
    expect(event.content).not.toContain(id(1));
    expect(to).toEqual([APP, OWN, OWN2].sort());
  });

  it("keeps other clients' items and tags it does not know, in both halves and in their place", async () => {
    const publicTags = [["title", "Mine"], ["e", id(2), "wss://r.test"], ["t", "nostr"]];
    const privateTags = [["r", "https://example.com", "x"], ["e", "not-an-id"], ["a", `30023:${id(9)}:essay`], []];
    fake.relays[OWN] = { list: makeList(privateTags, { publicTags }) };
    const list = await changeList(session, note(1), true);
    expect(published()).toMatchObject({ publicTags, privateTags: [...privateTags, ["e", id(1)]] });
    expect(list).toEqual({ publicTags, privateTags: [...privateTags, ["e", id(1)]] });
  });

  it("removes an item from both halves and leaves the rest alone", async () => {
    const list = makeList([["e", id(1)], ["t", "a"]], { publicTags: [["e", id(1), "wss://r.test"], ["e", id(2)]] });
    fake.relays[OWN] = { list };
    await changeList(session, note(1), false);
    expect(published()).toMatchObject({ publicTags: [["e", id(2)]], privateTags: [["t", "a"]] });
  });

  it("can empty a list it has read", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    await changeList(session, note(1), false);
    expect(published().event).toMatchObject({ tags: [], content: "" });
  });

  it("publishes nothing when the list says so already", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { publicTags: [["e", id(2)]] }) };
    await changeList(session, note(1), true);
    await changeList(session, note(2), true);
    await changeList(session, note(3), false);
    expect(fake.published).toEqual([]);
    expect(fake.signs).toBe(0);
  });

  it("dates the change after the copy it replaces, when that one is a little ahead", async () => {
    const at = Math.floor(Date.now() / 1000) + 600;
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { at }) };
    await changeList(session, note(2), true);
    expect(published().event.created_at).toBe(at + 1);
  });
});

describe("the copy a change is made on", () => {
  it("is the newest one, whichever relay has it", async () => {
    fake.connected = ["wss://space.test"];
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { at: 100 }) };
    fake.relays[APP] = { list: makeList([["e", id(2)]], { at: 200 }) };
    fake.relays["wss://space.test"] = { list: makeList([["e", id(3)]], { at: 300 }) };
    await changeList(session, note(4), true);
    expect(published().privateTags).toEqual([["e", id(3)], ["e", id(4)]]);
    expect(published().to).not.toContain("wss://space.test");
  });

  it("is what the last change left, though the relays do not serve it yet, and is not decrypted again", async () => {
    const stale = makeList([["e", id(1)]]);
    fake.relays[OWN] = { list: stale };
    await changeList(session, note(2), true);
    fake.relays = { [OWN]: { list: stale } };
    await changeList(session, note(3), true);
    expect(privateTagsOf(fake.published[1].event)).toEqual([["e", id(1)], ["e", id(2)], ["e", id(3)]]);
    expect(fake.published[1].event.created_at).toBeGreaterThan(fake.published[0].event.created_at);
    expect(fake.decrypts).toBe(1);
  });

  it("is the one this computer kept, when that is newer than what the relays have", async () => {
    await changeList(session, note(1), true);
    expect(fake.rows.get(`${fake.pubkey}:${KEPT}`)).toEqual(fake.published[0].event);

    fake.relays = {};
    await changeList(newSession(), note(2), true);
    expect(privateTagsOf(fake.published[1].event)).toEqual([["e", id(1)], ["e", id(2)]]);
  });

  it("is never one that lacks the person's signature", async () => {
    const real = makeList([["e", id(1)]], { at: 100 });
    fake.relays[OWN] = { list: real };
    fake.relays[APP] = { list: { ...makeList([], { at: 200 }), tags: [["e", id(6)]] } };
    fake.relays[OWN2] = { list: makeList([], { at: 300, sk: generateSecretKey() }) };
    await changeList(session, note(2), true);
    expect(published()).toMatchObject({ publicTags: [], privateTags: [["e", id(1)], ["e", id(2)]] });
  });

  it("is the one another device saves while the signer is busy", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { at: 100 }) };
    const theirs = makeList([["e", id(1)], ["e", id(5)]], { at: 200 });
    fake.beforeSign = () => void (fake.signs === 1 && saveElsewhere(theirs));
    await changeList(session, note(2), true);
    expect(published().privateTags).toEqual([["e", id(1)], ["e", id(5)], ["e", id(2)]]);
  });

  it("is given up on when it never stands still", async () => {
    let at = 100;
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { at }) };
    fake.beforeSign = () => saveElsewhere(makeList([["e", id(1)]], { at: ++at }));
    await refuses(changeList(session, note(2), true), /keep changing on another device/);
  });
});

describe("a list that is not known", () => {
  it("stays as it is when no relay answers", async () => {
    for (const url of [APP, OWN, OWN2]) fake.relays[url] = { answers: false };
    await refusesInTime(() => changeList(session, note(1), true), "No relay answered.");
  });

  it("stays as it is when only the app relay answers", async () => {
    fake.relays[APP] = { list: makeList([["e", id(1)]]) };
    fake.relays[OWN] = { status: "error" };
    fake.relays[OWN2] = { answers: false };
    await refusesInTime(() => changeList(session, note(2), true), "None of your own relays answered.");
  });

  it("is not taken for empty while a relay it could be on keeps silent, and the relay is named", async () => {
    fake.relays[OWN2] = { answers: false };
    await refusesInTime(() => changeList(session, note(1), true), /may be on own2\.test, which did not answer/);
  });

  it("is not taken for empty when a relay is down, or closes the request", async () => {
    fake.relays[APP] = { refuses: true };
    fake.relays[OWN2] = { status: "disconnected" };
    await refusesInTime(() => changeList(session, note(1), true), /may be on app\.test, own2\.test, which/);
  });

  it("is waited for when a relay comes back in time", async () => {
    vi.useFakeTimers();
    fake.relays[OWN] = { status: "disconnected" };
    const run = changeList(session, note(1), true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fake.published).toEqual([]);
    fake.relays[OWN] = { list: makeList([["e", id(7)]]) };
    const [subId, sub] = [...fake.open][0];
    sub.onEvent(fake.relays[OWN].list!, OWN);
    sub.onEOSE?.(subId, OWN);
    await run;
    expect(published().privateTags).toEqual([["e", id(7)], ["e", id(1)]]);
  });

  it("stays as it is when the encrypted half cannot be opened", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    fake.refuses = "decrypt";
    await refuses(changeList(session, note(2), true), "Your signer did not open your saved items.");
    fake.refuses = null;
    await changeList(session, note(2), true); // the signer is asked again
    expect(published().privateTags).toEqual([["e", id(1)], ["e", id(2)]]);
  });

  it("stays as it is when the encrypted half is in another form", async () => {
    fake.relays[OWN] = { list: makeList([], { content: "c2VjcmV0?iv=aXY=" }) };
    await refuses(changeList(session, note(1), true), /in an older way/);
    expect(fake.decrypts).toBe(0);
    fake.relays[OWN] = { list: makeList([], { content: seal(`{"items":[]}`), at: 2_000 }) };
    await refuses(changeList(session, note(1), true), /in a form this app cannot read/);
  });

  it("stays as it is when it is dated in the future, and that copy is not kept", async () => {
    const at = Math.floor(Date.now() / 1000) + 3_600;
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { at }) };
    await refuses(changeList(session, note(2), true), /dated in the future/);
    expect(fake.rows.size).toBe(0);
  });
});

describe("the relays", () => {
  it.each([
    ["is down", { status: "error" }],
    ["closes the request", { refuses: true }],
  ] as const)("do not hold a change up when one %s and the list was found on another", async (_how, relay) => {
    vi.useFakeTimers();
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    fake.relays[OWN2] = relay;
    await changeList(session, note(2), true); // no timer had to run
    expect(published().to).toEqual([APP, OWN]);
  });

  it("are the default ones for a person who has listed none", async () => {
    relayList();
    await changeList(session, note(1), true);
    expect(fake.asked).toEqual([[APP, BOOT]]);
  });

  it("are the write relays, never an indexer", async () => {
    relayList(OWN, [OWN2, "read"], INDEXER);
    await changeList(session, note(1), true);
    expect(fake.asked).toEqual([[APP, OWN]]);
  });

  it("are not asked, waited for or written to when the person turned them off", async () => {
    store.dispatch(setDisabledRelays([OWN2]));
    fake.relays[OWN2] = { answers: false };
    await changeList(session, note(1), true);
    expect(fake.asked).toEqual([[APP, OWN]]);
    expect(published().to).toEqual([APP, OWN]);
  });

  it("do not make a list unknown to the app relay empty when all of the person's own are turned off", async () => {
    store.dispatch(setDisabledRelays([OWN, OWN2]));
    await refusesInTime(() => changeList(session, note(1), true), "None of your own relays answered.");
  });

  it.each([
    ["none", []],
    ["those of last time", [{ url: OWN2, mode: "read+write" as const }]],
  ])("are waited for until login has looked for them, with %s known", async (_which, entries) => {
    vi.useFakeTimers();
    signIn();
    store.dispatch(setRelayList({ entries, createdAt: 0 })); // as login loads it from this computer
    const run = changeList(session, note(1), true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.asked).toEqual([]);
    relayList(OWN);
    await run;
    expect(published().to).toEqual([APP, OWN]);
  });

  it("are asked again, without waiting for the old ones, when the person's list of them changes", async () => {
    vi.useFakeTimers();
    fake.relays = { [OWN]: { answers: false }, [OWN2]: { list: makeList([["e", id(1)]]) } };
    relayList(OWN);
    const run = changeList(session, note(2), true);
    await vi.advanceTimersByTimeAsync(1_000);
    relayList(OWN2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.asked).toEqual([[APP, OWN], [APP, OWN2]]);
    await run;
    expect(published()).toMatchObject({ to: [APP, OWN2], privateTags: [["e", id(1)], ["e", id(2)]] });
  });

  it("must still be the person's when the change is signed", async () => {
    relayList(OWN);
    fake.relays[OWN2] = { list: makeList([["e", id(1)]]) };
    fake.beforeSign = () => relayList(OWN, OWN2);
    await refuses(changeList(session, note(2), true), "Your relay list has just changed. Try again.");
    fake.beforeSign = null;
    await changeList(session, note(2), true);
    expect(published().privateTags).toEqual([["e", id(1)], ["e", id(2)]]);
  });

  it("leave the list alone when login does not find them", async () => {
    vi.useFakeTimers();
    signIn();
    const outcome = refuses(changeList(session, note(1), true), "Your relay list is still loading.");
    await vi.advanceTimersByTimeAsync(12_000);
    await outcome;
  });

  it("have to take the change, or it did not happen", async () => {
    const list = makeList([["e", id(1)]]);
    fake.relays = { [APP]: { accepts: false }, [OWN]: { list, accepts: false }, [OWN2]: { accepts: false } };
    await expect(changeList(session, note(2), true)).rejects.toThrow("No relay took the change.");
    expect(session.newest).toEqual(list);
    expect(fake.rows.get(`${fake.pubkey}:${KEPT}`)).toEqual(list);
  });
});

describe("the signer", () => {
  it.each(["sign", "encrypt"] as const)("can refuse to %s, and nothing changes", async (step) => {
    fake.refuses = step;
    await refuses(changeList(session, note(1), true), "Your signer did not sign the change.");
  });

  it("must answer for the account the list belongs to", async () => {
    fake.beforeSign = () => void (fake.sk = generateSecretKey());
    await refuses(changeList(session, note(1), true), "Your signer answered for another account.");
  });
});

describe("another account signs in meanwhile", () => {
  const leave = () => void (signedIn = false);

  it("ends the change while the relays are read", async () => {
    const run = changeList(session, note(1), true);
    leave();
    await refuses(run, "Another account is signed in now.");
  });

  it("ends it while the list is decrypted, whatever the other key makes of it", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    fake.beforeDecrypt = () => {
      leave();
      fake.refuses = "decrypt";
    };
    await refuses(changeList(session, note(2), true), "Another account is signed in now.");
  });

  it("ends it while the change is signed", async () => {
    fake.beforeSign = leave;
    await refuses(changeList(session, note(1), true), "Another account is signed in now.");
  });

  it("does not keep the copy that still comes in under the other account", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    fake.active = id(8);
    await readList(session);
    expect(fake.rows.size).toBe(0);
  });
});

describe("the size of a list", () => {
  const full = Array.from({ length: 400 }, (_, i) => ["e", id(i + 1)]);

  it("ends at 400 items: one more is refused, and none is dropped for it", async () => {
    fake.relays[OWN] = { list: makeList(full) };
    await refuses(changeList(session, note(999), true), /no room for more/);
    await changeList(session, note(1), false);
    expect(published().privateTags).toEqual(full.slice(1));
  });

  it("does not keep anything from being removed when another client went past it", async () => {
    fake.relays[OWN] = { list: makeList([...full, ["e", id(401)], ["e", id(402)]]) };
    await changeList(session, note(1), false);
    expect(published().privateTags).toHaveLength(401);
  });

  it("ends at what can be encrypted, counted in bytes", async () => {
    const long = Array.from({ length: 21 }, (_, i) => ["a", `30023:${id(9)}:${i}${"é".repeat(1_400)}`]);
    fake.relays[OWN] = { list: makeList(long) };
    await refuses(changeList(session, note(1), true), /no room for more/);
  });
});

describe("reading", () => {
  it("answers with the newest copy, opened, and publishes nothing", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { publicTags: [["e", id(2)]] }) };
    await readList(session);
    expect((await openList(session)).tags).toEqual({ publicTags: [["e", id(2)]], privateTags: [["e", id(1)]] });
    expect(fake.published).toEqual([]);
    expect(fake.signs).toBe(0);
  });

  it("opens a newer copy that arrives while the signer is busy with the older one", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { at: 100 }) };
    await readList(session);
    fake.beforeDecrypt = () => {
      if (fake.decrypts === 1) session.newest = makeList([["e", id(2)]], { at: 200 });
    };
    expect((await openList(session)).tags.privateTags).toEqual([["e", id(2)]]);
  });

  it("asks the signer once for two readers of one copy", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    await readList(session);
    await Promise.all([openList(session), openList(session)]);
    expect(fake.decrypts).toBe(1);
  });
});
