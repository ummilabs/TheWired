/**
 * Mute list writes against made-up relays (real signatures). The list is shared
 * with other clients, and to them a name missing from the newest copy is an
 * unblock: whatever they saved has to survive a mute made here, and nothing may
 * be published when the list could not be read.
 *
 * How any list is read and saved is in ownListRelays.test.ts, what a change does
 * before it is known where the lists live in relayListSearch.test.ts, and what
 * the login shows in keptOwnLists.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nip04, nip44 } from "nostr-tools";
import { listWorld, settled, type ListWorld, type TestSigner } from "@/__tests__/helpers/listWorld";
import { pass, person, type Person } from "@/__tests__/helpers/relayWorld";
import { getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { APP_RELAY, BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import { unfollowUser } from "@/lib/nostr/follow";
import { takeOwnList } from "@/lib/nostr/ownListStore";
import "@/lib/nostr/ownListWriters"; // loaded up front, so no test waits for the chunk
import { store } from "@/store";
import { setFollowList, setMuteList, type MuteEntry } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import type { NostrEvent } from "@/types/nostr";
import { adoptMuteList } from "../adoptMuteList";
import { blockAccount, setMuted } from "../setMuted";

const h = vi.hoisted(() => ({
  signer: null as TestSigner | null,
  /** The key of whoever is signed in, for what only they can open. */
  secret: new Uint8Array(32) as Uint8Array,
  /** Runs while the signer opens the encrypted half. */
  whileOpening: null as null | (() => void),
  /** The signer can decrypt. */
  opens: true,
  /** The signer can encrypt. */
  seals: true,
  /** How often it was asked to. */
  decrypted: 0,
  encrypted: 0,
}));

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSigner: () => h.signer,
  getSignerTimeoutMs: () => 600_000,
  takeRelayList: () => Promise.resolve(),
}));
vi.mock("@/lib/nostr/nip44", () => ({
  nip44Decrypt: async (from: string, cipher: string) => {
    h.decrypted++;
    h.whileOpening?.();
    if (!h.opens) throw new Error("no NIP-44 here");
    return nip44.decrypt(cipher, nip44.getConversationKey(h.secret, from));
  },
  nip44Encrypt: async (to: string, text: string) => {
    h.encrypted++;
    if (!h.seals) throw new Error("bunker: method not allowed");
    return nip44.encrypt(text, nip44.getConversationKey(h.secret, to));
  },
}));
vi.mock("@/lib/nostr/follow", async (original) => ({
  ...(await original<typeof import("@/lib/nostr/follow")>()),
  unfollowUser: vi.fn(async () => true),
}));

const hex = (c: string) => c.repeat(64);
const ANA = hex("a");
const BEN = hex("b");
const CAT = hex("c");
const OWN = "wss://own.example";
const [, DEFAULT] = BOOTSTRAP_RELAYS as [string, string];

/** Somebody without a relay list, unless a test gives them one. */
let w: ListWorld;

const ownKey = (who: Person) => nip44.getConversationKey(who.secret, who.pubkey);
const seal = (tags: unknown) => nip44.encrypt(JSON.stringify(tags), ownKey(w.me));
const open = (content: string): string[][] => JSON.parse(nip44.decrypt(content, ownKey(w.me)));

const muteList = (tags: string[][], content = "", created_at = 500, who = w.me) =>
  who.sign({ kind: 10000, created_at, tags, content });

/** A copy arrives as at login. */
async function takeAndShow(list: NostrEvent): Promise<void> {
  const taken = await settled(takeOwnList(list, list.pubkey));
  if (taken) adoptMuteList(taken);
}

const mute = (type: MuteEntry["type"], value: string) => settled(setMuted(type, value, true));
const unmute = (type: MuteEntry["type"], value: string) => settled(setMuted(type, value, false));
const shown = () => store.getState().identity.muteList;
const values = (list: MuteEntry[]) => list.map((m) => m.value);
const told = () => store.getState().notifications.notifications.map((n) => n.body);
const sent = () => w.sent.map((list) => list.tags);
/** What this computer has kept for whoever is signed in. */
const kept = (key: string) => settled(getUserState(key));

