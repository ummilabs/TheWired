/**
 * Pin list writes against made-up relays (real signatures): every tap changes
 * the newest copy. Other clients' tags and pins survive, and a list that no
 * relay took rejects, so the caller can roll back.
 *
 * How any list is read and saved is in ownListRelays.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listWorld, settled, type ListWorld, type TestSigner } from "@/__tests__/helpers/listWorld";
import { pass, person } from "@/__tests__/helpers/relayWorld";
import { getUserState, saveUserState } from "@/lib/db/userStateStore";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "@/lib/nostr/constants";
import { store } from "@/store";
import { applyPinnedNoteOp, setPinnedNotes, setRelayList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { updatePinnedNotes } from "../pinListWrite";

const h = vi.hoisted(() => ({ signer: null as TestSigner | null }));

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSigner: () => h.signer,
  getSignerTimeoutMs: () => 600_000,
  takeRelayList: () => Promise.resolve(),
}));

const OWN = "wss://own.example";
const ALSO_OWN = "wss://also-own.example";
const [, DEFAULT] = BOOTSTRAP_RELAYS as [string, string];

/** Somebody without a relay list, unless a test gives them one. */
let w: ListWorld;

const id = (c: string) => c.repeat(64);
/** As the app adds it. */
const pinOf = (c: string) => ["e", id(c), APP_RELAY];
const pinList = (tags: string[][], created_at = 500, content = "") =>
  w.me.sign({ kind: 10001, created_at, tags, content });
const pin = (c: string, on = true) => updatePinnedNotes(w.me.pubkey, { id: id(c), pin: on });
const shown = () => store.getState().identity.pinnedNoteIds;
const sent = () => w.sent.map((list) => list.tags);

beforeEach(() => {
  w = listWorld(h);
});
afterEach(() => w.end());

describe("updatePinnedNotes", () => {
  it("appends to the newest copy, keeping foreign tags and the private half", async () => {
    const theirs = [
      ["e", id("7"), "wss://their.relay", "x"],
      ["a", `30023:${id("b")}:essay`],
    ];
    w.hold(pinList(theirs, 900, "nip44-ciphertext"));
    // Redux never saw that list: the write must read it, not rebuild from ids.
    expect(shown()).toEqual([]);
    await settled(pin("1"));

    expect(sent()).toEqual([[...theirs, pinOf("1")]]);
    expect(w.sent[0].content).toBe("nip44-ciphertext");
    expect(w.sent[0].created_at).toBeGreaterThan(900);
    expect(shown()).toEqual([id("7"), id("1")]);
  });

  it("unpins by dropping the id's tags only", async () => {
    w.hold(pinList([["e", id("1")], ["e", id("2"), "wss://x"]]));
    await settled(pin("1", false));
    expect(sent()).toEqual([[["e", id("2"), "wss://x"]]]);
  });

  it("two quick taps both land: the second builds on the first", async () => {
    await settled(Promise.all([pin("1"), pin("2")]));
    expect(sent()).toEqual([[pinOf("1")], [pinOf("1"), pinOf("2")]]);
  });

  it("a pin the relays already hold settles without a publish", async () => {
    w.hold(pinList([["e", id("1")]]));
    await settled(pin("1"));
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([id("1")]);
  });

  it("rejects when no relay took the list", async () => {
    w.refuse();
    await expect(settled(pin("1"))).rejects.toThrow("No relay took the change. Try again in a moment.");
    expect(shown()).toEqual([]);
  });

  it("rejects when no relay of the person's own answers: other apps save the list there", async () => {
    w.useRelays(OWN);
    w.hold(pinList([["e", id("7")]]), APP_RELAY);
    w.relay(OWN).mood = "silent";
    await expect(settled(pin("1"))).rejects.toThrow("None of your own relays answered.");
    expect(sent()).toEqual([]);
  });

  it("an unpin with no list anywhere publishes nothing, never an empty list", async () => {
    await settled(pin("1", false));
    expect(sent()).toEqual([]);
  });

  it("does not start a list over while a relay that may hold one is silent", async () => {
    w.useRelays(OWN, ALSO_OWN);
    w.relay(ALSO_OWN).mood = "silent";
    // An unpin finds nothing to take out, but the pin may be on that relay.
    for (const on of [true, false]) {
      await expect(settled(pin("1", on))).rejects.toThrow(
        "No answer from also-own.example. Try again later, or turn it off in Settings.",
      );
    }
    expect(sent()).toEqual([]);

    w.relay(ALSO_OWN).hold(pinList([["e", id("7")]])).mood = "well";
    await settled(pin("1"));
    expect(sent()).toEqual([[["e", id("7")], pinOf("1")]]);
  });

  it("one that ends after another account signed in leaves that one's pins alone", async () => {
    w.relay(DEFAULT).thinksFor = 1_000;
    w.hold(pinList([["e", id("7")]]));
    const run = pin("1");
    await pass(100);
    w.leave();
    w.signIn(person());
    await expect(settled(run)).rejects.toThrow("Another account is signed in now.");
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([]);
  });

  it("leaves no question open at a relay", async () => {
    await settled(pin("1"));
    await pass(60_000);
    for (const url of BOOTSTRAP_RELAYS) expect(w.relay(url).openRequests).toBe(0);
  });
});

