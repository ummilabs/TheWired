/**
 * Changing the person's relay list (kind 10002) in Settings. The list says
 * where everything else of theirs lives, and other apps write it too. The login
 * step, the relay manager and the storage are the app's own; the relays are
 * made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pass, person, relayWorld, type Person, type RelayWorld } from "@/__tests__/helpers/relayWorld";
import { getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";
import { store } from "@/store";
import { login, setRelayList } from "@/store/slices/identitySlice";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import type { RelayListEntry, RelayMode } from "@/types/relay";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../../constants";
import { ListNotSaved } from "../../ownListRelays";
import { DISABLED_KEY } from "../../relayList";
import { applyRelayEdits, publishRelayList, relaysInUse, setRelayDisabled } from "../../relayListEdit";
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
vi.mock("../userData", async () => {
  const { relayManager } = await import("../../relayManager");
  return {
    subscribeUserData: (pubkey: string, relayUrls: string[]) =>
      relayManager.subscribe({ filters: [{ kinds: [0, 3], authors: [pubkey] }], relayUrls, onEvent: () => {} }),
  };
});

const RELAY_LIST = 10002;
const OWN = "wss://own.example";
const ALSO_OWN = "wss://also-own.example";
const NEW = "wss://new.example";
const ELSEWHERE = "wss://added-elsewhere.example";
const [INDEXER] = INDEXER_RELAYS;

let world: RelayWorld;
let me: Person;
let asked: UnsignedEvent[];

const now = () => Math.floor(Date.now() / 1000);
const relays = (...urls: string[]): RelayListEntry[] => urls.map((url) => ({ url, mode: "read+write" }));
const relayList = (ago: number, ...tags: string[][]) => me.sign({ kind: RELAY_LIST, created_at: now() - ago, tags });
const tagsOn = (url: string) => world.relay(url).copy(RELAY_LIST)?.tags;
const receivedAnywhere = () =>
  [OWN, ALSO_OWN, NEW, ...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS].flatMap((url) => world.relay(url).received);
const shown = () => store.getState().identity.relayList;
const modeOf = (url: string): RelayMode | undefined => relayManager.getAllConnections().get(url)?.mode;

/** The steps of a login that matter here. */
async function signIn(): Promise<void> {
  setActivePubkey(me.pubkey);
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: me.pubkey, signerType: "nip07" }));
  h.signer = {
    signEvent: async (event) => {
      asked.push(event);
      return me.sign(event);
    },
  };
  for (const url of BOOTSTRAP_RELAYS) relayManager.connect(url);
  subscribeRelayList(me.pubkey);
  await pass(12_000);
}

/** Save what the form has made of the list that it shows. */
async function save(edit: (rows: RelayListEntry[]) => RelayListEntry[]): Promise<ListNotSaved | null> {
  const rows = relaysInUse(shown());
  let end: ListNotSaved | null | undefined;
  publishRelayList(rows, edit(rows)).then(
    () => (end = null),
    (error: ListNotSaved) => (end = error),
  );
  for (let i = 0; end === undefined && i < 600; i++) await pass(100);
  await pass(500); // what it leads to
  return end!;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-01T12:00:00Z") });
  world = relayWorld();
  me = person();
  asked = [];
});

afterEach(async () => {
  h.signer = null;
  relayManager.disconnectAll();
  await pass(60_000);
  world.close();
  vi.useRealTimers();
});