function switchAccount(who = person()): void {
  w.leave();
  h.secret = who.secret;
  w.signIn(who);
}

beforeEach(() => {
  w = listWorld(h);
  Object.assign(h, { secret: w.me.secret, whileOpening: null, opens: true, seals: true, decrypted: 0, encrypted: 0 });
  vi.mocked(unfollowUser).mockClear();
});
afterEach(() => w.end());

describe("a mute made here keeps what other clients saved", () => {
  it("adds one tag to the newest list: private half, unknown tags, hints and order stay", async () => {
    const theirs = [
      ["p", BEN, "wss://hint.example", "ben"],
      ["t", "Spam"],
      ["emoji", "x", "https://img.example/x.png"],
      ["word", "gm"],
      ["e", hex("7"), "wss://thread.example"],
    ];
    const secret = seal([["p", CAT]]);
    w.hold(muteList(theirs, secret, 900));
    // This app never saw that list: it must be read, not rebuilt from what is shown.
    expect(shown()).toEqual([]);

    expect(await mute("pubkey", ANA)).toBe(true);

    expect(sent()).toEqual([[...theirs, ["p", ANA]]]);
    expect(w.sent[0].content).toBe(secret);
    expect(w.sent[0].created_at).toBeGreaterThan(900);
    expect(values(shown())).toEqual(expect.arrayContaining([ANA, BEN, "spam", "gm", hex("7")]));
    expect(await kept("own_list:10000")).toEqual(w.sent[0]); // for the next session
  });

  it("an unmute takes out that entry only, however it is written", async () => {
    const list = muteList([["p", ANA], ["word", "GM"], ["p", BEN, "wss://x"], ["word", "gm "]]);
    w.hold(list);
    await takeAndShow(list);
    await unmute("word", "gm");
    expect(sent()).toEqual([[["p", ANA], ["p", BEN, "wss://x"]]]);
  });

  it("two quick mutes both land, and both stay on screen meanwhile", async () => {
    w.hold(muteList([["p", CAT]]));
    const first = setMuted("pubkey", ANA, true);
    const second = setMuted("word", "airdrop", true);
    expect(values(shown())).toEqual([ANA, "airdrop"]);
    await settled(first);
    expect(values(shown())).toEqual(expect.arrayContaining([CAT, ANA, "airdrop"]));
    await settled(second);
    expect(sent()).toEqual([
      [["p", CAT], ["p", ANA]],
      [["p", CAT], ["p", ANA], ["word", "airdrop"]],
    ]);
  });

  it("a mute that is on the list already is adopted, not published", async () => {
    w.hold(muteList([["p", ANA], ["p", BEN]]));
    expect(await mute("pubkey", ANA)).toBe(true);
    expect(sent()).toEqual([]);
    expect(values(shown())).toEqual([ANA, BEN]);
    // The app shows it now, so there is nothing to ask for any more.
    expect(await mute("pubkey", ANA)).toBe(true);
    expect(w.relay(APP_RELAY).requests).toBe(1);
  });

  it("nor is an unmute of what another client took out", async () => {
    await takeAndShow(muteList([["p", ANA], ["p", BEN]], "", 500));
    w.hold(muteList([["p", BEN]], "", 900));
    expect(await unmute("pubkey", ANA)).toBe(true);
    expect(sent()).toEqual([]);
    expect(values(shown())).toEqual([BEN]);
    expect(told()).toEqual([]);
  });
});