describe("pins that an earlier version kept", () => {
  beforeEach(() => settled(saveUserState("pinned_notes", [id("7"), id("8")])));

  it("are on the first list, once every relay has said that there is none", async () => {
    await settled(pin("1"));
    expect(sent()).toEqual([[["e", id("7")], ["e", id("8")], pinOf("1")]]);
    expect(shown()).toEqual([id("7"), id("8"), id("1")]);
  });

  it("were on a list, which a relay that cannot be reached may have", async () => {
    w.lose(DEFAULT);
    await expect(settled(pin("1"))).rejects.toThrow("No answer from relay.damus.io.");
    expect(w.asked).toEqual([]);
  });

  it("do not come back once the last one was taken off", async () => {
    await settled(saveUserState("pinned_notes", [id("7")]));
    await settled(pin("7", false));
    expect(await settled(getUserState("pinned_notes"))).toEqual([]);
    expect(sent()).toEqual([]); // there was no list, and there is nothing to put on one
  });
});

describe("which relays are asked", () => {
  it("not one the person only reads from: their list does not live there", async () => {
    store.dispatch(
      setRelayList({
        entries: [{ url: OWN, mode: "write" }, { url: "wss://news.example", mode: "read" }],
        createdAt: 200,
      }),
    );
    await settled(pin("1"));
    await pass(1_000);
    expect(w.sentTo(w.sent[0]).sort()).toEqual([APP_RELAY, OWN].sort());
    expect(w.relay("wss://news.example").requests).toBe(0);
  });

  it("not an indexer, which keeps no such list, also when the person has listed it", async () => {
    const [INDEXER] = INDEXER_RELAYS as [string];
    w.useRelays(INDEXER);
    await settled(pin("1"));
    expect(sent()).toEqual([[pinOf("1")]]);
    expect(w.relay(INDEXER).requests).toBe(0);
  });

  it("none when the person has turned off all of them, and they are told", async () => {
    store.dispatch(setDisabledRelays(BOOTSTRAP_RELAYS));
    await expect(settled(pin("1"))).rejects.toThrow("All of your relays are turned off in Settings → Relays.");
    w.useRelays(OWN);
    store.dispatch(setDisabledRelays([OWN]));
    await expect(settled(pin("1"))).rejects.toThrow("All of your own relays are turned off in Settings → Relays.");
    expect(sent()).toEqual([]);
  });
});

describe("optimistic pin state", () => {
  it("an optimistic flip keeps the list's created_at, so the real list still lands", () => {
    store.dispatch(setPinnedNotes({ noteIds: [], createdAt: 900 }));
    store.dispatch(applyPinnedNoteOp({ id: id("1"), pin: true }));
    expect(store.getState().identity.pinnedNoteIds).toEqual([id("1")]);
    expect(store.getState().identity.pinnedNotesCreatedAt).toBe(900);
    // The relay's copy (same created_at, more pins) is adopted, not ignored.
    store.dispatch(setPinnedNotes({ noteIds: [id("7"), id("1")], createdAt: 900 }));
    expect(store.getState().identity.pinnedNoteIds).toEqual([id("7"), id("1")]);
  });

  it("a rolled-back unpin puts the pin back in its place", () => {
    store.dispatch(setPinnedNotes({ noteIds: [id("1"), id("2"), id("3")], createdAt: 900 }));
    store.dispatch(applyPinnedNoteOp({ id: id("1"), pin: false }));
    expect(store.getState().identity.pinnedNoteIds).toEqual([id("2"), id("3")]);
    store.dispatch(applyPinnedNoteOp({ id: id("1"), pin: true, at: 0 }));
    expect(store.getState().identity.pinnedNoteIds).toEqual([id("1"), id("2"), id("3")]);
  });

  it("a new pin goes to the end (newest)", () => {
    store.dispatch(setPinnedNotes({ noteIds: [id("1")], createdAt: 900 }));
    store.dispatch(applyPinnedNoteOp({ id: id("2"), pin: true }));
    expect(store.getState().identity.pinnedNoteIds).toEqual([id("1"), id("2")]);
  });
});
