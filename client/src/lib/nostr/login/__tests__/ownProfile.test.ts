/**
 * The person's own profile (kind 0): what a login shows of it, and saving it
 * from a form (features/profile/saveProfile). It is one event that says
 * everything, and other apps write it too. The login steps, the relay manager
 * and the storage are the app's own; the relays are made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pass, person, relayWorld, type Person, type RelayWorld } from "@/__tests__/helpers/relayWorld";
import { profileToForm } from "@/features/profile/profileFormSync";
import { saveProfile, type ProfileToSave } from "@/features/profile/saveProfile";
import { saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import type { Kind0Profile } from "@/types/profile";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../../constants";
import { keptOwnList } from "../../ownListStore";
import { relayManager } from "../../relayManager";
import { subscribeRelayList } from "../relayBootstrap";
import { ownProfileAnswered, showKeptProfile, subscribeUserData, takeOwnProfile } from "../userData";

const h = vi.hoisted(() => ({
  signer: null as null | { signEvent(event: UnsignedEvent): Promise<NostrEvent> },
  registerNip05: vi.fn(),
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
  takeOwnProfile: async (pubkey: string, event: NostrEvent) => (await import("../userData")).takeOwnProfile(pubkey, event),
}));
vi.mock("@/lib/api/nip05", () => ({
  registerNip05: h.registerNip05,
  getMyNip05: async () => ({ data: null }),
  getNip05Domains: async () => ["thewired.app"],
}));

const PROFILE = 0;
const RELAY_LIST = 10002;
const OWN = "wss://own.example";
const [INDEXER] = INDEXER_RELAYS;
const REAL = { name: "ana", about: "hello", lud16: "ana@wallet.example", pronouns: "they/them" };

let world: RelayWorld;
let me: Person;
let asked: UnsignedEvent[];

const now = () => Math.floor(Date.now() / 1000);
const profile = (content: object, ago: number, tags: string[][] = [], who = me) =>
  who.sign({ kind: PROFILE, created_at: now() - ago, content: JSON.stringify(content), tags });
/** Somebody else's version, dated later, under the person's name. */
const forged = (content: object) => ({ ...profile(content, 5), sig: "0".repeat(128) });
const contentOn = (url: string) => {
  const copy = world.relay(url).copy(PROFILE);
  return copy && (JSON.parse(copy.content) as Kind0Profile);
};
/** What the disk has to do needs time to go by. */
async function after<T>(work: Promise<T>): Promise<T> {
  await pass(50);
  return work;
}
/** The version that this computer keeps. */
const kept = async () => JSON.parse((await after(keptOwnList(me.pubkey, PROFILE)))!.content) as unknown;
/** It was kept in an earlier session. */
async function keep(version: NostrEvent): Promise<void> {
  setActivePubkey(me.pubkey);
  await after(saveUserState(`own_list:${PROFILE}`, version));
}
const shown = () => store.getState().identity.profile;
const isChecked = () => store.getState().identity.profileChecked;

/** The steps of a login that matter here. */
async function signIn(who = me): Promise<void> {
  setActivePubkey(who.pubkey);
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: who.pubkey, signerType: "nip07" }));
  h.signer = {
    signEvent: async (event) => {
      asked.push(event);
      return who.sign(event);
    },
  };
  void showKeptProfile(who.pubkey);
  for (const url of BOOTSTRAP_RELAYS) relayManager.connect(url);
  subscribeRelayList(who.pubkey);
  subscribeUserData(who.pubkey, BOOTSTRAP_RELAYS);
  await pass(12_000);
}

/** Save `edits`, made in a form that was filled with what the app shows. */
async function save(edits: Kind0Profile, more: Partial<ProfileToSave> = {}) {
  const filled = shown();
  let end: { saved?: Kind0Profile; unseen?: Kind0Profile; error?: string } | undefined;
  saveProfile({
    pubkey: me.pubkey,
    form: { ...profileToForm(filled), ...edits },
    filled,
    nip05Domains: ["thewired.app"],
    ...more,
  }).then(
    ({ profile: version, isSaved }) => (end = isSaved ? { saved: version } : { unseen: version }),
    (error: Error) => (end = { error: error.message }),
  );
  for (let i = 0; !end && i < 600; i++) await pass(100);
  await pass(500); // what it leads to
  return end!;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-01T12:00:00Z") });
  world = relayWorld();
  me = person();
  asked = [];
  h.registerNip05.mockReset().mockResolvedValue({ data: {} });
});

afterEach(async () => {
  h.signer = null;
  relayManager.disconnectAll();
  await pass(60_000);
  world.close();
  vi.useRealTimers();
});

