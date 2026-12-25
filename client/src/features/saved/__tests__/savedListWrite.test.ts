/**
 * Saved list writes against made-up relays (real signatures and NIP-44). The
 * list is shared with other clients, and most of it is encrypted: a half that
 * was not opened is unknown, and nothing is published over it.
 *
 * How any list is read and saved is in ownListRelays.test.ts, what a change does
 * before it is known where the lists live in relayListSearch.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/nip44", async () => (await import("./signer")).nip44Module);
vi.mock("@/lib/nostr/loginFlow", async () => (await import("./signer")).loginFlowModule);

import { settled } from "@/__tests__/helpers/listWorld";
import { pass, person } from "@/__tests__/helpers/relayWorld";
import { getUserState, saveUserState } from "@/lib/db/userStateStore";
import { APP_RELAY, INDEXER_RELAYS } from "@/lib/nostr/constants";
import { relayManager } from "@/lib/nostr/relayManager";
import { store } from "@/store";
import { setRelayList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { openSavedList, writeSaved } from "../savedListWrite";
import { OWN, id, note, savedWorld, type SavedWorld } from "./savedWorld";
import { held } from "./signer";

let w: SavedWorld;
beforeEach(() => void (w = savedWorld()));
afterEach(() => w.end());

const save = (key: string) => settled(writeSaved(w.me.pubkey, key, true));
const remove = (key: string) => settled(writeSaved(w.me.pubkey, key, false));

/** The only list that was sent, as its two halves. */
function sent() {
  expect(w.sent).toHaveLength(1);
  const [list] = w.sent;
  return { list, publicTags: list.tags, privateTags: w.privateTags(list) };
}

/** `run` fails with a message for the person, and nothing was sent. */
async function refuses(run: Promise<unknown>, message: string | RegExp) {
  await expect(run).rejects.toThrow(message);
  await expect(run).rejects.toMatchObject({ name: "ListNotSaved" });
  expect(w.sent).toEqual([]);
}

