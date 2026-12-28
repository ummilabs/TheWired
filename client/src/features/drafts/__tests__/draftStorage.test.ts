import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { SpaceChannel } from "@/types/space";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);
const SEALED_SPACE = `e2e1-${"0123456789abcdef".repeat(2)}`;

/** The running app's own database module, so that a read here waits its turn. */
let database: typeof import("@/lib/db/database");

/** The app started again: new modules, the same disk. */
async function start(account: string | null) {
  vi.resetModules();
  // Who is signed in, and the channels, are all the storage reads from the store.
  // Mocked here and not at the top, so that every start gets a store of its own.
  vi.doMock("@/store", async () => {
    const { configureStore } = await import("@reduxjs/toolkit");
    const { identitySlice } = await import("@/store/slices/identitySlice");
    const { spacesSlice } = await import("@/store/slices/spacesSlice");
    return { store: configureStore({ reducer: { identity: identitySlice.reducer, spaces: spacesSlice.reducer } }) };
  });
  database = await import("@/lib/db/database");
  const { store } = await import("@/store");
  const { login } = await import("@/store/slices/identitySlice");
  const { setActiveChannel, setChannels } = await import("@/store/slices/spacesSlice");
  const drafts = await import("../messageDrafts");
  const storage = await import("../draftStorage");
  const signIn = (pubkey: string) => void store.dispatch(login({ pubkey, signerType: "nip07" }));
  if (account) signIn(account);
  /** The channels of a space: `*` marks its default one, `notes` is of that type. */
  const channels = (spaceId: string, ...ids: string[]) =>
    void store.dispatch(setChannels({
      spaceId,
      channels: ids.map((id) => ({ id: id.replace("*", ""), type: id === "notes" ? "notes" : "chat", isDefault: id.endsWith("*") }) as SpaceChannel),
    }));
  const open = (channel: string) => void store.dispatch(setActiveChannel(channel));
  const at = (conversation: string, who = ME) => drafts.draftKey(who, conversation);
  const write = (conversation: string, text: string, who = ME) =>
    drafts.putDraft(at(conversation, who), { ...drafts.draftAt(""), text });
  const read = (conversation: string, who = ME) => drafts.draftAt(at(conversation, who)).text;
  return { ...drafts, ...storage, store, signIn, channels, open, at, write, read };
}

/** What is on the disk, once everything asked of it before has been done. */
const rows = async () => (await (await database.getDB()).getAll("user_state")) as { key: string; data: { text: string } }[];
const texts = async () => Object.fromEntries((await rows()).map((r) => [r.key.replace(ME, "me").replace(OTHER, "other"), r.data.text]));
/** Long enough for a save to come round. */
const aMoment = async () => {
  await rows();
  vi.advanceTimersByTime(500);
  await rows();
};

/** Tabs of one browser: what one of them says, the others hear. */
const said: { key: string; text: string }[] = [];
class Tabs {
  static open = new Set<Tabs>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor() {
    Tabs.open.add(this);
  }
  postMessage(data: (typeof said)[number]) {
    said.push(data);
    for (const tab of Tabs.open) if (tab !== this) tab.onmessage?.({ data });
  }
}

