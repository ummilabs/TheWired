/** The queue changes go through, what is shown while the list is unknown, and
 *  what an account switch leaves behind: nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/constants", async () => (await import("./fakeRelays")).constantsModule);
vi.mock("@/lib/nostr/relayManager", async () => (await import("./fakeRelays")).relayManagerModule);
vi.mock("@/lib/nostr/publish", async () => (await import("./fakeRelays")).publishModule);
vi.mock("@/lib/nostr/nip44", async () => (await import("./fakeRelays")).nip44Module);
vi.mock("@/lib/db/userStateStore", async () => (await import("./fakeRelays")).userStateModule);

import { store } from "@/store";
import { login, logout, setRelayList, type SignerType } from "@/store/slices/identitySlice";
import { fake, makeList, privateTagsOf, resetFake } from "./fakeRelays";
import { peekSaved, refreshSaved, setSaved, useSaved } from "../savedStore";

const OWN = "wss://own.test";
const id = (n: number) => n.toString(16).padStart(64, "0");
const note = (n: number) => `e:${id(n)}`;
const item = (n: number, isPublic = false) => ({ key: note(n), isPublic });

function signIn(pubkey = fake.pubkey, signerType: SignerType = "nip07") {
  fake.active = pubkey;
  store.dispatch(login({ pubkey, signerType }));
  store.dispatch(setRelayList({ entries: [{ url: OWN, mode: "read+write" }], createdAt: 1 }));
}

function signOut() {
  fake.active = null;
  store.dispatch(logout());
}

/** What a component sees, after everything that was started has run. */
const saved = () => renderHook(() => useSaved()).result.current;

beforeEach(() => {
  signOut();
  resetFake();
  signIn();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("changes", () => {
  it("run one after the other, so two quick saves both end up in the list", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(9)]]) };
    const both = Promise.all([setSaved(note(1), true), setSaved(note(2), true)]);
    expect([...saved().pending]).toEqual([[note(1), true], [note(2), true]]);
    expect(await both).toEqual([null, null]);
    expect(fake.published).toHaveLength(2);
    expect(privateTagsOf(fake.published[1].event)).toEqual([["e", id(9)], ["e", id(1)], ["e", id(2)]]);
    expect(saved()).toEqual({ items: [item(2), item(1), item(9)], reading: false, problem: null, pending: new Map() });
  });

  it("go on after one that failed, and that one says why", async () => {
    fake.beforeSign = () => {
      fake.refuses = fake.signs === 1 ? "sign" : null;
    };
    const both = Promise.all([setSaved(note(1), true), setSaved(note(2), true)]);
    expect(await both).toEqual(["Your signer did not sign the change.", null]);
    expect(saved().items).toEqual([item(2)]);
    expect(saved().pending.size).toBe(0);
  });

  it("are made once, however often the control is pressed meanwhile", async () => {
    const presses = [setSaved(note(1), true), setSaved(note(1), true), setSaved(note(1), false)];
    expect(await Promise.all(presses)).toEqual([null, null, null]);
    expect(fake.published).toHaveLength(1);
    expect(saved().items).toEqual([item(1)]);
  });

  it("leave what is shown alone when they fail", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    await act(refreshSaved);
    fake.relays[OWN].accepts = false;
    fake.relays["wss://app.test"] = { accepts: false };
    expect(await setSaved(note(1), false)).toMatch("No relay took the change.");
    expect(saved().items).toEqual([item(1)]);
  });
});

