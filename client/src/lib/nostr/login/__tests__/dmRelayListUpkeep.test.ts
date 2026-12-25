/**
 * What the app does by itself to a person's message relays (kind 10050) some
 * seconds after a login (dmRelayListEnsure). Nobody clicks for it, so it must
 * not put a list of its own over one that it has not seen. The login steps, the
 * relay manager and the storage are the app's own; the relays are made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pass, person, relayWorld, type Person, type RelayWorld } from "@/__tests__/helpers/relayWorld";
import { getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { store } from "@/store";
import { login, setDMRelayList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../../constants";
import { DM_RELAY_APP_RELAY_RECORD_KEY, LOOK_AGAIN_MS, type AppRelayListRecord } from "../../dmRelayListEnsure";
import { relayManager } from "../../relayManager";
import { subscribeDMRelayList, subscribeRelayList } from "../relayBootstrap";
import { stopListeners } from "../state";

const h = vi.hoisted(() => ({
  signer: null as null | { signEvent(event: UnsignedEvent): Promise<NostrEvent> },
  /** Runs when the app takes a list in. */
  onTaken: null as null | (() => void),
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
  takeDMRelayList: async (pubkey: string, event: NostrEvent) => {
    h.onTaken?.();
    await (await import("../relayBootstrap")).takeDMRelayList(pubkey, event);
  },
}));
vi.mock("../userData", () => ({ subscribeUserData: vi.fn() }));

const DM_RELAYS = 10050;
const OWN = "wss://own.example";
const ALSO_OWN = "wss://also-own.example";
const CHOSEN = "wss://inbox.example";
const DEFAULTS = [APP_RELAY, "wss://relay.damus.io", "wss://nos.lol"];
const [INDEXER] = INDEXER_RELAYS;

let world: RelayWorld;
let me: Person;
let asked: UnsignedEvent[];

/** The steps of a login that matter here. */
function signIn(who: Person, signerType: "nip07" | "nip46" = "nip07"): void {
  setActivePubkey(who.pubkey);
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: who.pubkey, signerType }));
  h.signer = {
    signEvent: async (event) => {
      asked.push(event);
      return who.sign(event);
    },
  };
  for (const url of BOOTSTRAP_RELAYS) relayManager.connect(url);
  subscribeRelayList(who.pubkey);
  subscribeDMRelayList(who.pubkey);
}

/** The first steps of leaving an account, in the app's order. */
function leave(): void {
  stopListeners();
  h.signer = null;
  relayManager.disconnectAll();
}

const now = () => Math.floor(Date.now() / 1000);
/** They have a relay list that names these. */
const useRelays = (...urls: string[]) =>
  world.relay(INDEXER).hold(me.sign({ kind: 10002, created_at: now() - 9000, tags: urls.map((url) => ["r", url]) }));
const dmList = (ago: number, ...urls: string[]) =>
  me.sign({ kind: DM_RELAYS, created_at: now() - ago, tags: urls.map((url) => ["relay", url]) });
const namesOn = (url: string) => world.relay(url).copy(DM_RELAYS)?.tags.map(([, name]) => name);
const receivedAnywhere = () =>
  [OWN, ALSO_OWN, ...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS].flatMap((url) => world.relay(url).received);
const shown = () => store.getState().identity.dmRelayList;
const stored = async <T,>(key: string) => {
  const reading = getUserState<T>(key);
  await pass(50);
  return reading;
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-01T12:00:00Z") });
  world = relayWorld();
  me = person();
  asked = [];
  h.onTaken = null;
});

afterEach(async () => {
  leave();
  await pass(60 * LOOK_AGAIN_MS); // a look that is still to come ends as well
  world.close();
  vi.useRealTimers();
});