describe("saving the relay list", () => {
  it("makes the edits on the list as another app has left it", async () => {
    world.relay(INDEXER).hold(relayList(900, ["r", OWN], ["r", ALSO_OWN]));
    await signIn();
    // Only the person's own relay knows of this one.
    world.relay(OWN).hold(relayList(60, ["r", OWN], ["r", ALSO_OWN], ["r", ELSEWHERE, "read"]));
    expect(await save((rows) => [...rows.filter((relay) => relay.url !== ALSO_OWN), ...relays(NEW)])).toBeNull();

    const saved = [["r", OWN], ["r", ELSEWHERE, "read"], ["r", NEW]];
    for (const url of [OWN, NEW, INDEXER, ...BOOTSTRAP_RELAYS]) expect(tagsOn(url)).toEqual(saved);
    expect(shown().map((relay) => relay.url)).toEqual([OWN, ELSEWHERE, NEW]);
    const kept = getUserState<RelayListEntry[]>("relay_list");
    await pass(50);
    expect(await kept).toEqual(shown());
  });

  it("does not go over a list that a silent relay may have", async () => {
    world.relay(INDEXER).hold(relayList(900, ["r", OWN], ["r", ALSO_OWN])).mood = "silent";
    await signIn();
    const error = await save((rows) => [...rows, ...relays(NEW)]);
    expect(error).toBeInstanceOf(ListNotSaved);
    expect(error!.message).toContain(new URL(INDEXER).host);
    expect(receivedAnywhere()).toEqual([]);
    expect(asked).toEqual([]);

    world.relay(INDEXER).mood = "well";
    expect(await save((rows) => [...rows, ...relays(NEW)])).toBeNull();
    expect(tagsOn(INDEXER)).toEqual([["r", OWN], ["r", ALSO_OWN], ["r", NEW]]);
  });

  it("is a first one, with every relay the form shows, once all of them say that there is none", async () => {
    await signIn();
    expect(await save((rows) => [...rows.slice(1), { url: NEW, mode: "write" }])).toBeNull();
    const saved = [...BOOTSTRAP_RELAYS.slice(1).map((url) => ["r", url]), ["r", NEW, "write"]];
    for (const url of [NEW, ...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]) expect(tagsOn(url)).toEqual(saved);
    expect(modeOf(NEW)).toBe("write");
  });

  it("is a first one also when a relay that is new on it never answers", async () => {
    world.relay(NEW).mood = "silent";
    await signIn();
    expect(await save((rows) => [...rows, ...relays(NEW)])).toBeNull();
    expect(tagsOn(INDEXER)).toHaveLength(BOOTSTRAP_RELAYS.length + 1);
  });

  it("is not sent to a relay that is new on it and only for reading", async () => {
    await signIn();
    expect(await save((rows) => [...rows, { url: NEW, mode: "read" }])).toBeNull();
    expect(tagsOn(INDEXER)).toContainEqual(["r", NEW, "read"]);
    expect(world.relay(NEW).received).toEqual([]);
    expect(modeOf(NEW)).toBe("read");
  });

  it("tells a relay that is taken off before it hangs up", async () => {
    world.relay(INDEXER).hold(relayList(900, ["r", OWN], ["r", ALSO_OWN]));
    await signIn();
    expect(modeOf(ALSO_OWN)).toBe("read+write");
    expect(await save((rows) => rows.filter((relay) => relay.url !== ALSO_OWN))).toBeNull();
    expect(tagsOn(ALSO_OWN)).toEqual([["r", OWN]]);
    expect(modeOf(ALSO_OWN)).toBeUndefined();
  });

  it("is used here also when nobody but one of their own relays took it", async () => {
    world.relay(INDEXER).hold(relayList(900, ["r", OWN]));
    for (const url of [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]) world.relay(url).refuses = "blocked: not here";
    await signIn();
    expect(await save((rows) => [...rows, { url: NEW, mode: "read" }])).toBeNull();
    expect(shown().map((relay) => relay.url)).toEqual([OWN, NEW]);
  });

  it("sends one that only this computer has, also without an edit", async () => {
    setActivePubkey(me.pubkey);
    const keeping = saveUserState(`own_list:${RELAY_LIST}`, relayList(900, ["r", OWN]));
    await pass(50);
    await keeping;
    await signIn();
    store.dispatch(setRelayList({ entries: relays(OWN), createdAt: 0 })); // as kept
    expect(receivedAnywhere()).toEqual([]);
    expect(await save((rows) => rows)).toBeNull();
    for (const url of [OWN, INDEXER, ...BOOTSTRAP_RELAYS]) expect(tagsOn(url)).toEqual([["r", OWN]]);
  });

  it("is dated from before the relays were read, however long the signer takes", async () => {
    await signIn();
    const sign = h.signer!.signEvent;
    h.signer!.signEvent = async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 40_000));
      return sign(event);
    };
    const began = now();
    expect(await save((rows) => [...rows, ...relays(NEW)])).toBeNull();
    expect(world.relay(NEW).copy(RELAY_LIST)!.created_at).toBe(began);
  });

  it("leaves no question open on the relays that it asks anew for each save", async () => {
    world.relay(INDEXER).hold(relayList(900, ["r", OWN]));
    await signIn();
    const { openRequests } = world.relay(OWN);
    expect(openRequests).toBeGreaterThan(0);
    for (const mode of ["read", "write", "read"] as const) {
      expect(await save(([own]) => [own!, { url: NEW, mode }])).toBeNull();
      await pass(20_000); // a relay may still be sent the last save until then
    }
    expect(world.relay(OWN).openRequests).toBe(openRequests);
  });

  it("works for somebody whose own relays are all gone", async () => {
    world.relay(INDEXER).hold(relayList(900, ["r", OWN], ["r", ALSO_OWN]));
    for (const url of [OWN, ALSO_OWN]) world.relay(url).mood = "down";
    await signIn();
    expect(await save(() => relays(NEW))).toBeNull();
    for (const url of [NEW, INDEXER]) expect(tagsOn(url)).toEqual([["r", NEW]]);
  });

  it("keeps what it does not know, and does not touch the other relays", async () => {
    const unknown = [["alt", "relays"], ["r", "not an address"], ["r", OWN, "read", "fast"], ["r", ALSO_OWN + "/"]];
    const list = me.sign({ kind: RELAY_LIST, created_at: now() - 900, tags: unknown, content: "a note" });
    world.relay(INDEXER).hold(list);
    await signIn();
    expect(await save((rows) => [...rows, ...relays(NEW)])).toBeNull();
    expect(tagsOn(INDEXER)).toEqual([...unknown, ["r", NEW]]);
    expect(world.relay(INDEXER).copy(RELAY_LIST)!.content).toBe("a note");
  });

  it("puts one tag in the place of two that name the same relay", async () => {
    world.relay(INDEXER).hold(relayList(900, ["r", OWN, "read"], ["r", OWN, "write"], ["r", ALSO_OWN]));
    await signIn();
    expect(await save(([own, other]) => [{ ...own!, mode: "read" }, other!])).toBeNull();
    expect(tagsOn(INDEXER)).toEqual([["r", OWN, "read"], ["r", ALSO_OWN]]);
  });

  it("signs nothing that leaves no relay", async () => {
    world.relay(INDEXER).hold(relayList(900, ["r", OWN]));
    await signIn();
    expect((await save(() => []))?.message).toBe("Must have at least one relay");
    expect(asked).toEqual([]);
  });

  it("starts from the shown relays when the list elsewhere is an empty one", async () => {
    world.relay(APP_RELAY).hold(relayList(900, ["alt", "relays"]));
    await signIn();
    expect(await save((rows) => rows)).toBeNull();
    expect(tagsOn(INDEXER)).toEqual([["alt", "relays"], ...BOOTSTRAP_RELAYS.map((url) => ["r", url])]);
  });
});