describe("reading", () => {
  it("shows nothing as known until a copy was read", async () => {
    expect(saved()).toEqual({ items: null, reading: false, problem: null, pending: new Map() });
    fake.relays[OWN] = { list: makeList([["e", id(1)], ["e", id(2)]], { publicTags: [["e", id(3)]] }) };
    const run = refreshSaved();
    expect(saved()).toMatchObject({ items: null, reading: true });
    await run;
    expect(saved()).toMatchObject({ items: [item(2), item(1), item(3, true)], reading: false, problem: null });
  });

  it("says why, and never that nothing is saved, when no relay answers", async () => {
    vi.useFakeTimers();
    for (const url of [OWN, "wss://app.test"]) fake.relays[url] = { answers: false };
    const run = refreshSaved();
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    expect(saved()).toMatchObject({ items: null, reading: false });
    expect(saved().problem).toMatch("No relay answered.");
  });

  it("shows this computer's copy while the relays are asked, and keeps it when they are silent", async () => {
    await setSaved(note(1), true);
    signOut();
    signIn();
    vi.useFakeTimers();
    for (const url of [OWN, "wss://app.test"]) fake.relays[url] = { answers: false };
    const run = refreshSaved();
    await vi.advanceTimersByTimeAsync(100);
    expect(saved()).toMatchObject({ items: [item(1)], reading: true });
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    expect(saved()).toMatchObject({ items: [item(1)], reading: false });
    expect(saved().problem).toMatch("No relay answered.");
  });

  it("shows the public items and the reason when the signer does not open the rest", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { publicTags: [["e", id(3)]] }) };
    fake.refuses = "decrypt";
    await refreshSaved();
    expect(saved()).toMatchObject({ items: [item(3, true)], problem: "Your signer did not open your saved items." });
    expect(fake.decrypts).toBe(1);

    fake.refuses = null;
    await refreshSaved();
    expect(saved()).toMatchObject({ items: [item(1), item(3, true)], problem: null });
  });

  it("keeps showing what was read when the signer does not open a newer copy", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]], { at: 100 }) };
    await refreshSaved();
    fake.relays[OWN] = { list: makeList([["e", id(1)], ["e", id(2)]], { at: 200 }) };
    fake.refuses = "decrypt";
    await refreshSaved();
    expect(saved()).toMatchObject({ items: [item(1)], problem: "Your signer did not open your saved items." });
  });

  it("asks nothing of an extension or a remote signer for a menu, and the keystore only once", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    for (const signer of ["nip07", "nip46"] as const) {
      signOut();
      signIn(fake.pubkey, signer);
      peekSaved();
      expect(saved().reading).toBe(false);
    }

    signOut();
    signIn(fake.pubkey, "tauri_keystore");
    peekSaved();
    await vi.waitFor(() => expect(saved()).toMatchObject({ items: [item(1)], reading: false }));
    peekSaved();
    expect(saved().reading).toBe(false);
  });
});

describe("an account switch", () => {
  const OTHER = id(77);

  it("shows nothing of the account that was left", async () => {
    await setSaved(note(1), true);
    expect(saved().items).toEqual([item(1)]);
    signOut();
    expect(saved().items).toBeNull();
    signIn(OTHER);
    expect(saved().items).toBeNull();
  });

  it("ends what was under way: nothing is published or shown, also after coming back", async () => {
    fake.relays[OWN] = { list: makeList([["e", id(1)]]) };
    const changed = setSaved(note(2), true);
    const read = refreshSaved();
    signOut();
    signIn(OTHER);
    signOut();
    signIn();
    expect(await changed).toBeNull();
    await read;
    expect(fake.published).toEqual([]);
    expect(saved()).toEqual({ items: null, reading: false, problem: null, pending: new Map() });
  });

  it("does not show the outcome of a change that was already on its way to the relays", async () => {
    fake.beforeAccept = () => {
      signOut();
      signIn(OTHER);
    };
    expect(await setSaved(note(1), true)).toBeNull();
    expect(saved()).toEqual({ items: null, reading: false, problem: null, pending: new Map() });
    expect([...fake.rows.keys()].filter((row) => row.startsWith(OTHER))).toEqual([]);
  });

  it("does not leave the next account waiting for the last one's signer", async () => {
    let answer = () => {};
    fake.beforeSign = () => (fake.signs === 1 ? new Promise<void>((resolve) => (answer = resolve)) : undefined);
    const stuck = setSaved(note(1), true);
    await vi.waitFor(() => expect(fake.signs).toBe(1));
    signOut();
    signIn();
    expect(await setSaved(note(2), true)).toBeNull();
    expect(privateTagsOf(fake.published[0].event)).toEqual([["e", id(2)]]);
    answer();
    expect(await stuck).toBeNull();
    expect(fake.published).toHaveLength(1);
    expect(saved().items).toEqual([item(2)]);
  });
});
