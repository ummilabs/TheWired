/** What is shown of the list while it is read and changed, what is shown while
 *  it is unknown, and what an account switch leaves behind: nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/nip44", async () => (await import("./signer")).nip44Module);
vi.mock("@/lib/nostr/loginFlow", async () => (await import("./signer")).loginFlowModule);

import { settled } from "@/__tests__/helpers/listWorld";
import { pass, person } from "@/__tests__/helpers/relayWorld";
import { saveUserState } from "@/lib/db/userStateStore";
import { APP_RELAY } from "@/lib/nostr/constants";
import { peekSaved, refreshSaved, setSaved, useSaved } from "../savedStore";
import { OWN, id, note, savedWorld, type SavedWorld } from "./savedWorld";
import { held } from "./signer";

const item = (n: number, isPublic = false) => ({ key: note(n), isPublic });
const NOTHING = { items: null, reading: false, problem: null, pending: new Map() };

let w: SavedWorld;
beforeEach(() => void (w = savedWorld()));
afterEach(() => w.end());

/** What a component sees. */
const saved = () => renderHook(() => useSaved()).result.current;
const silence = () => [OWN, APP_RELAY].forEach((url) => (w.relay(url).mood = "silent"));

describe("changes", () => {
  it("run one after the other, so two quick saves both end up in the list", async () => {
    w.hold(w.list([["e", id(9)]]));
    const both = Promise.all([setSaved(note(1), true), setSaved(note(2), true)]);
    expect([...saved().pending]).toEqual([[note(1), true], [note(2), true]]);
    expect(await settled(both)).toEqual([null, null]);
    expect(w.sent).toHaveLength(2);
    expect(w.privateTags(w.sent[1])).toEqual([["e", id(9)], ["e", id(1)], ["e", id(2)]]);
    expect(saved()).toEqual({ ...NOTHING, items: [item(2), item(1), item(9)] });
  });

  it("go on after one that failed, and that one says why", async () => {
    const asked = w.askingSigner();
    const both = Promise.all([setSaved(note(1), true), setSaved(note(2), true)]);
    await pass(1_000);
    asked[0](false);
    await pass(1_000);
    asked[1](true);
    expect(await settled(both)).toEqual(["Your signer did not sign the change.", null]);
    expect(saved().items).toEqual([item(2)]);
    expect(saved().pending.size).toBe(0);
  });

  it("are made once, however often the control is pressed meanwhile", async () => {
    const presses = [setSaved(note(1), true), setSaved(note(1), true), setSaved(note(1), false)];
    expect(await settled(Promise.all(presses))).toEqual([null, null, null]);
    expect(w.sent).toHaveLength(1);
    expect(saved().items).toEqual([item(1)]);
  });

  it("leave what is shown alone when they fail", async () => {
    w.hold(w.list([["e", id(1)]]));
    await settled(refreshSaved());
    w.refuse();
    expect(await settled(setSaved(note(1), false))).toMatch("None of your own relays took the change.");
    expect(saved().items).toEqual([item(1)]);
  });
});