describe("unsaved edits, once the list has changed elsewhere", () => {
  const read = (url: string): RelayListEntry => ({ url, mode: "read" });
  const seen = relays(OWN, ALSO_OWN);

  it.each([
    ["none", seen, relays(OWN, ELSEWHERE), relays(OWN, ELSEWHERE)],
    ["one added", [...seen, ...relays(NEW)], relays(OWN, ELSEWHERE), relays(OWN, ELSEWHERE, NEW)],
    ["one added there too", [...seen, read(NEW)], relays(OWN, NEW), [...relays(OWN), read(NEW)]],
    ["one taken off", relays(OWN), relays(ALSO_OWN, OWN, ELSEWHERE), relays(OWN, ELSEWHERE)],
    ["one changed", [read(OWN), ...relays(ALSO_OWN)], relays(ELSEWHERE, OWN), [...relays(ELSEWHERE), read(OWN)]],
    ["one changed that is gone there", [read(OWN), ...relays(ALSO_OWN)], relays(ELSEWHERE), relays(ELSEWHERE)],
  ])("%s", (_name, wanted, newest, expected) => {
    expect(applyRelayEdits(newest, seen, wanted)).toEqual(expected);
  });

  it("are the same again on the list that has them", () => {
    const wanted = [read(OWN), ...relays(NEW)];
    expect(applyRelayEdits(wanted, seen, wanted)).toEqual(wanted);
  });
});

describe("a relay that is turned on again", () => {
  const list: RelayListEntry[] = [{ url: OWN, mode: "read" }];

  it.each([
    ["is dialed if it is on the list", list, OWN, "read"],
    ["is dialed if it is the app's own", list, APP_RELAY, "read+write"],
    ["is dialed if it stands in for a list", [], BOOTSTRAP_RELAYS[2], "read+write"],
    // Else the app would send it posts from then on.
    ["is left alone if the list does not name it", list, BOOTSTRAP_RELAYS[2], undefined],
  ] as const)("%s", async (_name, entries, url, mode) => {
    setActivePubkey(me.pubkey);
    store.dispatch({ type: "store/RESET_ALL" });
    store.dispatch(login({ pubkey: me.pubkey, signerType: "nip07" }));
    store.dispatch(setRelayList({ entries: [...entries], createdAt: 5 }));
    void saveUserState(DISABLED_KEY, []);
    const kept = async () => {
      const reading = getUserState<string[]>(DISABLED_KEY);
      await pass(50);
      return reading;
    };
    void setRelayDisabled(url, true);
    await pass(50);
    expect(store.getState().relays.disabledRelays).toEqual([url]);
    expect(await kept()).toEqual([url]);
    expect(modeOf(url)).toBeUndefined();

    void setRelayDisabled(url, false);
    await pass(50);
    expect(store.getState().relays.disabledRelays).toEqual([]);
    expect(await kept()).toEqual([]);
    expect(modeOf(url)).toBe(mode);
  });
});