describe("a list that could not be read is left alone, and the person is told", () => {
  it("no relay answers", async () => {
    for (const url of BOOTSTRAP_RELAYS) w.relay(url).mood = "silent";
    const run = setMuted("pubkey", ANA, true);
    expect(values(shown())).toEqual([ANA]); // shown at once
    expect(await settled(run)).toBe(false);
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([]);
    expect(told()).toEqual(["No relay answered. Try again in a moment."]);
  });

  it("only the app relay answers, and the person has relays of their own", async () => {
    w.useRelays(OWN);
    w.relay(OWN).mood = "silent";
    expect(await mute("pubkey", ANA)).toBe(false);
    expect(sent()).toEqual([]);
    expect(told()[0]).toMatch(/None of your own relays answered/);
  });

  it("no list is started over while a relay that may hold one is silent", async () => {
    w.relay(DEFAULT).mood = "silent";
    expect(await mute("pubkey", ANA)).toBe(false);
    expect(sent()).toEqual([]);
    expect(told()).toEqual(["No answer from relay.damus.io. Try again later, or turn it off in Settings."]);

    // Gone for good: the person turns it off, and every relay left says there is none.
    store.dispatch(setDisabledRelays([DEFAULT]));
    expect(await mute("pubkey", ANA)).toBe(true);
    expect(sent()).toEqual([[["p", ANA]]]);
  });

  it("the person's relays change every time the list is read", async () => {
    const moveTo = (url: string) => {
      w.relay(url).mood = "silent";
      w.useRelays(url);
    };
    moveTo("wss://one.example");
    const run = setMuted("pubkey", ANA, true);
    for (const url of ["wss://two.example", "wss://three.example", "wss://four.example"]) {
      await pass(1_000);
      moveTo(url);
    }
    expect(await settled(run)).toBe(false);
    expect(w.asked).toEqual([]);
    expect(told()).toEqual(["Your relay list has just changed. Try again."]);
  });

  it("no relay takes a mute: it goes again", async () => {
    const list = muteList([["p", BEN]]);
    w.hold(list);
    await takeAndShow(list);
    w.refuse();
    expect(await mute("pubkey", ANA)).toBe(false);
    expect(values(shown())).toEqual([BEN]);
    expect(told()).toHaveLength(1);
  });

  it("no relay takes an unmute: the entry comes back", async () => {
    const list = muteList([["p", BEN]]);
    w.hold(list);
    await takeAndShow(list);
    w.refuse();
    const undo = setMuted("pubkey", BEN, false);
    expect(shown()).toEqual([]);
    expect(await settled(undo)).toBe(false);
    expect(values(shown())).toEqual([BEN]);
    expect(told()).toHaveLength(1);
  });

  it("an error the app did not expect is not shown word for word", async () => {
    const list = muteList([], seal([["p", CAT], ["p", BEN]]));
    w.hold(list);
    await takeAndShow(list);
    await pass(100);
    expect(values(shown())).toContain(CAT);
    h.seals = false;
    expect(await unmute("pubkey", CAT)).toBe(false);
    expect(sent()).toEqual([]);
    expect(told()).toEqual(["Try again, or restart the app."]);
  });

  it("an account that changed meanwhile is neither written for nor told", async () => {
    w.relay(DEFAULT).thinksFor = 1_000;
    const run = setMuted("pubkey", ANA, true);
    await pass(100);
    switchAccount();
    expect(await settled(run)).toBe(false);
    expect(w.asked).toEqual([]);
    expect(shown()).toEqual([]);
    expect(told()).toEqual([]);
  });

  it("nor one that changed while the signer was asked", async () => {
    w.whileSigning(() => switchAccount());
    expect(await mute("pubkey", ANA)).toBe(false);
    expect(w.asked).toHaveLength(1);
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([]);
    expect(told()).toEqual([]);
  });
});