describe("the profile at login", () => {
  it("a relay that is behind does not bring back an older one", async () => {
    await keep(profile(REAL, 100));
    for (const url of BOOTSTRAP_RELAYS) world.relay(url).hold(profile({ ...REAL, about: "old" }, 900));
    await signIn();
    expect(shown()).toMatchObject(REAL);
    expect(await kept()).toEqual(REAL);
  });

  it("one without the person's signature is not shown, not kept, and not saved again under their name", async () => {
    world.relay(APP_RELAY).hold(forged({ ...REAL, lud16: "other@wallet.example" }));
    world.relay(BOOTSTRAP_RELAYS[1]).hold(profile(REAL, 100));
    await signIn();
    expect(shown()).toMatchObject(REAL);
    expect(await kept()).toEqual(REAL);
    expect((await save({ about: "moved" })).saved).toMatchObject({ ...REAL, about: "moved" });
    expect(contentOn(BOOTSTRAP_RELAYS[1])).toEqual({ ...REAL, about: "moved" });
  });

  it("nor is one that this computer has kept without it", async () => {
    await keep(forged({ ...REAL, lud16: "other@wallet.example" }));
    for (const url of BOOTSTRAP_RELAYS) world.relay(url).mood = "silent";
    await signIn();
    expect(shown()).toBeNull();
  });

  it("the one kept on this computer shows at once, and is not the word of a relay", async () => {
    await keep(profile(REAL, 100));
    for (const url of BOOTSTRAP_RELAYS) world.relay(url).mood = "silent";
    await signIn();
    expect(shown()).toMatchObject(REAL);
    expect(isChecked()).toBe(false);
    world.relay(APP_RELAY).mood = "well";
    world.relay(APP_RELAY).cut();
    await pass(30_000);
    expect(isChecked()).toBe(true);
    expect(shown()).toMatchObject(REAL);
  });

  it("what arrives after an account switch does not count there", async () => {
    await signIn();
    const other = person();
    const late = Promise.all([takeOwnProfile(me.pubkey, profile(REAL, 100)), ownProfileAnswered(me.pubkey)]);
    store.dispatch({ type: "store/RESET_ALL" });
    store.dispatch(login({ pubkey: other.pubkey, signerType: "nip07" }));
    await after(late);
    expect(shown()).toBeNull();
    expect(isChecked()).toBe(false);
  });
});