beforeEach(async () => {
  said.length = 0;
  Tabs.open.clear();
  vi.stubGlobal("BroadcastChannel", Tabs);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  localStorage.clear();
  await start(null);
  await (await database.getDB()).clear("user_state");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("unsent messages across restarts", () => {
  it("are there again, each in its conversation, with their mentions, emojis and GIF", async () => {
    const first = await start(ME);
    first.startDraftStorage();
    const gif = { id: "g", title: "", url: "https://gif.test/g", previewUrl: "https://gif.test/p", width: 1, height: 1 };
    first.putDraft(first.at("chat:space:general"), {
      text: "hi @Ana :wave:",
      mentions: new Map([["Ana", OTHER]]),
      emojis: new Map([["wave", "https://emoji.test/wave"]]),
      gif,
    });
    first.write("dm:" + OTHER, "for you");
    await aMoment();

    const second = await start(ME);
    second.startDraftStorage();
    await rows();
    expect(second.draftAt(second.at("chat:space:general"))).toMatchObject({
      text: "hi @Ana :wave:",
      mentions: new Map([["Ana", OTHER]]),
      emojis: new Map([["wave", "https://emoji.test/wave"]]),
      gif,
    });
    expect(second.read("dm:" + OTHER)).toBe("for you");
  });

  it("come in front of what was typed before they were read", async () => {
    const first = await start(ME);
    first.startDraftStorage();
    first.write("chat:space", "from yesterday");
    await aMoment();

    const second = await start(ME);
    second.write("chat:space", "from now");
    second.startDraftStorage();
    await rows();
    expect(second.read("chat:space")).toBe("from yesterday\nfrom now");
    await aMoment();
    expect(await texts()).toEqual({ "me:draft:chat:space": "from yesterday\nfrom now" });
  });

  it("typed before the saving started are saved too", async () => {
    const app = await start(ME);
    app.write("chat:space", "early");
    app.startDraftStorage();
    await aMoment();
    expect(await texts()).toEqual({ "me:draft:chat:space": "early" });
  });

  it("are read past rows that are damaged or not from this version", async () => {
    const app = await start(ME);
    const useless: unknown[] = [undefined, null, 7, "text", {}, { text: { a: 1 } }, { text: "", gif: "a.gif" }];
    const db = await database.getDB();
    for (const [i, data] of useless.entries()) await db.put("user_state", { key: app.at(`chat:${i}`), data, _cachedAt: 1 });
    await db.put("user_state", { key: app.at("chat:8"), data: { text: "hi @Ana", mentions: { Ana: OTHER }, gif: 3 }, _cachedAt: 1 });
    await db.put("user_state", { key: app.at("chat:9"), data: { text: "whole", mentions: new Map(), emojis: new Map(), gif: null }, _cachedAt: 1 });

    app.startDraftStorage();
    await rows();
    expect(app.draftKeys()).toEqual([app.at("chat:8"), app.at("chat:9")]);
    expect(app.read("chat:9")).toBe("whole");
    expect(app.draftAt(app.at("chat:8"))).toMatchObject({ text: "hi @Ana", mentions: new Map(), emojis: new Map(), gif: null });
    // A newer version may still know what to do with the others.
    await aMoment();
    expect((await rows()).map((r) => r.data)).toMatchObject(useless.concat({ text: "hi @Ana" }, { text: "whole" }));

    // Until something is written in their place.
    app.write("chat:0", "new");
    app.write("chat:1", "never mind");
    app.write("chat:1", "");
    await aMoment();
    expect(await rows()).toHaveLength(8);
    expect((await rows())[0]).toMatchObject({ key: app.at("chat:0"), data: { text: "new" } });
    expect(said).toMatchObject([{ key: app.at("chat:1"), text: "" }]);
  });

  // Which spaces are still there may be known before the drafts have been read.
  it("are not brought back into a space that is gone, and leave the disk", async () => {
    const first = await start(ME);
    first.startDraftStorage();
    first.write("chat:gone:general", "to nobody");
    first.write("chat:left-and-joined:general", "to nobody either");
    first.write("chat:gone-not:general", "stays");
    await aMoment();
    const second = await start(ME);
    second.forgetDrafts(second.at("chat:gone"));
    second.forgetDrafts(second.at("chat:left-and-joined"));
    second.write("chat:left-and-joined:general", "back again");
    second.startDraftStorage();
    await aMoment();
    await aMoment();
    expect(await texts()).toEqual({
      "me:draft:chat:gone-not:general": "stays",
      "me:draft:chat:left-and-joined:general": "back again",
    });
    expect(second.read("chat:gone:general")).toBe("");
    expect(second.read("chat:left-and-joined:general")).toBe("back again");
  });

  it("are read as well for an account that signs in after everybody logged out", async () => {
    const first = await start(OTHER);
    first.startDraftStorage();
    first.write("chat:space", "written in another tab", OTHER);
    await aMoment();
    const second = await start(ME);
    second.startDraftStorage();
    second.write("chat:space", "mine");
    second.forgetDrafts();
    expect(second.draftKeys()).toEqual([]);
    second.signIn(OTHER);
    await rows();
    expect(second.read("chat:space", OTHER)).toBe("written in another tab");
  });

  it("are read when an account signs in later, and only that account's", async () => {
    const first = await start(ME);
    first.startDraftStorage();
    first.write("chat:space", "mine");
    first.write("chat:space", "theirs", OTHER);
    await aMoment();

    const second = await start(null);
    second.startDraftStorage();
    await rows();
    expect(second.draftKeys()).toEqual([]);
    second.signIn(ME);
    await rows();
    expect(second.draftKeys()).toEqual([second.at("chat:space")]);
    expect(second.read("chat:space")).toBe("mine");
  });

  it("are not saved over and over, but never more than a moment behind", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    await rows();
    const saves = vi.spyOn(IDBDatabase.prototype, "transaction");
    const saved = () => saves.mock.calls.filter(([, mode]) => mode === "readwrite").length;
    for (let i = 0; i < 12; i++) {
      app.write("chat:space", "x".repeat(i + 1));
      vi.advanceTimersByTime(50);
    }
    expect(await texts()).toEqual({ "me:draft:chat:space": "x".repeat(10) });
    expect(saved()).toBe(1);
    app.flushDrafts();
    await rows();
    expect(saved()).toBe(2);
    app.flushDrafts();
    await rows();
    expect(saved()).toBe(2);
    expect(await texts()).toEqual({ "me:draft:chat:space": "x".repeat(12) });
  });

  it("are saved when the page goes away", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.write("chat:space", "last words");
    window.dispatchEvent(new Event("beforeunload"));
    // The apps of the tests before this one save what they had as well.
    expect(await texts()).toMatchObject({ "me:draft:chat:space": "last words" });
  });

  it("leave the disk when the text is deleted", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.write("chat:space", "never mind");
    await aMoment();
    app.write("chat:space", "");
    await aMoment();
    expect(await rows()).toEqual([]);
  });

  it("for an encrypted space stay in memory: nothing of them reaches the disk", async () => {
    const app = await start(ME);
    app.write(`chat:${SEALED_SPACE}:general`, "sealed secret");
    app.startDraftStorage();
    app.write(`chat:${SEALED_SPACE}`, "sealed secret");
    app.write("chat:space", "open");
    app.flushDrafts();
    await aMoment();
    expect(await texts()).toEqual({ "me:draft:chat:space": "open" });
    expect(JSON.stringify({ ...localStorage })).not.toContain("sealed secret");
    expect(app.read(`chat:${SEALED_SPACE}:general`)).toBe("sealed secret");
  });

  it("written by nobody are not kept: no logout would ever clear them", async () => {
    const app = await start(null);
    app.startDraftStorage();
    app.putDraft(app.draftKey(null, "dm:" + OTHER), { ...app.draftAt(""), text: "signed out" });
    await aMoment();
    expect(await rows()).toEqual([]);
  });
});