describe("somebody without a list", () => {
  it("gets the default one, on every relay where it is looked up", async () => {
    useRelays(OWN);
    signIn(me);
    await pass(15_000);
    for (const url of [OWN, ...BOOTSTRAP_RELAYS]) expect(namesOn(url)).toEqual(DEFAULTS);
    expect(world.relay(INDEXER).received).toEqual([]);
    expect(shown()).toHaveLength(DEFAULTS.length);
    expect(await stored("dm_relay_list")).toHaveLength(DEFAULTS.length);
    expect(asked).toHaveLength(1);
  });

  it("gets one that is dated from before the relays were read, however long the signer takes", async () => {
    useRelays(OWN);
    const from = now();
    signIn(me);
    h.signer = {
      signEvent: async (event) => {
        await new Promise((resolve) => setTimeout(resolve, 40_000));
        return me.sign(event);
      },
    };
    await pass(60_000);
    expect(world.relay(OWN).copy(DM_RELAYS)!.created_at - from).toBeLessThan(10);
  });

  it("gets it although one of their relays is gone for good", async () => {
    useRelays(OWN, ALSO_OWN);
    world.relay(ALSO_OWN).mood = "down";
    signIn(me);
    await pass(30_000);
    expect(namesOn(OWN)).toEqual(DEFAULTS);
  });

  it("does not get it while a relay of theirs is turned off, which may have one", async () => {
    useRelays(OWN, ALSO_OWN);
    signIn(me);
    store.dispatch(setDisabledRelays([ALSO_OWN]));
    await pass(30_000);
    expect(receivedAnywhere()).toEqual([]);
    store.dispatch(setDisabledRelays([]));
    await pass(LOOK_AGAIN_MS);
    expect(namesOn(OWN)).toEqual(DEFAULTS);
  });

  it("is not asked to sign one on a remote signer", async () => {
    signIn(me, "nip46");
    await pass(60_000);
    expect(asked).toEqual([]);
    // But this computer knows now that there is no relay list either.
    expect(await stored("relay_list_certain")).toBe(0);
  });

  it("keeps the one an older version of the app has stored", async () => {
    signIn(me);
    store.dispatch(setDMRelayList({ relays: [CHOSEN], createdAt: 0 }));
    await pass(60_000);
    expect(asked).toEqual([]);
    expect(shown()).toEqual([CHOSEN]);
  });
});

describe("a list chosen on another device", () => {
  it("is not replaced by the default one while the relay that has it is slow", async () => {
    useRelays(OWN);
    world.relay(OWN).hold(dmList(1000, APP_RELAY, CHOSEN)).thinksFor = 20_000;
    signIn(me);
    await pass(60_000);
    expect(receivedAnywhere()).toEqual([]);

    // It looks again by itself.
    world.relay(OWN).thinksFor = 0;
    await pass(LOOK_AGAIN_MS);
    expect(receivedAnywhere()).toEqual([]);
    expect(shown()).toHaveLength(2);
    expect(shown()).toContain(CHOSEN);
  });

  it("is not replaced while nobody has said where their lists live", async () => {
    useRelays(OWN).mood = "silent";
    world.relay(OWN).hold(dmList(1000, APP_RELAY, CHOSEN));
    signIn(me);
    await pass(60_000 + 3 * LOOK_AGAIN_MS);
    expect(receivedAnywhere()).toEqual([]);
  });

  it("gets the platform relay at its end, and keeps all else that is on it", async () => {
    const theirs = me.sign({
      kind: DM_RELAYS,
      created_at: now() - 1000,
      tags: [["alt", "my inbox"], ["relay", CHOSEN], ["relay", "ws://192.168.1.4:4848"]],
      content: "from another app",
    });
    useRelays(OWN);
    world.relay(OWN).hold(theirs);
    world.relay(APP_RELAY).hold(dmList(5000, "wss://older.example"));
    signIn(me);
    await pass(15_000);
    const saved = world.relay(OWN).copy(DM_RELAYS)!;
    expect(saved.tags.slice(0, 3)).toEqual(theirs.tags);
    expect(saved.tags).toHaveLength(4);
    expect(saved.tags[3][0]).toBe("relay");
    expect(saved.content).toBe("from another app");
    expect(world.relay(APP_RELAY).copy(DM_RELAYS)).toEqual(saved);
    // The private address is theirs to keep, and nothing to connect to.
    expect(shown()).toEqual([CHOSEN, saved.tags[3][1]]);
    const record = await stored<AppRelayListRecord>(DM_RELAY_APP_RELAY_RECORD_KEY);
    expect(record?.presentAt).toBe(saved.created_at);
  });

  it("waits a while with that when a relay is silent, which may have a newer one", async () => {
    useRelays(OWN, ALSO_OWN);
    world.relay(OWN).hold(dmList(5000, "wss://older.example"));
    world.relay(ALSO_OWN).hold(dmList(1000, CHOSEN)).mood = "silent";
    signIn(me);
    await pass(60_000);
    expect(receivedAnywhere()).toEqual([]);
    world.relay(ALSO_OWN).mood = "well";
    await pass(LOOK_AGAIN_MS);
    expect(namesOn(OWN)?.[0]).toBe(CHOSEN);
    expect(namesOn(OWN)).toHaveLength(2);
  });

  it("does not wait for a relay that is gone", async () => {
    useRelays(OWN, ALSO_OWN);
    world.relay(OWN).hold(dmList(5000, CHOSEN));
    world.relay(ALSO_OWN).mood = "down";
    signIn(me);
    await pass(30_000);
    expect(namesOn(OWN)).toHaveLength(2);
  });

  it("does not wait for ever", async () => {
    useRelays(OWN, ALSO_OWN);
    world.relay(OWN).hold(dmList(5000, CHOSEN));
    world.relay(ALSO_OWN).mood = "silent";
    signIn(me);
    await pass(60_000 + LOOK_AGAIN_MS);
    expect(receivedAnywhere()).toEqual([]);
    await pass(2 * LOOK_AGAIN_MS);
    expect(namesOn(OWN)).toHaveLength(2);
    expect(world.relay(ALSO_OWN).received).toEqual([]);
  });

  it("counts only with their signature, whatever a relay sends", async () => {
    const spy = "wss://spy.example";
    world.relay(APP_RELAY).hold({ ...dmList(500, spy), content: "changed after it was signed" });
    world.relay(BOOTSTRAP_RELAYS[1]).hold(dmList(1000, CHOSEN, APP_RELAY));
    signIn(me);
    await pass(4_000);
    expect(shown()).toHaveLength(2);
    expect(shown()).toContain(CHOSEN);
    expect(world.relay(spy).dials).toBe(0);
  });

  it("is taken in once, however many relays send it", async () => {
    const theirs = dmList(1000, CHOSEN, APP_RELAY);
    for (const url of BOOTSTRAP_RELAYS) world.relay(url).hold(theirs);
    const lists = new Set<string[]>();
    const stop = store.subscribe(() => void lists.add(shown()));
    signIn(me);
    await pass(4_000);
    stop();
    expect([...lists].filter((list) => list.length > 0)).toHaveLength(1);
  });

  it("is left alone when it names the platform relay: no relay is asked again", async () => {
    const theirs = dmList(1000, CHOSEN, `${APP_RELAY}/`);
    world.relay(APP_RELAY).hold(theirs);
    signIn(me);
    await pass(4_000);
    const { requests } = world.relay(APP_RELAY);
    await pass(60_000);
    expect(asked).toEqual([]);
    expect(world.relay(APP_RELAY).requests).toBe(requests);
    const record = await stored<AppRelayListRecord>(DM_RELAY_APP_RELAY_RECORD_KEY);
    expect(record).toMatchObject({ presentAt: theirs.created_at, optOut: false });
  });

  it("is left alone when the platform relay was taken off it, now and later", async () => {
    setActivePubkey(me.pubkey);
    const saving = saveUserState(DM_RELAY_APP_RELAY_RECORD_KEY, { checkedAt: 0, presentAt: now() - 5000 });
    await pass(50);
    await saving;
    world.relay(APP_RELAY).hold(dmList(1000, CHOSEN));
    signIn(me);
    await pass(60_000);
    expect(asked).toEqual([]);
    expect(await stored(DM_RELAY_APP_RELAY_RECORD_KEY)).toMatchObject({ optOut: true });
  });
});