describe("entries that an earlier version kept", () => {
  const keep = async (...mutes: MuteEntry[]) => {
    await settled(saveUserState("mute_list", mutes));
    store.dispatch(setMuteList({ mutes, createdAt: 0 }));
  };

  it("go back on a list that no relay has", async () => {
    await keep({ type: "pubkey", value: BEN }, { type: "word", value: "gm" });
    await mute("pubkey", ANA);
    expect(sent()).toEqual([[["p", BEN], ["word", "gm"], ["p", ANA]]]);
    expect(w.sent[0].content).toBe("");
  });

  it("the private ones among them stay private", async () => {
    await keep({ type: "pubkey", value: BEN }, { type: "pubkey", value: CAT, private: true });
    await mute("pubkey", ANA);
    expect(sent()).toEqual([[["p", BEN], ["p", ANA]]]);
    expect(open(w.sent[0].content)).toEqual([["p", CAT]]);
  });

  it("were on a list, which a relay that cannot be reached may have", async () => {
    w.lose(DEFAULT);
    await keep({ type: "pubkey", value: BEN });
    expect(await mute("pubkey", ANA)).toBe(false);
    expect(w.asked).toEqual([]);
    expect(values(shown())).toEqual([BEN]);
    expect(told()).toEqual(["No answer from relay.damus.io. Try again later, or turn it off in Settings."]);

    w.relay(DEFAULT).hold(muteList([["p", BEN], ["p", CAT]])).mood = "well";
    expect(await mute("pubkey", ANA)).toBe(true);
    expect(sent()).toEqual([[["p", BEN], ["p", CAT], ["p", ANA]]]);
  });

  it("that relay stops nobody who never had any", async () => {
    w.lose(DEFAULT);
    expect(await mute("pubkey", ANA)).toBe(true);
    expect(sent()).toEqual([[["p", ANA]]]);
  });

  it("do not come back once the last one was unmuted", async () => {
    await keep({ type: "pubkey", value: BEN });
    expect(await unmute("pubkey", BEN)).toBe(true);
    expect(shown()).toEqual([]);
    expect(await kept("mute_list")).toEqual([]);
    expect(sent()).toEqual([]); // there was no list, and there is nothing to put on one
  });
});

describe("somebody who has turned off all of their own relays", () => {
  beforeEach(() => {
    w.useRelays(OWN);
    store.dispatch(setDisabledRelays([OWN]));
  });

  it("can change a list that is known: a mute protects them", async () => {
    w.hold(muteList([["p", BEN]]), APP_RELAY);
    expect(await mute("pubkey", ANA)).toBe(true);
    expect(sent()).toEqual([[["p", BEN], ["p", ANA]]]);
    expect(w.sentTo(w.sent[0])).toEqual([APP_RELAY]);
  });

  it("cannot start one, because nobody has asked those relays", async () => {
    expect(await mute("pubkey", ANA)).toBe(false);
    expect(w.asked).toEqual([]);
    expect(told()).toEqual(["All of your own relays are turned off in Settings → Relays."]);
  });
});

describe("the signer of an account that signed in meanwhile", () => {
  const secret = () => seal([["p", CAT], ["word", "gm"]]);

  it("is not asked to sign the list of the one before it", async () => {
    w.hold(muteList([["p", BEN]], secret()));
    h.whileOpening = () => switchAccount();
    expect(await mute("pubkey", ANA)).toBe(false);
    expect(w.asked).toEqual([]);
  });

  it("nor given what that one muted in private", async () => {
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: CAT, private: true }], createdAt: 0 }));
    w.hold(muteList([], secret()));
    h.whileOpening = () => switchAccount();
    expect(await unmute("pubkey", CAT)).toBe(false);
    expect(h.encrypted).toBe(0);
  });

  it("nor asked to open it", async () => {
    await takeAndShow(muteList([], secret()));
    switchAccount(); // before the code that asks has loaded
    await vi.dynamicImportSettled();
    await pass(100);
    expect(h.decrypted).toBe(0);
  });
});

it("another event of theirs that a relay sends along is not kept as a list", async () => {
  w.relay(APP_RELAY).adds = [w.me.sign({ kind: 1, created_at: 950, tags: [["p", CAT]], content: "hi" })];
  await mute("pubkey", ANA);
  expect(sent()).toEqual([[["p", ANA]]]);
  expect(await kept("own_list:1")).toBeUndefined();
});