/** Press send in `conversation`; the test decides how it ends. */
async function send(app: Awaited<ReturnType<typeof start>>, conversation: string) {
  const { createElement } = await import("react");
  const { Provider } = await import("react-redux");
  let end!: { arrive: () => void; fail: () => void };
  const sent = new Promise<void>((resolve, reject) => { end = { arrive: resolve, fail: () => reject(new Error("no")) }; });
  const { result, unmount } = renderHook(() => app.useComposer(conversation, null, undefined, { current: null }), {
    wrapper: ({ children }) => createElement(Provider, { store: app.store, children }),
  });
  act(() => result.current.handOver(sent));
  expect(result.current.value).toBe("");
  unmount();
  return end;
}

describe("a message on its way out", () => {
  it("is on the disk until it is known to be out, so quitting meanwhile loses nothing", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.write("chat:space", "first");
    const first = await send(app, "chat:space");
    app.write("chat:space", "second");
    const second = await send(app, "chat:space");
    app.write("chat:space", "third");
    await aMoment();
    expect(await texts()).toEqual({ "me:draft:chat:space": "first\nsecond\nthird" });

    first.arrive();
    await aMoment();
    expect(await texts()).toEqual({ "me:draft:chat:space": "second\nthird" });
    expect(app.read("chat:space")).toBe("third");

    second.fail();
    await aMoment();
    expect(app.read("chat:space")).toBe("second\nthird");
    expect(await texts()).toEqual({ "me:draft:chat:space": "second\nthird" });
  });

  it.each([[[0, 1, 2]], [[0, 2, 1]], [[1, 0, 2]], [[1, 2, 0]], [[2, 0, 1]], [[2, 1, 0]]])(
    "comes back to its place among the others, when they fail in the order %j",
    async (order) => {
      const app = await start(ME);
      app.startDraftStorage();
      const ends = [];
      for (const text of ["one", "two\nlines", "three"]) {
        app.write("chat:space", text);
        ends.push(await send(app, "chat:space"));
      }
      app.write("chat:space", "and now");
      const all = ["one", "two\nlines", "three", "and now"];
      const back = new Set([3]);
      for (const i of order) {
        await aMoment();
        expect(await texts()).toEqual({ "me:draft:chat:space": all.join("\n") });
        ends[i].fail();
        await rows();
        back.add(i);
        expect(app.read("chat:space")).toBe(all.filter((_, n) => back.has(n)).join("\n"));
      }
      await aMoment();
      expect(await texts()).toEqual({ "me:draft:chat:space": all.join("\n") });
    },
  );

  it.each([
    ["was changed", "one!", "one!\ntwo"],
    ["was written on", "one more thing", "one more thing\ntwo"],
    ["was deleted", "", "two"],
    ["is as it was, and something new below it", "one\nnew", "one\ntwo\nnew"],
  ])("does not land in the middle of a line when the one before it %s", async (_, text, then) => {
    const app = await start(ME);
    app.write("chat:space", "one");
    const first = await send(app, "chat:space");
    app.write("chat:space", "two");
    const second = await send(app, "chat:space");
    first.fail();
    await rows();
    const at = app.at("chat:space");
    app.putDraft(at, { ...app.draftAt(at), text });
    second.fail();
    await rows();
    expect(app.read("chat:space")).toBe(then);
  });

  it("keeps its GIF as an address when the box already has one", async () => {
    const gif = (id: string) => ({ id, title: "", url: `https://gif.test/${id}`, previewUrl: "", width: 1, height: 1 });
    const app = await start(ME);
    app.startDraftStorage();
    const at = app.at("chat:space");
    app.putDraft(at, { ...app.draftAt(""), text: "one", gif: gif("a") });
    const first = await send(app, "chat:space");
    app.putDraft(at, { ...app.draftAt(""), text: "two", gif: gif("b") });
    const second = await send(app, "chat:space");
    second.fail();
    await rows();
    first.fail();
    await rows();
    expect(app.draftAt(at)).toMatchObject({ text: "one\nhttps://gif.test/a\ntwo", gif: gif("b") });
  });

  it("leaves nothing on the disk that was deleted from the box", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.write("chat:space", "regretted");
    const end = await send(app, "chat:space");
    end.fail();
    await rows();
    const at = app.at("chat:space");
    app.putDraft(at, { ...app.draftAt(at), text: "something else" });
    await aMoment();
    expect(await texts()).toEqual({ "me:draft:chat:space": "something else" });
    expect(JSON.stringify(await rows())).not.toContain("regretted");
  });

  it("is off the disk as soon as it is out, so quitting then does not bring it back", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.write("chat:space", "good night");
    await aMoment();
    const end = await send(app, "chat:space");
    await aMoment();
    expect(await texts()).toEqual({ "me:draft:chat:space": "good night" });
    end.arrive();
    await rows();
    expect(await rows()).toEqual([]);
  });

  it("does not come back for an account that logged out", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.write("chat:space", "private");
    app.write("dm:" + OTHER, "private too");
    app.write("chat:space", "someone else's", OTHER);
    const end = await send(app, "chat:space");
    app.forgetDrafts(ME);
    end.fail();
    await aMoment();
    expect(app.draftKeys()).toEqual([app.at("chat:space", OTHER)]);
    expect(await texts()).toEqual({ "other:draft:chat:space": "someone else's" });
  });
});