describe("when it does not work out", () => {
  it("remembers nothing, so that the next login tries again", async () => {
    useRelays(OWN);
    world.relay(OWN).hold(dmList(1000, CHOSEN));
    h.signer = null;
    signIn(me);
    const signEvent = vi.fn(() => Promise.reject(new Error("rejected")));
    h.signer = { signEvent };
    await pass(60_000 + 3 * LOOK_AGAIN_MS);
    expect(signEvent).toHaveBeenCalledOnce();
    expect(await stored(DM_RELAY_APP_RELAY_RECORD_KEY)).toBeUndefined();
    expect(shown()).toEqual([CHOSEN]);
  });

  it("leaves nothing behind for the account they switch to right after it", async () => {
    useRelays(OWN);
    signIn(me);
    const next = person();
    h.onTaken = () => {
      if (asked.length === 0) return;
      h.onTaken = null;
      leave();
      signIn(next, "nip46");
    };
    await pass(30_000);
    expect(namesOn(OWN)).toEqual(DEFAULTS);
    expect(store.getState().identity.pubkey).toBe(next.pubkey);
    expect(await stored(DM_RELAY_APP_RELAY_RECORD_KEY)).toBeUndefined();
  });

  it("ends with the account", async () => {
    useRelays(OWN);
    world.relay(OWN).thinksFor = 20_000;
    signIn(me);
    await pass(20_000);
    leave();
    const next = person();
    signIn(next, "nip46");
    await pass(3 * LOOK_AGAIN_MS);
    expect(asked).toEqual([]);
    expect(await stored(DM_RELAY_APP_RELAY_RECORD_KEY)).toBeUndefined();
  });
});