describe("saving the profile", () => {
  it("on a new computer: not while a relay that may know more is silent", async () => {
    // It alone knows where the person's own profile is.
    world.relay(INDEXER).hold(me.sign({ kind: RELAY_LIST, created_at: now() - 900, tags: [["r", OWN]] })).mood = "silent";
    world.relay(OWN).hold(profile(REAL, 900));
    await signIn();
    const edits = { name: "ana2", nip05: "ana2@thewired.app" };
    const { error } = await save(edits);
    expect(error).toMatch(/^No answer from purplepag\.es about your relay list\./);
    expect(asked).toEqual([]);
    expect(contentOn(OWN)).toEqual(REAL);
    expect(contentOn(APP_RELAY)).toBeUndefined();

    // It is back, and nothing is lost: the person sees their profile first.
    world.relay(INDEXER).mood = "well";
    world.relay(INDEXER).cut();
    expect((await save(edits)).unseen).toMatchObject(REAL);
    expect(asked).toEqual([]);
    expect(h.registerNip05).not.toHaveBeenCalled();
    expect(shown()).toMatchObject(REAL);
    expect((await save(edits)).saved).toMatchObject({ ...REAL, ...edits });
    expect(h.registerNip05).toHaveBeenCalledExactlyOnceWith("ana2");
    for (const url of [OWN, APP_RELAY]) expect(contentOn(url)).toEqual({ ...REAL, ...edits });
  });

  it("finds the copy that only an indexer still has", async () => {
    world.relay(INDEXER).hold(profile(REAL, 900));
    await signIn();
    expect((await save({ name: "ana2" })).unseen).toMatchObject(REAL);
    expect(asked).toEqual([]);
  });

  it("an address that the app has guessed gives way to the one they have", async () => {
    const mine = { name: "ana", nip05: "ana@own.example" };
    await signIn();
    world.relay(APP_RELAY).hold(profile(mine, 60));
    const form = { name: "ana", nip05: "ana@thewired.app" };
    expect((await save(form, { filled: null, isNip05Guess: true })).unseen).toMatchObject(mine);
    expect(h.registerNip05).not.toHaveBeenCalled();
  });

  it("is made on the version that another app saved since, with its hidden fields and its tags", async () => {
    const proof = ["i", "github:ana", "a-proof"];
    world.relay(INDEXER).hold(me.sign({ kind: RELAY_LIST, created_at: now() - 900, tags: [["r", OWN]] }));
    world.relay(OWN).hold(profile(REAL, 900));
    world.relay(APP_RELAY).hold(profile(REAL, 900));
    await signIn();
    // Unknown to every relay but the person's own, and not to be seen in a form.
    world.relay(OWN).hold(profile({ ...REAL, pronouns: "she/they" }, 60, [proof]));
    expect((await save({ about: "moved" })).saved).toMatchObject({ about: "moved" });
    for (const url of [OWN, APP_RELAY]) {
      expect(contentOn(url)).toEqual({ ...REAL, about: "moved", pronouns: "she/they" });
      expect(world.relay(url).copy(PROFILE)!.tags).toEqual([proof]);
    }
    expect(shown()).toMatchObject({ about: "moved", pronouns: "she/they" });
  });

  it("without an edit: nothing is signed, unless no relay has the profile any more", async () => {
    // Written by another app.
    const content = JSON.stringify(REAL, null, 2);
    await keep(me.sign({ kind: PROFILE, created_at: now() - 100, content }));
    world.relay(APP_RELAY).hold(profile({ ...REAL, about: "old" }, 900));
    await signIn();
    expect((await save({})).saved).toMatchObject(REAL);
    expect(asked).toHaveLength(1);
    expect(world.relay(APP_RELAY).copy(PROFILE)!.content).toBe(content);

    expect((await save({})).saved).toMatchObject(REAL);
    expect(asked).toHaveLength(1);
  });

  it("is shown at once, although no relay sends it back", async () => {
    for (const url of BOOTSTRAP_RELAYS) world.relay(url).hold(profile(REAL, 900)).endsRequests = "closed: idle";
    await signIn();
    await save({ about: "moved" });
    expect(shown()).toMatchObject({ ...REAL, about: "moved" });
  });

  it("is not done with the app relay alone", async () => {
    world.relay(INDEXER).hold(me.sign({ kind: RELAY_LIST, created_at: now() - 900, tags: [["r", OWN]] }));
    world.relay(OWN).hold(profile(REAL, 900)).refuses = "blocked: not today";
    await signIn();
    const { error } = await save({ about: "moved" });
    expect(error).toMatch(/^None of your own relays took the change\./);
    expect(world.relay(APP_RELAY).received).toEqual([]);
    expect(shown()).toMatchObject(REAL);
  });

  it.each([false, true])("claims the name before it asks for the signature, and does not go on in another account (new key: %s)", async (isNewKey) => {
    await signIn();
    const other = person();
    let claimed!: () => void;
    h.registerNip05.mockImplementation(() => new Promise((resolve) => (claimed = () => resolve({ data: {} }))));
    const saving = save({ name: "ana", nip05: "ana@thewired.app" }, { isNewKey });
    await pass(5_000);
    expect(h.registerNip05).toHaveBeenCalledExactlyOnceWith("ana");
    expect(asked).toEqual([]);

    // Somebody else signs in while the name server thinks.
    store.dispatch(login({ pubkey: other.pubkey, signerType: "nip07" }));
    claimed();
    expect((await saving).error).toBe("Another account is signed in now.");
    expect(asked).toEqual([]);
  });

  it("a name that is not to be had stops it", async () => {
    await signIn();
    h.registerNip05.mockRejectedValue(Object.assign(new Error("taken"), { code: "USERNAME_TAKEN" }));
    const { error } = await save({ name: "ana", nip05: "ana@thewired.app" });
    expect(error).toBe("That username is already taken. Choose a different one.");
    expect(asked).toEqual([]);
  });

  it("the first one of a key made here goes out although a relay is silent, and is the base of the next", async () => {
    world.relay(BOOTSTRAP_RELAYS[1]).mood = "silent";
    await signIn();
    expect((await save({ name: "ana" }, { isNewKey: true })).saved).toMatchObject({ name: "ana" });
    expect(contentOn(APP_RELAY)).toEqual({ name: "ana" });
    expect(shown()).toMatchObject({ name: "ana" });
    expect(await kept()).toEqual({ name: "ana" });

    // That relay is back, and another app has saved something.
    world.relay(BOOTSTRAP_RELAYS[1]).mood = "well";
    world.relay(BOOTSTRAP_RELAYS[1]).cut();
    await pass(5_000);
    world.relay(APP_RELAY).hold(profile({ name: "ana", pronouns: "they/them" }, 0));
    await save({ about: "hello" }, { isNewKey: true });
    expect(contentOn(APP_RELAY)).toEqual({ name: "ana", about: "hello", pronouns: "they/them" });
  });
});