// Both read the same draft from the disk when they were opened. Sent in one,
// it would wait in the other for an Enter that sends it a second time.
describe("two tabs of one browser", () => {
  const gif = { id: "a", title: "", url: "https://gif.test/a", previewUrl: "", width: 1, height: 1 };

  async function twoTabs(draft: { text: string; gif?: typeof gif }) {
    const first = await start(ME);
    first.startDraftStorage();
    const at = first.at("chat:space");
    first.putDraft(at, { ...first.draftAt(""), ...draft });
    first.write("chat:other", "stays");
    await aMoment();
    const second = await start(ME);
    second.startDraftStorage();
    await rows();
    expect(second.draftAt(at)).toMatchObject(draft);
    return { first, second, at };
  }

  it("a message that was sent in one is no longer a draft in the other", async () => {
    const { first, second, at } = await twoTabs({ text: "good night" });
    const end = await send(first, "chat:space");
    await aMoment();
    expect(second.read("chat:space")).toBe("good night");
    end.arrive();
    await aMoment();
    expect(second.draftKeys()).toEqual([second.at("chat:other")]);
    // The other one has nothing left to say about it.
    for (let i = 0; i < 3; i++) await aMoment();
    expect(said.map((m) => m.key)).toEqual([at]);
    expect(await texts()).toEqual({ "me:draft:chat:other": "stays" });
  });

  it("nor is one that was deleted, but what was changed in the other stays there", async () => {
    const { first, second } = await twoTabs({ text: "never mind" });
    second.write("chat:space", "never mind that");
    first.write("chat:space", "");
    await rows();
    expect(second.read("chat:space")).toBe("never mind that");

    const again = await twoTabs({ text: "never mind" });
    again.second.write("chat:space", "");
    await rows();
    expect(again.first.read("chat:space")).toBe("");
  });

  it("one GIF is not taken for another", async () => {
    const { first, second, at } = await twoTabs({ text: "", gif });
    second.putDraft(at, { ...second.draftAt(at), gif: { ...gif, url: "https://gif.test/b" } });
    first.write("chat:space", "");
    await rows();
    expect(second.draftAt(at).gif?.url).toBe("https://gif.test/b");
  });

  it("nothing is said about an encrypted space", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.write(`chat:${SEALED_SPACE}`, "sealed secret");
    app.write(`chat:${SEALED_SPACE}`, "");
    await aMoment();
    expect(said).toEqual([]);
  });

  it("drafts are kept as well where a webview has no channel between tabs", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const app = await start(ME);
    app.startDraftStorage();
    app.write("chat:space", "on my own");
    await aMoment();
    expect(await texts()).toEqual({ "me:draft:chat:space": "on my own" });
    app.write("chat:space", "");
    await aMoment();
    expect(await rows()).toEqual([]);
  });
});