describe("reading", () => {
  it("shows nothing as known until a copy was read, and publishes nothing", async () => {
    expect(saved()).toEqual(NOTHING);
    w.hold(w.list([["e", id(1)], ["e", id(2)]], { publicTags: [["e", id(3)]] }));
    const run = refreshSaved();
    expect(saved()).toMatchObject({ items: null, reading: true });
    await settled(run);
    expect(saved()).toEqual({ ...NOTHING, items: [item(2), item(1), item(3, true)] });
    expect(w.asked).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  it("says why, and never that nothing is saved, when no relay answers", async () => {
    silence();
    await settled(refreshSaved());
    expect(saved()).toMatchObject({ items: null, reading: false });
    expect(saved().problem).toMatch("No relay answered.");
  });

  it("shows this computer's copy while the relays are asked, and keeps it when they are silent", async () => {
    await settled(setSaved(note(1), true));
    w.signOut();
    w.signIn();
    silence();
    const run = refreshSaved();
    await pass(100);
    expect(saved()).toMatchObject({ items: [item(1)], reading: true });
    await settled(run);
    expect(saved()).toMatchObject({ items: [item(1)], reading: false });
    expect(saved().problem).toMatch("No relay answered.");
  });

  it("shows the public items and the reason when the signer does not open the rest", async () => {
    w.hold(w.list([["e", id(1)]], { publicTags: [["e", id(3)]] }));
    held.refuses = "open";
    await settled(refreshSaved());
    expect(saved()).toMatchObject({ items: [item(3, true)], problem: "Your signer did not open your saved items." });
    expect(held.opened).toBe(1);

    held.refuses = null;
    await settled(refreshSaved());
    expect(saved()).toMatchObject({ items: [item(1), item(3, true)], problem: null });
  });

  it("keeps showing what was read when the signer does not open a newer copy", async () => {
    w.hold(w.list([["e", id(1)]], { at: 100 }));
    await settled(refreshSaved());
    w.hold(w.list([["e", id(1)], ["e", id(2)]], { at: 200 }));
    held.refuses = "open";
    await settled(refreshSaved());
    expect(saved()).toMatchObject({ items: [item(1)], problem: "Your signer did not open your saved items." });
  });

  it("opens a newer copy that arrives while the signer is busy with the older one", async () => {
    w.hold(w.list([["e", id(1)]], { at: 100 }));
    let isOpen!: () => void;
    held.whileOpening = () => new Promise((resolve) => (isOpen = resolve));
    const read = refreshSaved();
    await pass(1_000);
    // A change that is refused brings it in, and shows nothing itself.
    w.hold(w.list([["e", id(2)]], { at: 200 }));
    Object.assign(held, { whileOpening: null, refuses: "sign" });
    expect(await settled(setSaved(note(3), true))).toBe("Your signer did not sign the change.");
    expect(saved()).toMatchObject({ items: null, reading: true });
    isOpen();
    await settled(read);
    expect(saved()).toEqual({ ...NOTHING, items: [item(2)] });
  });

  it("asks nothing of an extension or a remote signer for a menu, and the keystore only once", async () => {
    w.hold(w.list([["e", id(1)]]));
    for (const signer of ["nip07", "nip46"] as const) {
      w.signOut();
      w.signIn(w.me, signer);
      peekSaved();
      expect(saved().reading).toBe(false);
    }

    w.signOut();
    w.signIn(w.me, "tauri_keystore");
    peekSaved();
    await pass(1_000);
    expect(saved()).toMatchObject({ items: [item(1)], reading: false });
    peekSaved();
    expect(saved().reading).toBe(false);
  });
});

describe("an account switch", () => {
  const OTHER = person();

  it("shows nothing of the account that was left", async () => {
    await settled(setSaved(note(1), true));
    expect(saved().items).toEqual([item(1)]);
    w.signOut();
    expect(saved().items).toBeNull();
    w.signIn(OTHER);
    expect(saved().items).toBeNull();
  });

  it("ends what was under way: nothing is published or shown, also after coming back", async () => {
    w.hold(w.list([["e", id(1)]]));
    const changed = setSaved(note(2), true);
    const read = refreshSaved();
    w.signOut();
    w.signIn(OTHER);
    await pass(1_000);
    w.signOut();
    w.signIn();
    expect(await settled(changed)).toBeNull();
    await settled(read);
    expect(w.sent).toEqual([]);
    expect(saved()).toEqual(NOTHING);
  });

  it("does not show the outcome of a change that was already on its way to the relays", async () => {
    w.relay(OWN).onEvent = () => {
      w.signOut();
      w.signIn(OTHER);
    };
    expect(await settled(setSaved(note(1), true))).toBeNull();
    expect(w.sent).toHaveLength(1);
    expect(saved()).toEqual(NOTHING);
  });

  it("does not leave the next account waiting for the last one's signer", async () => {
    held.whileOpening = () => new Promise(() => {}); // never answers
    w.hold(w.list([["e", id(1)]]));
    void setSaved(note(2), true);
    await pass(1_000);
    expect(held.opened).toBe(1);
    w.signOut();
    held.whileOpening = null;
    w.signIn(OTHER);
    expect(await settled(setSaved(note(3), true))).toBeNull();
    expect(saved().items).toEqual([item(3)]);
  });

  it.each([
    ["somebody else", OTHER],
    ["the same person", undefined],
  ])("shows nothing of a list that was being decrypted when %s signed in", async (_, who) => {
    w.hold(w.list([["e", id(1)]], { publicTags: [["e", id(3)]] }));
    held.whileOpening = () => {
      held.whileOpening = null;
      w.signOut();
      w.signIn(who);
    };
    await settled(refreshSaved());
    expect(held.opened).toBe(1);
    expect(saved()).toEqual(NOTHING);
  });

  it("does not send the list of the one before to the signer of the next", async () => {
    const list = w.list([["e", id(1)]]);
    w.hold(list);
    await settled(saveUserState("own_list:10003", list)); // no relay has to be waited for
    const read = refreshSaved();
    w.signOut();
    w.signIn(OTHER);
    await settled(read);
    expect(held.opened).toBe(0);
    expect(saved()).toEqual(NOTHING);
  });
});