describe("saving and removing", () => {
  it("starts a list for a person who has none, with the item in the encrypted half only", async () => {
    await save(note(1));
    const { list, publicTags, privateTags } = sent();
    expect(list).toMatchObject({ kind: 10003, pubkey: w.me.pubkey });
    expect(publicTags).toEqual([]);
    expect(privateTags).toEqual([["e", id(1)]]);
    expect(list.content).not.toContain(id(1));
    expect(w.sentTo(list).sort()).toEqual([APP_RELAY, OWN].sort());
    expect(await settled(getUserState("own_list:10003"))).toEqual(list); // for the next session
  });

  it("keeps other clients' items and tags it does not know, in both halves and in their place", async () => {
    const publicTags = [["title", "Mine"], ["e", id(2), "wss://r.example"], ["t", "nostr"]];
    const privateTags = [["r", "https://example.com", "x"], ["e", "not-an-id"], ["a", `30023:${id(9)}:essay`], []];
    w.hold(w.list(privateTags, { publicTags }));
    const list = await save(note(1));
    expect(sent()).toMatchObject({ publicTags, privateTags: [...privateTags, ["e", id(1)]] });
    expect(list).toEqual({ publicTags, privateTags: [...privateTags, ["e", id(1)]] });
  });

  it("removes an item from both halves and leaves the rest alone", async () => {
    w.hold(w.list([["e", id(1)], ["t", "a"]], { publicTags: [["e", id(1), "wss://r.example"], ["e", id(2)]] }));
    await remove(note(1));
    expect(sent()).toMatchObject({ publicTags: [["e", id(2)]], privateTags: [["t", "a"]] });
  });

  it("can empty a list it has read", async () => {
    w.hold(w.list([["e", id(1)]]));
    await remove(note(1));
    expect(sent().list).toMatchObject({ tags: [], content: "" });
  });

  it("publishes nothing when the list says so already", async () => {
    w.hold(w.list([["e", id(1)]], { publicTags: [["e", id(2)]] }));
    await save(note(1));
    await save(note(2));
    await remove(note(3));
    expect(w.asked).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  it("sends a list that only this computer has to the relays, although it says so already", async () => {
    await settled(saveUserState("own_list:10003", w.list([["e", id(1)]])));
    await save(note(1));
    expect(sent().privateTags).toEqual([["e", id(1)]]);
  });
});

describe("the copy a change is made on", () => {
  it("is what the last change left, though the relays do not serve it, and is not decrypted again", async () => {
    w.hold(w.list([["e", id(1)]]));
    await save(note(2));
    await save(note(3));
    expect(w.privateTags(w.sent[1])).toEqual([["e", id(1)], ["e", id(2)], ["e", id(3)]]);
    expect(held.opened).toBe(1);
  });

  it("is the one another device saves while the signer is busy", async () => {
    w.hold(w.list([["e", id(1)]], { at: 100 }));
    const asked = w.askingSigner();
    const saving = writeSaved(w.me.pubkey, note(2), true);
    await pass(1_000);
    w.hold(w.list([["e", id(1)], ["e", id(5)]], { at: 200 }));
    await pass(1_000);
    asked[0](true);
    await pass(1_000);
    asked[1](true);
    const list = await settled(saving);
    expect(sent().privateTags).toEqual([["e", id(1)], ["e", id(5)], ["e", id(2)]]);
    expect(list.privateTags).toEqual(sent().privateTags);
  });
});

it("the list lives on the person's write relays and the app relay, nowhere else", async () => {
  const [READ_ONLY, INDEXER] = ["wss://read-only.example", INDEXER_RELAYS[0]];
  const entries = [
    { url: OWN, mode: "read+write" as const },
    { url: READ_ONLY, mode: "read" as const },
  ];
  store.dispatch(setRelayList({ entries, createdAt: 200 }));
  for (const url of [READ_ONLY, INDEXER]) relayManager.connect(url);
  for (const url of [READ_ONLY, INDEXER]) w.relay(url).hold(w.list([["e", id(9)]]));
  await save(note(1));
  expect(sent().privateTags).toEqual([["e", id(1)]]);
  expect(w.sentTo(w.sent[0]).sort()).toEqual([APP_RELAY, OWN].sort());
});

describe("a list that is not known", () => {
  it("stays as it is when only the app relay answers", async () => {
    w.hold(w.list([["e", id(1)]]), APP_RELAY);
    w.relay(OWN).mood = "silent";
    await refuses(save(note(2)), "None of your own relays answered.");
  });

  it("is not taken for empty while a relay it could be on is silent, and the relay is named", async () => {
    w.relay(APP_RELAY).mood = "silent";
    await refuses(save(note(1)), `No answer from ${APP_RELAY.replace(/^wss?:\/\//, "")}. Try again later`);
  });

  it("nor when all of the person's own relays are turned off: nobody has asked them", async () => {
    w.hold(w.list([["e", id(1)]]), APP_RELAY);
    store.dispatch(setDisabledRelays([OWN]));
    await refuses(save(note(2)), "All of your own relays are turned off in Settings → Relays.");
  });

  it("stays as it is when the encrypted half cannot be opened", async () => {
    w.hold(w.list([["e", id(1)]]));
    held.refuses = "open";
    await refuses(save(note(2)), "Your signer did not open your saved items.");
    held.refuses = null;
    await save(note(2)); // the signer is asked again
    expect(sent().privateTags).toEqual([["e", id(1)], ["e", id(2)]]);
  });

  it("stays as it is when the encrypted half is in another form", async () => {
    w.hold(w.list([], { content: "c2VjcmV0?iv=aXY=" }));
    await refuses(save(note(1)), /in an older way/);
    expect(held.opened).toBe(0);
    w.hold(w.list([], { content: w.seal(`{"items":[]}`), at: 2_000 }));
    await refuses(save(note(1)), /in a form this app cannot read/);
  });
});

describe("the signer", () => {
  it.each(["sign", "encrypt"] as const)("can refuse to %s, and nothing changes", async (step) => {
    held.refuses = step === "encrypt" ? "seal" : "sign";
    await refuses(save(note(1)), "Your signer did not sign the change.");
  });

  it("is asked once by two readers of one copy", async () => {
    const list = w.list([["e", id(1)]], { publicTags: [["e", id(2)]] });
    const both = await Promise.all([openSavedList(w.me.pubkey, list), openSavedList(w.me.pubkey, list)]);
    const opened = { publicTags: [["e", id(2)]], privateTags: [["e", id(1)]] };
    expect(both).toEqual([opened, opened]);
    expect(held.opened).toBe(1);
  });
});

describe("another account signs in meanwhile", () => {
  const next = person();

  it.each([
    ["answers", null],
    ["does not open it", "open"],
  ] as const)("ends the change while the list is decrypted: the signer %s, and the next one gets none of it", async (_, no) => {
    w.hold(w.list([["e", id(1)]]));
    held.whileOpening = () => {
      w.signOut();
      w.signIn(next);
      held.refuses = no;
    };
    await refuses(save(note(2)), "Another account is signed in now.");
    expect(held.sealed).toBe(0);
    expect(w.asked).toEqual([]);
  });

  it("ends it while the new list is encrypted", async () => {
    held.whileSealing = () => {
      w.signOut();
      w.signIn(next);
      held.refuses = "seal";
    };
    await refuses(save(note(1)), "Another account is signed in now.");
    expect(w.asked).toEqual([]);
  });

  it("ends it while the change is signed", async () => {
    w.whileSigning(() => {
      w.signOut();
      w.signIn(next);
    });
    await refuses(save(note(1)), "Another account is signed in now.");
  });

  it("does not hand it what was opened for the one before, also when it has copied the list", async () => {
    const theirs = w.list([["e", id(1)]]);
    w.hold(theirs);
    await save(note(2));
    const secret = w.sent[0].content;
    w.signOut();
    w.signIn(next);
    w.relay(OWN).hold(next.sign({ kind: 10003, created_at: 1_000, content: secret }));
    await expect(settled(writeSaved(next.pubkey, note(3), true))).rejects.toThrow("Your signer did not open");
    expect(w.sent).toHaveLength(1);
  });
});

describe("the size of a list", () => {
  const full = Array.from({ length: 400 }, (_, i) => ["e", id(i + 1)]);

  it("ends at 400 items: one more is refused with what to do about it, and none is dropped for it", async () => {
    w.hold(w.list(full));
    await refuses(
      save(note(999)),
      "You have reached the limit of 400 saved items. Remove some on your profile, under Saved, then try again.",
    );
    await remove(note(1));
    expect(sent().privateTags).toEqual(full.slice(1));
  });

  it("does not keep anything from being removed when another client went past it", async () => {
    w.hold(w.list([...full, ["e", id(401)], ["e", id(402)]]));
    await remove(note(1));
    expect(sent().privateTags).toHaveLength(401);
  });

  it("ends at what can be encrypted, counted in bytes", async () => {
    const long = Array.from({ length: 21 }, (_, i) => ["a", `30023:${id(9)}:${i}${"é".repeat(1_400)}`]);
    w.hold(w.list(long));
    await refuses(save(note(1)), /no room for more saved items\. Remove some on your profile/);
  });
});