// Until a space's channels are known, it shows a chat of its own making. No
// list leads back there, so what was typed in it would be out of reach.
describe("what was typed before a space's channels were known", () => {
  const STAND_IN = "chat:space:default-chat";

  it("goes to the first chat once that one is open, in front of what is there", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.channels("space", "default-chat*");
    app.open("space:default-chat");
    app.write(STAND_IN, "good mor");
    // Another account of this computer may see other channels there.
    app.write(STAND_IN, "theirs", OTHER);
    app.write("chat:space:general", "see you");
    // The list arrives while the person is typing.
    app.channels("space", "notes", "dev", "general*");
    app.write(STAND_IN, "good morning");
    await aMoment();
    expect(app.read(STAND_IN)).toBe("good morning");
    app.open("space:general");
    expect(app.read("chat:space:general")).toBe("good morning\nsee you");
    // Not a moment later: quitting now must not lose it.
    const kept = { "me:draft:chat:space:general": "good morning\nsee you", "other:draft:chat:space:default-chat": "theirs" };
    expect(await texts()).toEqual(kept);
    await aMoment();
    expect(await texts()).toEqual(kept);
  });

  it.each([["default-chat"], ["chat"]])("goes there after a restart too (%s)", async (standIn) => {
    const first = await start(ME);
    first.startDraftStorage();
    first.write(`chat:space:${standIn}`, "from yesterday");
    first.write(`chat:space:${standIn}`, "theirs", OTHER);
    await aMoment();
    const second = await start(ME);
    second.channels("space", "notes", "dev", "ops");
    second.startDraftStorage();
    await aMoment();
    expect(await texts()).toEqual({
      "me:draft:chat:space:dev": "from yesterday",
      [`other:draft:chat:space:${standIn}`]: "theirs",
    });
    expect(second.read("chat:space:dev")).toBe("from yesterday");
  });

  it("stays while there is no real chat to go to, or it is the real one", async () => {
    const app = await start(ME);
    app.startDraftStorage();
    app.write(STAND_IN, "a");
    app.write("chat:relay-only:chat", "b");
    app.write("chat:unknown:chat", "c");
    app.channels("space", "default-chat*");
    app.channels("space", "notes");
    app.channels("relay-only", "dev", "chat*");
    await aMoment();
    expect(app.read(STAND_IN)).toBe("a");
    expect(app.read("chat:relay-only:chat")).toBe("b");
    expect(app.read("chat:unknown:chat")).toBe("c");
  });

  it.each([["space", 1], [SEALED_SPACE, 0]])("comes back in the first chat when it was sent from there and did not go out (%s)", async (space, onDisk) => {
    const app = await start(ME);
    app.startDraftStorage();
    app.open(`${space}:default-chat`);
    app.write(`chat:${space}:default-chat`, "good morning");
    const end = await send(app, `chat:${space}:default-chat`);
    app.write(`chat:${space}:default-chat`, "and more");
    // The one real chat may have the id of the other stand-in.
    app.channels(space, "chat*");
    app.open(`${space}:chat`);
    expect(app.read(`chat:${space}:chat`)).toBe("and more");
    end.fail();
    await aMoment();
    expect(app.read(`chat:${space}:chat`)).toBe("good morning\nand more");
    expect(Object.values(await texts())).toEqual(Array(onDisk).fill("good morning\nand more"));
  });
});