describe("the private half", () => {
  it("is honoured, and marked as private", async () => {
    await takeAndShow(muteList([["p", BEN]], seal([["p", CAT], ["word", "Secret"], ["x", "y"]])));
    expect(values(shown())).toEqual([BEN]);
    await pass(100);
    expect(shown()).toEqual([
      { type: "pubkey", value: BEN },
      { type: "pubkey", value: CAT, private: true },
      { type: "word", value: "secret", private: true },
    ]);
  });

  it("what is in both halves is shown once, as public", async () => {
    await takeAndShow(muteList([["p", CAT]], seal([["p", CAT], ["p", BEN]])));
    await pass(100);
    expect(shown()).toEqual([{ type: "pubkey", value: CAT }, { type: "pubkey", value: BEN, private: true }]);
  });

  it("what was known of it holds until the half of a newer list is open", async () => {
    await takeAndShow(muteList([], seal([["p", CAT]]), 500));
    await pass(100);
    expect(values(shown())).toEqual([CAT]);
    await takeAndShow(muteList([["p", ANA]], seal([["p", BEN]]), 600));
    expect(values(shown())).toEqual([ANA, CAT]);
    await pass(100);
    expect(values(shown())).toEqual([ANA, BEN]);
  });

  it("a list that is no longer the newest does not come back once its half is open", async () => {
    const older = await settled(takeOwnList(muteList([], seal([["p", CAT]]), 500), w.me.pubkey));
    const newer = await settled(takeOwnList(muteList([["p", BEN]], "", 600), w.me.pubkey));
    adoptMuteList(older!);
    adoptMuteList(newer!);
    await pass(100);
    expect(h.decrypted).toBe(1);
    expect(values(shown())).toEqual([BEN]);
    expect(await kept("mute_list")).toEqual([{ type: "pubkey", value: BEN }]);
  });

  it("what is muted in private is never made public", async () => {
    w.hold(muteList([], seal([["p", CAT]])));
    expect(await mute("pubkey", CAT)).toBe(true);
    expect(sent()).toEqual([]);
    await mute("pubkey", ANA);
    expect(sent()).toEqual([[["p", ANA]]]);
  });

  it("an unmute takes the entry out of it and keeps the rest private", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT], ["word", "Secret"], ["x", "y"]]));
    w.hold(list);
    await takeAndShow(list);
    await pass(100);
    expect(values(shown())).toContain(CAT);
    await unmute("pubkey", CAT);
    expect(sent()).toEqual([[["p", BEN]]]);
    expect(open(w.sent[0].content)).toEqual([["word", "Secret"], ["x", "y"]]);
    await pass(100);
    expect(values(shown())).toEqual([BEN, "secret"]);
  });

  it("nothing is left of it after its last entry", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT]]));
    w.hold(list);
    await takeAndShow(list);
    await pass(100);
    expect(values(shown())).toContain(CAT);
    await unmute("pubkey", CAT);
    expect(w.sent[0]).toMatchObject({ tags: [["p", BEN]], content: "" });
  });

  it("a half this app cannot open stays as it is", async () => {
    h.opens = false;
    const secret = seal([["p", CAT]]);
    const list = muteList([["p", BEN]], secret);
    w.hold(list);
    await takeAndShow(list);
    await unmute("pubkey", BEN);
    expect(w.sent[0]).toMatchObject({ tags: [], content: secret });
    expect(await kept("mute_list")).toEqual([]);
  });

  it.each([[{ a: 1 }], [[["p", 5]]], [["p"]], [null]])("nor is one that holds no tags touched: %j", async (inside) => {
    const secret = seal(inside);
    const list = muteList([["p", BEN]], secret);
    w.hold(list);
    await takeAndShow(list);
    expect(await mute("pubkey", ANA)).toBe(true);
    expect(w.sent[0]).toMatchObject({ tags: [["p", BEN], ["p", ANA]], content: secret });
  });

  it("the signer is asked again after it could not open it", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT]]));
    w.hold(list);
    h.opens = false;
    await takeAndShow(list);
    await pass(100);
    expect(h.decrypted).toBe(1);
    h.opens = true;
    await mute("pubkey", CAT);
    expect(sent()).toEqual([]); // found there
    await pass(100);
    expect(shown()).toContainEqual({ type: "pubkey", value: CAT, private: true });
  });

  it("nor is the older NIP-04 form sent to the signer or dropped", async () => {
    const old = nip04.encrypt(w.me.secret, w.me.pubkey, JSON.stringify([["p", CAT]]));
    w.hold(muteList([], old));
    await mute("pubkey", ANA);
    expect(h.decrypted).toBe(0);
    expect(w.sent[0]).toMatchObject({ tags: [["p", ANA]], content: old });
  });

  it("an entry known to be in a half that no longer opens cannot be unmuted, and says so", async () => {
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: CAT, private: true }], createdAt: 0 }));
    w.hold(muteList([], seal([["p", CAT]])));
    h.opens = false;
    expect(await unmute("pubkey", CAT)).toBe(false);
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([{ type: "pubkey", value: CAT, private: true }]);
    expect(told()[0]).toMatch(/private part/);
    // Also at the next start, when the signer may still be unable to open it.
    expect(await kept("mute_list")).toEqual([{ type: "pubkey", value: CAT, private: true }]);
  });

  it("one that was unmuted is gone there too, also if the signer opens nothing any more", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT], ["word", "gm"]]));
    w.hold(list);
    await takeAndShow(list);
    await pass(100);
    expect(values(shown())).toContain(CAT);
    w.whileSigning(() => void (h.opens = false));
    expect(await unmute("pubkey", CAT)).toBe(true);
    await pass(100);
    expect(await kept("mute_list")).toEqual([
      { type: "pubkey", value: BEN },
      { type: "word", value: "gm", private: true },
    ]);
    expect(values(shown())).toEqual([BEN, "gm"]);
  });

  it("what was opened for one account is not handed to another one that copied it", async () => {
    const secret = seal([["p", CAT]]);
    await takeAndShow(muteList([], secret));
    await pass(100);
    expect(values(shown())).toEqual([CAT]);

    const other = person();
    switchAccount(other);
    await takeAndShow(muteList([["p", BEN]], secret, 500, other));
    await pass(100);
    expect(h.decrypted).toBe(2); // by its own signer, which cannot open it
    expect(values(shown())).toEqual([BEN]);
  });

  it("what is opened while the person logs out is not kept under nobody's name", async () => {
    await takeAndShow(muteList([], seal([["p", CAT]])));
    setActivePubkey(null);
    await pass(100);
    expect(h.decrypted).toBe(1);
    expect(await kept("mute_list")).toBeUndefined();
  });

  it("asks the signer once per list, not once per relay or change", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT]]));
    const screens = new Set<MuteEntry[]>();
    const before = shown();
    const stop = store.subscribe(() => screens.add(shown()));
    for (let i = 0; i < 4; i++) await takeAndShow({ ...list });
    await pass(100);
    stop();
    expect(values(shown())).toContain(CAT);
    // Shown twice: when it arrived, and when its private half was open.
    screens.delete(before);
    expect(screens.size).toBe(2);
    w.hold(list);
    await mute("pubkey", ANA);
    expect(h.decrypted).toBe(1);
  });
});

describe("blockAccount", () => {
  it("stops following only once the block is saved", async () => {
    store.dispatch(setFollowList({ follows: [ANA, BEN], createdAt: 5 }));
    w.refuse();
    await settled(blockAccount(ANA));
    expect(unfollowUser).not.toHaveBeenCalled();
    w.refuse(null);
    await settled(blockAccount(ANA));
    expect(unfollowUser).toHaveBeenCalledWith(ANA);
  });

  it("leaves the follows of an account that signed in meanwhile alone", async () => {
    store.dispatch(setFollowList({ follows: [ANA], createdAt: 5 }));
    let isLeft = false;
    w.relay(APP_RELAY).onEvent = () => {
      if (isLeft) return;
      isLeft = true;
      switchAccount();
      store.dispatch(setFollowList({ follows: [ANA], createdAt: 5 }));
    };
    await settled(blockAccount(ANA));
    expect(w.sent).toHaveLength(1);
    expect(unfollowUser).not.toHaveBeenCalled();
  });
});
