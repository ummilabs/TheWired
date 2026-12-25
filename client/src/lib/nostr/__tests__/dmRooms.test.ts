/**
 * Which conversation a message lands in (docs/DM_WIRE_CONTRACT.md §4), from the
 * wrap a relay delivers to the wraps an answer goes out in. The pipeline, the
 * store, the saved state and the sending side run for real. Only the opening of
 * a wrap is stubbed, so that a test can say who signed what, and the sockets.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  secret: null as Uint8Array | null,
  opened: new Map<string, unknown>(),
  open: null as null | (() => Promise<void>),
  sign: null as null | (() => Promise<unknown>),
  relayAnswers: Promise.resolve(),
  published: [] as NostrEvent[],
  saved: new Map<string, string>(),
}));

vi.mock("@/lib/nostr/giftWrap", async (original) => ({
  ...(await original<object>()),
  unwrapGiftWrap: async (wrap: NostrEvent) => {
    await h.open?.();
    return h.opened.get(wrap.id);
  },
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSigner: () => ({
    signEvent: async (unsigned: UnsignedEvent) => {
      await h.sign?.();
      return finalizeEvent(unsigned as Parameters<typeof finalizeEvent>[0], h.secret!) as unknown as NostrEvent;
    },
  }),
}));
vi.mock("@/lib/nostr/relayManager", () => {
  const base: Record<string, unknown> = {
    publish: (event: NostrEvent) => h.published.push(event) && 1,
    publishTracked: (event: NostrEvent) => ({
      sent: h.published.push(event) && 1,
      accepted: h.relayAnswers.then(() => "ws://localhost:7777"),
      outcome: Promise.resolve({ acceptedBy: "ws://localhost:7777", byRelay: { "ws://localhost:7777": "accepted" } }),
    }),
    getWriteRelays: () => [{ url: "wss://w" }],
  };
  return { relayManager: new Proxy(base, { get: (t, k: string) => (k in t ? t[k] : () => undefined) }) };
});
vi.mock("@/lib/nostr/dmRelayList", () => ({
  APP_RELAY_URL: "ws://localhost:7777",
  recipientTargets: async () => ({ targets: ["wss://peer"], countAs: ["wss://peer"] }),
  selfWrapTargets: () => ["ws://localhost:7777"],
}));
vi.mock("@/lib/nostr/follow", () => ({ followUser: vi.fn(async () => {}), unfollowUser: vi.fn(async () => {}) }));
vi.mock("@/lib/db/userStateStore", async (original) => ({
  ...(await original<object>()),
  saveUserState: async (key: string, value: unknown) => void h.saved.set(key, JSON.stringify(value)),
  getUserState: async (key: string) => (h.saved.has(key) ? JSON.parse(h.saved.get(key)!) : undefined),
}));

import { addedLater, ROOM_ANSWERS_NAME_PEOPLE_SINCE, unwrapGiftWrap as openWrap, type DMRoom } from "@ishtarservices/core";
import { store, resetAll } from "@/store";
import { login, setFollowList, setKnownFollowers, setMuteList } from "@/store/slices/identitySlice";
import { addFriendRequest, applyRemoveWrap } from "@/store/slices/friendRequestSlice";
import { addEvent } from "@/store/slices/eventsSlice";
import {
  conversationExpireAfter,
  deleteDMConversation,
  isConversationFlagged,
  restoreDMState,
  setActiveConversation,
  setConversationExpireAfter,
  setConversationFlag,
  type DMContact,
  type DMMessage,
} from "@/store/slices/dmSlice";
import { createRoom, editDM, reactToDM, sendDM, sendDMFile } from "@/features/dm/dmService";
import { flushPendingSave, loadDMState } from "@/features/dm/dmPersistence";
import { flushPendingSave as saveFriends, loadFriendRequestState } from "../friendRequestPersistence";
import { processIncomingEvent, resetEventPipelineCaches } from "../eventPipeline";
import { getDB } from "@/lib/db/database";
import { putProfile } from "@/lib/db/profileStore";
import { decryptQueue } from "../decryptQueue";
import { notePerson, settleSavedRooms } from "../dmPlacement";
import { profileCache } from "../profileCache";

const person = () => {
  const sk = generateSecretKey();
  return { sk, key: getPublicKey(sk) };
};
const me = person();
const luna = person();
const marcus = person();
const zara = person();
const kai = person();
const ME = me.key;
const LUNA = luna.key;
const MARCUS = marcus.key;
const ZARA = zara.key;
const KAI = kai.key;
/** An id as an app makes one for a new room: 32 random bytes. */
const ROOM = "7".repeat(64);
/** The id of the room of exactly these people. */
const roomOf = (...others: string[]) => [ME, ...others].sort().join(",");

const now = () => Math.floor(Date.now() / 1000);

interface Message {
  from: string;
  to: string[];
  text?: string;
  /** Its `g` tag. */
  g?: string;
  subject?: string;
  /** Sent this many seconds ago. */
  ago?: number;
  kind?: number;
  tags?: string[][];
}

let count = 0;
/** The wrap of a message arrives. Resolves to the message's own id. */
async function arrive(m: Message): Promise<string> {
  const id = (++count).toString(16).padStart(64, "0");
  const rumorId = count.toString(16).padStart(64, "f");
  h.opened.set(id, {
    sender: m.from,
    content: m.text ?? "",
    kind: m.kind ?? 14,
    tags: [
      ...m.to.map((key) => ["p", key]),
      ...(m.g ? [["g", m.g]] : []),
      ...(m.subject ? [["subject", m.subject]] : []),
      ...(m.tags ?? []),
    ],
    wrapId: id,
    rumorId,
    createdAt: now() - (m.ago ?? 0),
  });
  await processIncomingEvent(
    { id, pubkey: "e".repeat(64), created_at: now() - 3600, kind: 1059, tags: [["p", ME]], content: "sealed", sig: "0".repeat(128) },
    "wss://relay.example",
  );
  await vi.advanceTimersByTimeAsync(0);
  return rumorId;
}
/** The next wrap to arrive stays closed until this is called. */
function closed(): () => void {
  let open = () => {};
  h.open = () => {
    h.open = null;
    return new Promise((resolve) => (open = resolve));
  };
  const opens = () => open();
  onTestFinished(opens);
  return opens;
}
/** What has arrived is in its place. */
const settled = () => vi.advanceTimersByTimeAsync(1000);
/** Messages that a relay serves in one go, in the order given. */
async function backlog(...messages: Message[]) {
  for (const m of messages) await arrive(m);
  await settled();
}

const dm = () => store.getState().dm;
const row = (id: string) => dm().contacts.find((c) => c.pubkey === id);
const texts = (id: string) => (dm().messages[id] ?? []).map((m) => m.content);
const peopleIn = (id: string) => (row(id)?.participants ?? []).filter((key) => key !== ME).sort();
const bell = () => store.getState().notifications.notifications.filter((n) => n.type === "dm");
/** Every message there is, wherever it is. */
const all = () => Object.values(dm().messages).flat().map((m) => m.content).sort();

const by = (sk: Uint8Array) => ({
  nip44Decrypt: async (from: string, sealed: string) => decrypt(sealed, getConversationKey(sk, from)),
});
/** Answer in a conversation. Resolves to who gets it, and the tags they read. */
async function answer(id: string, text = "answer") {
  h.published.length = 0;
  await sendDM(id, text);
  const to = h.published.map((wrap) => wrap.tags.find((t) => t[0] === "p")![1]).filter((key) => key !== ME);
  const reader = [luna, marcus, zara, kai].find((p) => p.key === to[0])!;
  const { tags } = await openWrap(by(reader.sk), h.published.find((wrap) => wrap.tags[0][1] === reader.key)!);
  await settled();
  return { to: to.sort(), g: tags.find((t) => t[0] === "g")?.[1] };
}

function signIn(pubkey = ME) {
  store.dispatch(resetAll());
  resetEventPipelineCaches();
  store.dispatch(login({ pubkey, signerType: "nip07" }));
  // It has been read, and there is nobody on it.
  store.dispatch(setFollowList({ follows: [], createdAt: 1 }));
  // The app relay has sent everything it had stored for me.
  decryptQueue.caughtUp = true;
}
async function start() {
  signIn();
  await loadDMState();
  await loadFriendRequestState();
  await settleSavedRooms();
}
/** Quit the app and open it again. */
async function restart() {
  flushPendingSave();
  saveFriends();
  await start();
}
const nothing = async () => {};
/** Does it hold when the app is closed in between, too? */
const BETWEEN: [string, () => Promise<void>][] = [
  ["", nothing],
  [", after a restart", restart],
];

beforeEach(async () => {
  await (await getDB()).clear("profiles");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  h.opened.clear();
  h.open = null;
  h.sign = null;
  h.relayAnswers = Promise.resolve();
  h.published.length = 0;
  h.saved.clear();
  h.secret = me.sk;
  (window as unknown as { nostr: unknown }).nostr = {
    getPublicKey: async () => ME,
    nip44: {
      encrypt: async (to: string, text: string) => encrypt(text, getConversationKey(me.sk, to)),
      decrypt: async (from: string, text: string) => decrypt(text, getConversationKey(me.sk, from)),
    },
  };
  profileCache.clear();
  signIn();
});
afterEach(() => vi.useRealTimers());

const friendRequest = (direction: "incoming" | "outgoing") =>
  store.dispatch(addFriendRequest({ id: "fr", pubkey: LUNA, message: "", createdAt: 1, status: "pending", direction }));
const post = (kind: number, content: string): NostrEvent => ({
  id: "1".repeat(64), pubkey: LUNA, created_at: 1, kind, tags: [], content, sig: "0".repeat(128),
});

describe("an id that is somebody's key is not a room", () => {
  const inChat = () => arrive({ from: LUNA, to: [ME], text: "hey", ago: 900 });
  const inRoom = () => backlog({ from: MARCUS, to: [ME, LUNA], text: "us three", ago: 900 });
  const saved: [string, () => unknown][] = [
    ["somebody I have a chat with", inChat],
    ["somebody in one of my rooms", inRoom],
    ["somebody who asked to be friends", () => friendRequest("incoming")],
    ["somebody I asked", () => friendRequest("outgoing")],
    ["a former friend", () => store.dispatch(applyRemoveWrap({ pubkey: LUNA, createdAt: 1, wrapId: "gone" }))],
  ];
  const known: [string, () => unknown][] = [
    ...saved,
    ["somebody I follow", () => store.dispatch(setFollowList({ follows: [LUNA], createdAt: 1 }))],
    ["a follower", () => store.dispatch(setKnownFollowers([LUNA]))],
    ["somebody I blocked", () => store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: LUNA }], createdAt: 1 }))],
    ["somebody whose profile is here", () => profileCache.handleProfileEvent(post(0, '{"name":"luna"}'))],
    ["somebody whose profile was seen before", () => putProfile(LUNA, { name: "luna" })],
    ["somebody whose post is here", () => store.dispatch(addEvent(post(1, "hello")))],
  ];
  const named = async (g: string) => {
    await backlog({ from: MARCUS, to: [ME, ZARA], g, text: "hi all" });
    expect(texts(roomOf(MARCUS, ZARA))).toEqual(["hi all"]);
    expect(texts(g)).not.toContain("hi all");
    expect(row(g)?.isRoom).toBeFalsy();
  };

  it.each(known)("%s", async (_who, know) => {
    await know();
    await named(LUNA);
  });

  it.each(saved)("%s, after a restart", async (_who, know) => {
    await know();
    await restart();
    await named(LUNA);
  });

  it.each([
    ["me", ME],
    ["one of the people the message names", ZARA],
    ["its sender", MARCUS],
  ])("%s", (_who, key) => named(key));

  it("a message to me alone is in the chat with its sender, whatever room it gives", async () => {
    await backlog({ from: MARCUS, to: [ME, ZARA], g: ROOM, text: "hi all", ago: 60 });
    await backlog({ from: MARCUS, to: [ME], g: ROOM, text: "only you" }, { from: LUNA, to: [ME], g: "8".repeat(64), text: "hey" });
    expect(texts(ROOM)).toEqual(["hi all"]);
    expect(texts(MARCUS)).toEqual(["only you"]);
    expect(texts(LUNA)).toEqual(["hey"]);
    expect(dm().contacts).toHaveLength(3);
  });

  it.each([["any word", "room-1"], ["constructor", "constructor"], ["__proto__", "__proto__"], ["the key of other people", roomOf(LUNA, KAI)], ["capitals", "A".repeat(64)]])(
    "a room is named by a random id, not by %s",
    async (_what, g) => {
      await backlog({ from: MARCUS, to: [ME, ZARA], g, text: "hi all" });
      expect(dm().contacts.map((c) => c.pubkey)).toEqual([roomOf(MARCUS, ZARA)]);
      expect(texts(roomOf(MARCUS, ZARA))).toEqual(["hi all"]);
      expect((await answer(roomOf(MARCUS, ZARA))).to).toEqual([MARCUS, ZARA].sort());
    },
  );
});

describe("a room whose id turns out to be somebody's key", () => {
  const GROUP = roomOf(MARCUS, ZARA);
  /** One message was read, one was not. */
  async function openRoom() {
    await backlog({ from: MARCUS, to: [ME, ZARA], g: LUNA, text: "one", subject: "Trip", ago: 900 });
    expect(texts(LUNA)).toEqual(["one"]);
    store.dispatch(setActiveConversation(LUNA));
    store.dispatch(setActiveConversation(null));
    await backlog({ from: ZARA, to: [ME, MARCUS], g: LUNA, text: "two", ago: 600 });
  }
  const learns: [string, () => unknown][] = [
    ["they write to me", () => arrive({ from: LUNA, to: [ME], text: "hey", ago: 800 })],
    ["I open a chat with them", () => notePerson(LUNA)],
    ["I write to them alone from another device", () => arrive({ from: ME, to: [LUNA], text: "hi luna", ago: 700 })],
  ];

  describe.each(BETWEEN)("%s", (_when, between) => {
    it.each(learns)("goes on under the key of its people when %s", async (_what, learn) => {
      await openRoom();
      const read = dm().lastReadTimestamps[LUNA];
      await between();
      await learn();
      expect(texts(GROUP)).toEqual(["one", "two"]);
      expect(row(GROUP)).toMatchObject({ isRoom: true, subject: "Trip", unreadCount: 1, lastMessagePreview: "two" });
      expect(peopleIn(GROUP)).toEqual([MARCUS, ZARA].sort());
      expect(dm().lastReadTimestamps[GROUP]).toBe(read);
      expect(row(LUNA)?.isRoom).toBeFalsy();
      expect(texts(LUNA)).not.toContain("one");

      expect(await answer(GROUP)).toEqual({ to: [MARCUS, ZARA].sort(), g: undefined });
      expect(await answer(LUNA)).toEqual({ to: [LUNA], g: undefined });
      // Its people do not know, and go on giving the old id.
      await backlog({ from: MARCUS, to: [ME, ZARA], g: LUNA, text: "three" });
      expect(texts(GROUP)).toEqual(["one", "two", "answer", "three"]);
    });
  });

  const [one, two, mine]: Message[] = [
    { from: MARCUS, to: [ME, ZARA], g: LUNA, text: "one", ago: 900 },
    { from: ZARA, to: [ME, MARCUS], g: LUNA, text: "two", ago: 600 },
    { from: ME, to: [LUNA], text: "hi luna", ago: 700 },
  ];
  it.each([[one, two, mine], [one, mine, two], [two, one, mine], [two, mine, one], [mine, one, two], [mine, two, one]])(
    "never has in it what I write to them alone, in whatever order it comes (%#)",
    async (...order) => {
      for (const batches of [order.map((m) => [m]), [order]]) {
        signIn();
        for (const batch of batches) await backlog(...batch);
        expect(texts(LUNA)).toEqual(["hi luna"]);
        expect(row(LUNA)?.isRoom).toBeFalsy();
        expect(texts(GROUP)).toEqual(["one", "two"]);
        expect(await answer(LUNA)).toEqual({ to: [LUNA], g: undefined });
      }
    },
  );

  it.each(learns)("keeps them when a member has named them before %s", async (_what, learn) => {
    const ALL = roomOf(LUNA, MARCUS, ZARA);
    await openRoom();
    await backlog({ from: ZARA, to: [ME, MARCUS, LUNA], g: LUNA, text: "luna too", ago: 300 });
    await learn();
    await backlog(
      { from: LUNA, to: [ME, MARCUS, ZARA], g: LUNA, text: "here I am", ago: 200 },
      { from: MARCUS, to: [ME, ZARA, LUNA], g: LUNA, text: "welcome", ago: 100 },
    );
    expect(texts(ALL)).toEqual(["one", "two", "luna too", "here I am", "welcome"]);
    // They joined later: what was written before that was not addressed to them.
    expect(addedLater(row(ALL) as DMRoom)).toEqual([{ at: dm().messages[ALL][2].createdAt, by: ZARA, who: [LUNA] }]);
    expect(dm().contacts.filter((c) => c.isRoom).map((c) => c.pubkey)).toEqual([ALL]);
    expect((await answer(ALL)).to).toEqual([LUNA, MARCUS, ZARA].sort());
  });

  it("gives them a chat of their own", async () => {
    await openRoom();
    await arrive({ from: LUNA, to: [ME], text: "hey", ago: 800 });
    expect(texts(LUNA)).toEqual(["hey"]);
    // Older than what was read of the room, and new all the same.
    expect(row(LUNA)).toMatchObject({ unreadCount: 1, lastMessagePreview: "hey" });
  });

  it("takes its settings, its place on screen and its bell entries along", async () => {
    await openRoom();
    for (const field of ["pinned", "muted"] as const) {
      store.dispatch(setConversationFlag({ field, conversationId: LUNA, on: true }));
    }
    store.dispatch(setConversationExpireAfter({ conversationId: LUNA, seconds: 3600 }));
    store.dispatch(setActiveConversation(LUNA));
    await arrive({ from: LUNA, to: [ME], text: "hey" });

    const is = (id: string) => [
      isConversationFlagged(dm().flags, "pinned", id),
      isConversationFlagged(dm().flags, "muted", id),
      isConversationFlagged(dm().flags, "archived", id),
      conversationExpireAfter(dm().flags, id),
    ];
    expect(is(GROUP)).toEqual([true, true, false, 3600]);
    expect(is(LUNA)).toEqual([false, false, false, 0]);
    expect(dm().activeConversation).toBe(GROUP);
    expect(bell().map((n) => [n.body, n.contextId])).toEqual([["one", GROUP], ["two", GROUP], ["hey", LUNA]]);
  });

  describe("while something of mine is on its way", () => {
    const hey = () => arrive({ from: LUNA, to: [ME], text: "hey" });
    const lunaAlone = () => {
      expect(texts(LUNA)).toEqual(["hey"]);
      expect(row(LUNA)?.isRoom).toBeFalsy();
    };
    /** They write to me just as my signer is asked. */
    const whenSigning = () => {
      h.sign = async () => {
        h.sign = null;
        await hey();
      };
    };

    it("a message goes along", async () => {
      await openRoom();
      whenSigning();
      expect(await sendDM(LUNA, "mine")).toBe(GROUP);
      await settled();
      expect(texts(GROUP)).toEqual(["one", "two", "mine"]);
      expect(peopleIn(GROUP)).toEqual([MARCUS, ZARA].sort());
      lunaAlone();
    });

    it.each([
      ["file", 0],
      ["text", 1],
    ])("files and their text go along, when it is the %s that is signed", async (_what, before) => {
      await openRoom();
      let asked = 0;
      h.sign = async () => {
        // Each message is signed for two people and for me.
        if (asked++ === before * 3) await hey();
      };
      const file = { url: "https://b/x", fileType: "image/png", key: "1".repeat(64), nonce: "2".repeat(24), x: "3".repeat(64), ox: "4".repeat(64) };
      const sent = await sendDMFile(LUNA, file);
      const to = await sendDM(sent!.conversationId, "look", sent);
      expect(to).toBe(GROUP);
      expect(await sendDMFile(to!, file)).toMatchObject({ conversationId: GROUP });
      await settled();
      expect(dm().messages[GROUP].slice(2)).toMatchObject([{ kind: 15, attachment: file }, { content: "look" }, { kind: 15 }]);
      lunaAlone();
    });

    it("a reaction and an edit go along", async () => {
      await openRoom();
      await sendDM(LUNA, "mine");
      const [one, , mine] = dm().messages[LUNA].map((m) => m.rumorId!);
      whenSigning();
      await reactToDM(LUNA, one, "🔥");
      await editDM(GROUP, mine, "mine, changed", now());
      await settled();
      expect(dm().messages[GROUP]).toMatchObject([{ reactions: { "🔥": [ME] } }, {}, { editedContent: "mine, changed" }]);
      expect(dm().messages[GROUP].flatMap((m) => m.unsent ?? [])).toEqual([]);
      lunaAlone();
    });

    it("a relay's answer finds the message", async () => {
      await openRoom();
      let answers = () => {};
      h.relayAnswers = new Promise((resolve) => (answers = resolve));
      await sendDM(LUNA, "mine");
      await hey();
      expect(dm().messages[GROUP][2]).toMatchObject({ content: "mine", status: "pending" });
      answers();
      await settled();
      expect(dm().messages[GROUP][2].status).toBe("sent");
      lunaAlone();
    });
  });
});

describe("who is in a room", () => {
  const opens: Message = { from: MARCUS, to: [ME, ZARA], g: ROOM, text: "hi all", ago: 900 };
  const fromKai: Message = { from: KAI, to: [ME, MARCUS, ZARA], g: ROOM, text: "kai here", ago: 600 };
  const bringsKai: Message = { from: ZARA, to: [ME, MARCUS, KAI], g: ROOM, text: "this is kai", ago: 300 };

  describe.each(BETWEEN)("%s", (_when, between) => {
    it("is for its people to say: a message from anybody else is a chat with them", async () => {
      await backlog(opens);
      await between();
      await backlog(fromKai);
      expect(texts(ROOM)).toEqual(["hi all"]);
      expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
      expect(texts(KAI)).toEqual(["kai here"]);
      expect(row(KAI)?.isRoom).toBeFalsy();
      expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA].sort(), g: ROOM });
      expect(await answer(KAI)).toEqual({ to: [KAI], g: undefined });
    });

    it("a message that names fewer people puts nobody out", async () => {
      await backlog(opens);
      await between();
      await backlog({ from: ZARA, to: [ME, KAI], g: ROOM, text: "you two", ago: 60 });
      expect(texts(ROOM)).toEqual(["hi all", "you two"]);
      expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA, KAI].sort());
      expect((await answer(ROOM)).to).toEqual([MARCUS, ZARA, KAI].sort());
    });

    it("somebody one of them brought in writes in the room, also when their message comes first", async () => {
      await backlog(opens);
      await backlog(fromKai);
      expect(bell().map((n) => n.contextId)).toEqual([ROOM, KAI]);
      await between();
      await backlog(bringsKai);
      expect(texts(ROOM)).toEqual(["hi all", "kai here", "this is kai"]);
      expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA, KAI].sort());
      expect(row(ROOM)?.unreadCount).toBe(3);
      expect(row(KAI)).toBeUndefined();
      expect(bell().every((n) => n.contextId === ROOM)).toBe(true);
    });

    it("my own message from another device brings somebody in", async () => {
      await backlog(opens);
      await backlog(fromKai);
      await between();
      await backlog({ from: ME, to: [MARCUS, ZARA, KAI], g: ROOM, text: "meet kai", ago: 300 });
      expect(texts(ROOM)).toEqual(["hi all", "kai here", "meet kai"]);
      expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA, KAI].sort());
    });
  });

  describe("says who brought somebody in", () => {
    const added = () => addedLater(row(ROOM) as DMRoom).map(({ by, who }) => [by, who]);

    it("when a relay serves the newest first", async () => {
      await backlog(fromKai, bringsKai, { from: MARCUS, to: [ME, ZARA], g: ROOM, text: "and again", ago: 700 }, opens);
      expect(row(ROOM)!.openedAt).toBeLessThanOrEqual(now() - 899);
      expect(added()).toEqual([[ZARA, [KAI]]]);
    });

    it("when a message of mine is filed before the others", async () => {
      await backlog({ from: ME, to: [MARCUS, ZARA, KAI], g: ROOM, text: "welcome", ago: 100 }, bringsKai, { ...fromKai, ago: 330 }, opens);
      expect(texts(ROOM)).toEqual(["hi all", "kai here", "this is kai", "welcome"]);
      expect(added()).toEqual([[ZARA, [KAI]]]);
    });

    it.each([["", nothing], [", after a restart", restart]])("when the message is dated before the room's first one%s", async (_when, between) => {
      await backlog(opens);
      await between();
      await backlog({ ...bringsKai, ago: 1500 });
      await between();
      expect(added()).toEqual([[ZARA, [KAI]]]);
      await backlog({ from: MARCUS, to: [ME, ZARA, KAI], g: ROOM, text: "older still", ago: 3000 }, { ...fromKai, ago: 4000 });
      expect(added()).toEqual([[ZARA, [KAI]]]);
      expect(texts(ROOM)).toEqual(["kai here", "older still", "this is kai", "hi all"]);
    });
  });

  it("is the same when a relay serves the newest first", async () => {
    await backlog(fromKai, opens);
    expect(texts(ROOM)).toEqual(["hi all"]);
    expect(texts(KAI)).toEqual(["kai here"]);
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());

    await start();
    await backlog(bringsKai, fromKai, opens);
    expect(texts(ROOM)).toEqual(["hi all", "kai here", "this is kai"]);
    expect(row(KAI)).toBeUndefined();
  });

  describe("on a device that does not know it yet", () => {
    /** Older than Marcus's, and names other people. */
    const kaisWord: Message = { from: KAI, to: [ME, LUNA], g: ROOM, text: "us three", ago: 2000 };
    const fromMarcus: Message = { ...opens, ago: 500 };
    const isMarcusRoom = () => {
      expect(texts(ROOM)).toEqual(["hi all"]);
      expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
      expect(texts(KAI)).toEqual(["us three"]);
      expect(row(KAI)?.isRoom).toBeFalsy();
    };

    it("is for the people I know to say, before others", async () => {
      const hey: Message = { from: ME, to: [MARCUS], text: "hey", ago: 50 };
      for (const order of orders([kaisWord, fromMarcus, hey])) {
        signIn();
        await backlog(...order);
        isMarcusRoom();
      }
      for (const order of orders([kaisWord, fromMarcus])) {
        signIn();
        store.dispatch(setFollowList({ follows: [MARCUS], createdAt: 2 }));
        await backlog(...order);
        isMarcusRoom();
      }
    });

    it("opens when the whole backlog has been read, however long that takes", async () => {
      store.dispatch(setFollowList({ follows: [MARCUS], createdAt: 2 }));
      await backlog({ from: ZARA, to: [ME, LUNA], g: "8".repeat(64), text: "here already", ago: 3000 });
      await arrive(kaisWord);
      await arrive({ from: MARCUS, to: [ME, LUNA], g: "8".repeat(64), text: "not one of them", ago: 100 });
      await arrive({ from: ME, to: ["6".repeat(64)], text: "to somebody", ago: 90 });
      const open = closed();
      await arrive(fromMarcus);
      await vi.advanceTimersByTimeAsync(9000);
      expect(all()).toEqual(["here already"]);
      // What opens no room is there after ten seconds.
      await vi.advanceTimersByTimeAsync(2000);
      expect(all()).toEqual(["here already", "not one of them", "to somebody"]);
      expect(texts(MARCUS)).toEqual(["not one of them"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(all()).toHaveLength(3);
      open();
      await settled();
      isMarcusRoom();
    });

    describe("and the app relay has more for me than has come so far", () => {
      beforeEach(() => {
        store.dispatch(setFollowList({ follows: [MARCUS], createdAt: 2 }));
        decryptQueue.caughtUp = false;
      });

      it("is not opened by a stranger: whoever began it can be in the rest", async () => {
        await backlog(kaisWord);
        await vi.advanceTimersByTimeAsync(8000);
        expect(all()).toEqual([]);
        await backlog(fromMarcus);
        isMarcusRoom();
      });

      it("is opened by somebody I know at once, and what others wrote there is in it", async () => {
        await backlog({ from: ZARA, to: [ME, MARCUS], g: ROOM, text: "hi marcus", ago: 100 }, fromMarcus);
        expect(texts(ROOM)).toEqual(["hi all", "hi marcus"]);
      });

      it("is opened by a stranger when everything has come", async () => {
        await backlog(kaisWord);
        decryptQueue.caughtUp = true;
        await settled();
        expect(texts(ROOM)).toEqual(["us three"]);
      });

      it("is opened by a stranger when nothing has come for ten seconds", async () => {
        await backlog(kaisWord);
        await vi.advanceTimersByTimeAsync(8000);
        await backlog({ from: LUNA, to: [ME], text: "hey", ago: 50 });
        await vi.advanceTimersByTimeAsync(8000);
        expect(all()).toEqual(["hey"]);
        await vi.advanceTimersByTimeAsync(2000);
        expect(texts(ROOM)).toEqual(["us three"]);
      });
    });
  });

  it("what I wrote there goes before what others say", async () => {
    await backlog({ ...fromKai, ago: 900 }, { from: ME, to: [MARCUS, ZARA], g: ROOM, text: "mine", ago: 60 });
    expect(texts(ROOM)).toEqual(["mine"]);
    expect(texts(KAI)).toEqual(["kai here"]);
  });

  it("what somebody else wrote in the chat with me stays there", async () => {
    await backlog(opens, fromKai);
    await arrive({ from: KAI, to: [ME], text: "just you", ago: 400 });
    await backlog(bringsKai);
    expect(texts(ROOM)).toEqual(["hi all", "kai here", "this is kai"]);
    expect(texts(KAI)).toEqual(["just you"]);
    expect(row(KAI)).toMatchObject({ unreadCount: 1, lastMessagePreview: "just you" });
  });

  const MANY = Array.from({ length: 300 }, (_, i) => (i + 1).toString(16).padStart(64, "a"));
  it("is at most ten others: a message that names more is a chat with its sender", async () => {
    await backlog({ from: MARCUS, to: [ME, ...MANY], text: "hello everybody" }, { from: ZARA, to: [ME, ...MANY], g: ROOM, text: "hello all" });
    expect(dm().contacts.map((c) => [c.pubkey, !!c.isRoom]).sort()).toEqual([[MARCUS, false], [ZARA, false]].sort());
    expect((await answer(MARCUS)).to).toEqual([MARCUS]);
  });

  it("is at most ten others, whatever I add from two devices", async () => {
    await backlog(opens);
    await backlog({ from: ME, to: [MARCUS, ZARA, ...MANY.slice(0, 7)], g: ROOM, text: "seven more", ago: 600 });
    await backlog({ from: ME, to: [MARCUS, ZARA, KAI, ...MANY.slice(20, 26)], g: ROOM, text: "and these", ago: 300 });
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA, KAI, ...MANY.slice(0, 7)].sort());
    expect((await answer(ROOM)).to).toEqual(expect.arrayContaining([MARCUS, ZARA, KAI]));
  });

  it("can be written to again when its list had grown longer", async () => {
    await backlog(opens);
    flushPendingSave();
    const saved = JSON.parse(h.saved.get("dm_state")!);
    const { people, since, openedAt } = saved.contacts[0];
    MANY.slice(0, 12).forEach((who, i) => {
      people.push(who);
      since[who] = { at: openedAt + 1 + i, by: ME };
    });
    h.saved.set("dm_state", JSON.stringify(saved));
    await start();
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA, ...MANY.slice(0, 8)].sort());
    expect((await answer(ROOM)).to).toEqual(expect.arrayContaining([MARCUS, ZARA]));
  });

  it("is at most ten others, whatever its people add", async () => {
    await backlog(opens);
    await backlog({ from: ZARA, to: [ME, MARCUS, ...MANY], g: ROOM, text: "and them" });
    expect(texts(ROOM)).toEqual(["hi all", "and them"]);
    expect(peopleIn(ROOM)).toHaveLength(10);
  });
});

it("the id of a room made here is nobody's key", () => {
  const ids = Array.from({ length: 20 }, () => createRoom([MARCUS, ZARA]));
  for (const id of ids) expect(() => getConversationKey(me.sk, id)).toThrow();
});

/** Every order in which these can arrive. */
function orders<T>(items: T[]): T[][] {
  if (items.length < 2) return [items];
  return items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

describe("an answer of mine that is addressed to the room's id", () => {
  const GROUP = roomOf(MARCUS, ZARA);
  const mine: Message = { from: ME, to: [ROOM], text: "an answer", ago: 100 };
  const theirs: Message = { from: MARCUS, to: [ME, ZARA], g: ROOM, text: "hi all", ago: 900 };
  const opened: Message = { ...theirs, from: ME, to: [MARCUS, ZARA] };
  const hello: Message = { from: ME, to: [MARCUS, ZARA], g: ROOM, text: "hello", ago: 500 };
  const hey: Message = { from: ME, to: [MARCUS], text: "hey", ago: 50 };
  const follow = (...follows: string[]) => store.dispatch(setFollowList({ follows, createdAt: 2 }));

  const isInTheRoom = async (...before: string[]) => {
    expect(texts(ROOM)).toEqual([...before, "an answer"]);
    expect(dm().contacts.filter((c) => c.isRoom).map((c) => c.pubkey)).toEqual([ROOM]);
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
    expect(addedLater(row(ROOM) as DMRoom)).toEqual([]);
    expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA].sort(), g: ROOM });
  };
  /** Then the id is that person's key, and the room goes by the keys of its people. */
  const isForAPerson = async () => {
    expect(texts(ROOM)).toEqual(["an answer"]);
    expect(row(ROOM)?.isRoom).toBeFalsy();
    expect(texts(GROUP)).toEqual(["hi all"]);
    expect(await answer(GROUP)).toEqual({ to: [MARCUS, ZARA].sort(), g: undefined });
  };

  describe.each<{ who: string; know?: () => void; live: Message[][]; before?: string[] }>([
    { who: "I have opened", live: [[opened, mine], [mine, opened]] },
    { who: "somebody I follow has opened", know: () => follow(MARCUS), live: [[theirs, mine], [mine, theirs]] },
    { who: "somebody I have written to has opened", live: [[theirs, hey, mine], [hey, theirs, mine], [hey, mine, theirs]] },
    {
      who: "somebody else has opened, where I have written",
      live: [[theirs, hello, mine], [hello, theirs, mine], [hello, mine, theirs]],
      before: ["hi all", "hello"],
    },
  ])("stays in a room that $who", ({ know, live, before = ["hi all"] }) => {
    it.each(live)("as it comes (%#)", async (...messages) => {
      know?.();
      for (const m of messages) await backlog(m);
      await isInTheRoom(...before);
    });

    it("in a backlog, in whatever order it comes", async () => {
      for (const order of orders(live[0])) {
        signIn();
        know?.();
        await backlog(...order);
        await isInTheRoom(...before);
      }
    });
  });

  describe.each(BETWEEN)("%s", (_when, between) => {
    it.each(orders([theirs, mine]))("is for a person when a room by that id is a stranger's (%#)", async (...messages) => {
      for (const m of messages) {
        await backlog(m);
        await between();
      }
      await isForAPerson();
      signIn();
      await backlog(...messages);
      await between();
      await isForAPerson();
    });

    it("stays with the person when somebody I know writes in the room later", async () => {
      await backlog(mine);
      await backlog(theirs);
      await between();
      follow(MARCUS);
      await backlog({ ...theirs, text: "again", ago: 60 });
      expect(texts(ROOM)).toEqual(["an answer"]);
      expect(texts(GROUP)).toEqual(["hi all", "again"]);
    });

    it("waits for its room under the id", async () => {
      await backlog(mine);
      expect(texts(ROOM)).toEqual(["an answer"]);
      await between();
      follow(MARCUS);
      await backlog(theirs);
      await isInTheRoom("hi all");
    });

    it("goes to the person when the id turns out to be somebody's key", async () => {
      follow(MARCUS);
      await backlog({ ...theirs, g: LUNA }, { ...mine, to: [LUNA] });
      expect(texts(LUNA)).toEqual(["hi all", "an answer"]);
      await between();
      await arrive({ from: LUNA, to: [ME], text: "hey", ago: 50 });
      expect(texts(LUNA)).toEqual(["an answer", "hey"]);
      expect(row(LUNA)?.isRoom).toBeFalsy();
      expect(texts(GROUP)).toEqual(["hi all"]);
    });

    it("is none when it was written here", async () => {
      await sendDM(LUNA, "hi luna");
      await settled();
      await between();
      follow(MARCUS);
      await backlog({ ...theirs, g: LUNA });
      expect(texts(LUNA)).toEqual(["hi luna"]);
      expect(texts(GROUP)).toEqual(["hi all"]);
    });
  });

  it("stays when whoever opened the room comes with the last part of a long backlog", async () => {
    follow(MARCUS);
    decryptQueue.caughtUp = false;
    await backlog({ from: ZARA, to: [ME, MARCUS], g: ROOM, text: "and now?", ago: 200 }, mine);
    await vi.advanceTimersByTimeAsync(8000);
    await backlog(theirs);
    expect(texts(ROOM)).toEqual(["hi all", "and now?", "an answer"]);
    expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA].sort(), g: ROOM });
  });

  it("is none when it was written here while the room opened", async () => {
    await backlog({ ...mine, to: [LUNA] });
    follow(MARCUS);
    h.sign = async () => {
      h.sign = null;
      await backlog({ ...theirs, g: LUNA });
      expect(texts(LUNA)).toEqual(["hi all", "an answer"]);
    };
    expect(await sendDM(LUNA, "hi luna")).toBe(LUNA);
    await settled();
    expect(texts(LUNA)).toEqual(["an answer", "hi luna"]);
    expect(texts(GROUP)).toEqual(["hi all"]);
  });

  it("stays when somebody names the id in another room", async () => {
    const names: Message = { from: KAI, to: [ME, LUNA, ROOM], g: "8".repeat(64), text: "others", ago: 300 };
    for (const batches of [[[opened], [names], [mine]], [[opened], [names, mine]], ...orders([opened, names, mine]).map((order) => [order])]) {
      signIn();
      for (const batch of batches) await backlog(...batch);
      expect(texts(ROOM)).toEqual(["hi all", "an answer"]);
      expect(texts("8".repeat(64))).toEqual(["others"]);
      expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA].sort(), g: ROOM });
    }
  });

  it("is always for a person from the date on when answers name the people", async () => {
    vi.setSystemTime((ROOM_ANSWERS_NAME_PEOPLE_SINCE + 7200) * 1000);
    for (const order of orders([opened, mine])) {
      for (const batches of [order.map((m) => [m]), [order]]) {
        signIn();
        for (const batch of batches) await backlog(...batch);
        await isForAPerson();
      }
    }
    signIn();
    await backlog({ ...mine, ago: 7300 }, { ...opened, ago: 7400 });
    await isInTheRoom("hi all");
  });

  it("counts as written now when its date is ahead of the clock", async () => {
    await backlog(opened, { ...mine, ago: now() - ROOM_ANSWERS_NAME_PEOPLE_SINCE - 3600 });
    await isInTheRoom("hi all");
  });

  it("moves nothing when it is a reaction", async () => {
    const id = await arrive(theirs);
    await settled();
    await arrive({ from: ME, to: [ROOM], kind: 7, text: "🔥", tags: [["e", id]] });
    expect(dm().messages[ROOM]).toMatchObject([{ content: "hi all", reactions: { "🔥": [ME] } }]);
    expect(row(ROOM)?.isRoom).toBe(true);
  });

  describe("when the follow list comes later than the messages", () => {
    const onANewComputer = () => {
      store.dispatch(resetAll());
      resetEventPipelineCaches();
      store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
      decryptQueue.caughtUp = true;
    };
    const order = orders([theirs, mine]);

    it.each(order)("waits for it (%#)", async (...messages) => {
      onANewComputer();
      await backlog(...messages);
      expect(all()).toEqual([]);
      follow(MARCUS);
      await settled();
      await isInTheRoom("hi all");
    });

    it.each(order)("is for a person when nobody of the room is on it (%#)", async (...messages) => {
      onANewComputer();
      await backlog(...messages);
      follow(KAI);
      await settled();
      await isForAPerson();
    });

    it("waits no longer than ten seconds", async () => {
      onANewComputer();
      await backlog(mine, theirs);
      await vi.advanceTimersByTimeAsync(10_000);
      await isForAPerson();
      await backlog({ ...theirs, text: "at once", ago: 0 });
      expect(texts(GROUP)).toContain("at once");
    });

    it.each([
      ["waits where the room is here already", 1000],
      ["goes on waiting while the backlog is read", 60_000],
    ])("%s", async (_what, ms) => {
      follow(MARCUS);
      await backlog(theirs);
      flushPendingSave();
      onANewComputer();
      await loadDMState();
      await settleSavedRooms();
      await arrive(mine);
      const open = closed();
      await arrive({ from: LUNA, to: [ME], text: "hey", ago: 50 });
      await vi.advanceTimersByTimeAsync(ms);
      expect(all()).toEqual(["hi all"]);
      follow(MARCUS);
      open();
      await settled();
      await isInTheRoom("hi all");
    });
  });
});

describe("what comes with a message goes where the message goes", () => {
  it("a reaction, an edit, a deletion and the typing hint of somebody I have a chat with", async () => {
    await backlog({ from: MARCUS, to: [ME, ZARA], g: ROOM, text: "hi all", ago: 900 });
    const mine = await arrive({ from: ME, to: [LUNA], text: "mine", ago: 800 });
    const first = await arrive({ from: LUNA, to: [ME], g: ROOM, text: "first", ago: 700 });
    const second = await arrive({ from: LUNA, to: [ME], g: ROOM, text: "second", ago: 600 });
    await settled();
    const says = (tags: string[][], more: Partial<Message> = {}) => arrive({ from: LUNA, to: [ME], g: ROOM, tags, ...more });
    await says([["e", mine]], { kind: 7, text: "🔥" });
    await says([["type", "dm_edit"], ["e", first]], { text: "changed" });
    await says([["type", "dm_delete"], ["e", second]]);
    await says([], { kind: 20014 });
    expect(dm().messages[LUNA]).toMatchObject([
      { content: "mine", reactions: { "🔥": [LUNA] } },
      { content: "first", editedContent: "changed" },
      { isDeleted: true },
    ]);
    expect(Object.keys(dm().typing)).toEqual([LUNA]);
    expect(texts(ROOM)).toEqual(["hi all"]);
  });

  it("a reaction in the room is there when the message moves into it", async () => {
    await backlog({ from: MARCUS, to: [ME, ZARA], g: ROOM, text: "hi all", ago: 900 });
    const kais = await arrive({ from: KAI, to: [ME, MARCUS, ZARA], g: ROOM, text: "kai here", ago: 600 });
    await settled();
    const likes = (from: string, ...to: string[]) => arrive({ from, to: [ME, ...to], g: ROOM, kind: 7, text: "👍", tags: [["e", kais]] });
    await likes(KAI, MARCUS, ZARA);
    await likes(MARCUS, ZARA, KAI);
    expect(dm().messages[KAI]).toMatchObject([{ content: "kai here", reactions: { "👍": [KAI] } }]);
    await backlog({ from: ZARA, to: [ME, MARCUS, KAI], g: ROOM, text: "this is kai", ago: 300 });
    expect(dm().messages[ROOM][1]).toMatchObject({ content: "kai here", reactions: { "👍": [KAI, MARCUS] } });
    expect(dm().pendingReactions).toEqual({});
  });
});

describe("a date ahead of the clock", () => {
  it("counts as the time the message arrived, for its place and for the room's title", async () => {
    await backlog({ from: MARCUS, to: [ME, ZARA], g: ROOM, text: "from next year", subject: "Later", ago: -31_536_000 });
    expect(dm().messages[ROOM][0].createdAt).toBeLessThanOrEqual(now());
    await vi.advanceTimersByTimeAsync(60_000);
    await backlog({ from: ZARA, to: [ME, MARCUS], g: ROOM, text: "after it", subject: "Now" });
    expect(texts(ROOM)).toEqual(["from next year", "after it"]);
    expect(row(ROOM)).toMatchObject({ subject: "Now", lastMessagePreview: "after it" });
  });

  it("stays when clocks can differ that much", async () => {
    await backlog({ from: LUNA, to: [ME], text: "a fast clock", ago: -90 });
    expect(dm().messages[LUNA][0].createdAt).toBeGreaterThan(now() + 60);
  });

  it("of a message that is saved already is put right at the next start", async () => {
    const at = now() + 31_536_000;
    h.saved.set("dm_state", JSON.stringify({
      messages: { [LUNA]: [{ id: "w", wrapId: "w", senderPubkey: LUNA, content: "from next year", createdAt: at }] },
      contacts: [{ pubkey: LUNA, lastMessageAt: at, lastMessagePreview: "from next year", unreadCount: 1 }],
      processedWrapIds: ["w"],
    }));
    await start();
    expect(row(LUNA)!.lastMessageAt).toBeLessThanOrEqual(now());
    await vi.advanceTimersByTimeAsync(5000);
    await arrive({ from: LUNA, to: [ME], text: "after it" });
    expect(texts(LUNA)).toEqual(["from next year", "after it"]);
    expect(row(LUNA)!.lastMessagePreview).toBe("after it");
  });
});

describe("a clock that is slow at one start", () => {
  it("changes no date, and what arrives meanwhile is below what is here", async () => {
    const HOUR = 3600;
    await backlog(
      { from: LUNA, to: [ME], text: "first", ago: 4 * HOUR },
      { from: ME, to: [LUNA], text: "mine", ago: 3 * HOUR },
      { from: LUNA, to: [ME], text: "last", ago: 2 * HOUR },
      { from: MARCUS, to: [ME], text: "marcus", ago: 10 * HOUR },
    );
    const dates = () => dm().messages[LUNA].map((m) => m.createdAt);
    const rows = () => dm().contacts.map((c) => [c.pubkey, c.lastMessageAt]);
    const before = [dates(), rows()];
    vi.setSystemTime(Date.now() - 5 * HOUR * 1000);
    await restart();
    expect([dates(), rows()]).toEqual(before);
    // Sent an hour ago, by a clock that is right.
    await backlog({ from: LUNA, to: [ME], text: "new", ago: -4 * HOUR });
    expect(texts(LUNA)).toEqual(["first", "mine", "last", "new"]);

    vi.setSystemTime(Date.now() + 5 * HOUR * 1000);
    await restart();
    expect(texts(LUNA)).toEqual(["first", "mine", "last", "new"]);
    expect(dates().slice(0, 3)).toEqual(before[0]);
    expect(dm().messages[LUNA].every((m) => m.sentAt === undefined)).toBe(true);
  });
});

describe("whatever comes, in any order, in parts and with restarts", () => {
  it.each([
    ["before 2027-06-01", -1],
    ["after", 1],
  ])("every message stands once, one of mine with whom it names or in the room it means: %s", async (_when, side) => {
    vi.setSystemTime((ROOM_ANSWERS_NAME_PEOPLE_SINCE + side * 86_400) * 1000);
    // The same numbers in every run.
    let seed = 1;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const everybody = [ME, LUNA, MARCUS, ZARA, KAI];
    for (let run = 0; run < 150; run++) {
      signIn();
      const messages = Array.from({ length: 6 }, (_, i): Message => ({
        from: everybody[random(2) && random(5)],
        to: random(6) ? everybody.filter(() => random(2)) : [ROOM],
        g: [undefined, ROOM, ROOM.replace(/7/g, "8"), KAI, LUNA][random(5)],
        text: `${i}`,
        ago: 900 - 10 * i,
      }));
      for (const left = [...messages]; left.length; ) {
        await backlog(...Array.from({ length: Math.min(left.length, 1 + random(4)) }, () => left.splice(random(left.length), 1)[0]));
        if (random(3) === 0) await restart();
      }
      const set = messages.map(({ from, to, g }) => [from, "to", ...to, "g", g].map((s = "") => s.slice(0, 4)).join(" ")).join("\n");
      expect(all(), set).toEqual(messages.map((m) => m.text));
      for (const [id, here] of Object.entries(dm().messages)) {
        const people = row(id)!.isRoom ? peopleIn(id) : [id];
        for (const { from, to, g } of here.map((m) => messages[Number(m.content)])) {
          const named = [...new Set([from, ...to])].filter((key) => key !== ME).sort();
          if (from !== ME) expect(named.length > 1 && to.includes(ME) ? people : [id], set).toContain(from);
          else if (named.length > 1) expect(people, set).toEqual(g ? expect.arrayContaining(named) : named);
          else expect(side < 0 ? [id] : people, set).toEqual([named[0] ?? ME]);
        }
      }
    }
  });
});

describe("what works as before", () => {
  describe.each(BETWEEN)("%s", (_when, between) => {
    it("a room made here, and the answers in it", async () => {
      const id = createRoom([MARCUS, ZARA], "Trip");
      expect(await answer(id, "hello")).toEqual({ to: [MARCUS, ZARA].sort(), g: id });
      await between();
      await backlog({ from: ZARA, to: [ME, MARCUS], g: id, subject: "Trip", text: "hi" });
      expect(texts(id)).toEqual(["hello", "hi"]);
      expect(row(id)).toMatchObject({ isRoom: true, subject: "Trip", unreadCount: 1 });
      expect(await answer(id)).toEqual({ to: [MARCUS, ZARA].sort(), g: id });
      expect(dm().contacts).toHaveLength(1);
    });

    it("a room made in another app, and the answers in it", async () => {
      await backlog({ from: MARCUS, to: [ME, ZARA], g: ROOM, subject: "Trip", text: "hello", ago: 60 });
      expect(row(ROOM)).toMatchObject({ isRoom: true, subject: "Trip", unreadCount: 1 });
      await between();
      expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA].sort(), g: ROOM });
      expect(texts(ROOM)).toEqual(["hello", "answer"]);
    });

    it("a room without an id of its own", async () => {
      await backlog({ from: MARCUS, to: [ME, ZARA], text: "hello", ago: 60 });
      await between();
      expect(await answer(roomOf(MARCUS, ZARA))).toEqual({ to: [MARCUS, ZARA].sort(), g: undefined });
      await backlog({ from: ZARA, to: [ME, MARCUS], g: roomOf(MARCUS, ZARA), text: "hi" });
      expect(texts(roomOf(MARCUS, ZARA))).toEqual(["hello", "answer", "hi"]);
    });

    it("my messages from another device", async () => {
      await backlog({ from: ME, to: [LUNA], text: "to luna", ago: 90 }, { from: ME, to: [MARCUS, ZARA], g: ROOM, text: "to all", ago: 60 });
      await between();
      await backlog({ from: ME, to: [LUNA], text: "once more", ago: 30 }, { from: ME, to: [MARCUS, ZARA], g: ROOM, text: "again", ago: 30 });
      expect(texts(LUNA)).toEqual(["to luna", "once more"]);
      expect(texts(ROOM)).toEqual(["to all", "again"]);
      expect((await answer(ROOM)).to).toEqual([MARCUS, ZARA].sort());
    });

    it("notes to self", async () => {
      await backlog({ from: ME, to: [ME], text: "a note" });
      await between();
      expect(texts(ME)).toEqual(["a note"]);
      expect(row(ME)).toMatchObject({ unreadCount: 0 });
    });
  });
});

describe("the account is switched meanwhile", () => {
  const other = person();
  it("while a wrap is opened: it is not filed, nor marked as seen, in the other account", async () => {
    h.open = async () => signIn(other.key);
    await backlog({ from: LUNA, to: [ME], text: "for me" });
    expect(all()).toEqual([]);
    expect(dm().processedWrapIds).toEqual([]);
  });

  it("before a room opens: nothing opens in the other account", async () => {
    await arrive({ from: MARCUS, to: [ME, ZARA], g: ROOM, text: "hi all" });
    signIn(other.key);
    await settled();
    expect(all()).toEqual([]);
  });

  it.each([
    ["a message", (id: string) => sendDM(id, "sent")],
    ["a file", (id: string) => sendDMFile(id, { url: "https://b/x", fileType: "image/png", key: "1".repeat(64), nonce: "2".repeat(24), x: "3".repeat(64), ox: "4".repeat(64) })],
  ])("while %s goes out: it is not filed in the other account", async (_what, send) => {
    const sending = send(LUNA).catch(() => {});
    signIn(other.key);
    await sending;
    expect(dm().contacts).toEqual([]);
  });
});

describe("rooms that were saved before the rules", () => {
  let saved = 0;
  const said = (senderPubkey: string, content: string, ago = 100): DMMessage => {
    const id = `old${++saved}`;
    return { id, wrapId: id, rumorId: `r-${id}`, senderPubkey, content, createdAt: now() - ago };
  };
  /** That is what the disk has: these messages, in the order they came, and this list, with me on it. */
  async function had(id: string, participants: string[], messages: DMMessage[], more: Partial<DMContact> = {}, others: Record<string, DMMessage[]> = {}) {
    const contact = (pubkey: string, msgs: DMMessage[]) => ({
      pubkey, lastMessageAt: msgs[msgs.length - 1].createdAt, lastMessagePreview: msgs[msgs.length - 1].content, unreadCount: 0,
    });
    h.saved.set("dm_state", JSON.stringify({
      messages: { [id]: [...messages].sort((a, b) => a.createdAt - b.createdAt), ...others },
      contacts: [{ ...contact(id, messages), isRoom: true, participants, ...more }, ...Object.entries(others).map(([k, m]) => contact(k, m))],
      processedWrapIds: [...messages, ...Object.values(others).flat()].map((m) => m.wrapId),
      lastReadTimestamps: {},
    }));
    const before = [...messages, ...Object.values(others).flat()].map((m) => m.content).sort();
    await start();
    expect(all()).toEqual(before); // nothing is lost
  }

  it.each<[string, DMMessage[], () => void]>([
    ["somebody I follow", [], () => store.dispatch(setFollowList({ follows: [LUNA], createdAt: 1 }))],
    ["somebody who wrote there", [said(LUNA, "from luna", 500)], () => {}],
  ])("a room under the key of %s is the chat with them, and what others wrote is in the chats with those", async (_who, theirs, know) => {
    const messages = [...theirs, said(ME, "mine", 400), said(MARCUS, "from marcus", 300), said(ZARA, "from zara", 200)];
    h.saved.clear();
    // The follow list is read before the messages are.
    const signedIn = store.subscribe(() => {
      if (store.getState().identity.pubkey && !store.getState().identity.followList.length) know();
    });
    await had(LUNA, [ZARA, ME, MARCUS], messages, { subject: "Trip", unreadCount: 2 });
    signedIn();
    expect(row(LUNA)).toEqual(expect.objectContaining({ pubkey: LUNA, unreadCount: 0 }));
    expect(row(LUNA)).not.toHaveProperty("isRoom");
    expect(row(LUNA)).not.toHaveProperty("participants");
    expect(row(LUNA)).not.toHaveProperty("subject");
    expect(texts(LUNA)).toEqual([...theirs.map((m) => m.content), "mine"]);
    expect(texts(MARCUS)).toEqual(["from marcus"]);
    expect(row(MARCUS)).toMatchObject({ unreadCount: 1, lastMessagePreview: "from marcus" });
    expect(texts(ZARA)).toEqual(["from zara"]);
    expect(await answer(LUNA)).toEqual({ to: [LUNA], g: undefined });
  });

  it("a room with a random id stays, with the people on its list and the writers I know", async () => {
    await had(
      ROOM,
      [ZARA, ME, MARCUS],
      [said(MARCUS, "from marcus", 500), said(KAI, "from kai", 400), said(LUNA, "from luna", 300), said(ME, "mine", 200)],
      { subject: "Trip" },
      { [LUNA]: [said(ME, "hey luna", 900)] },
    );
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA, LUNA].sort());
    expect(row(ROOM)?.participants).not.toContain(ME);
    expect(texts(ROOM)).toEqual(["from marcus", "from luna", "mine"]);
    expect(texts(KAI)).toEqual(["from kai"]);
    expect(texts(LUNA)).toEqual(["hey luna"]);
    expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA, LUNA].sort(), g: ROOM });

    // One of its people names kai: then kai was in the room all along.
    await backlog({ from: ZARA, to: [ME, MARCUS, KAI], g: ROOM, text: "all of us" });
    expect(texts(ROOM)).toEqual(["from marcus", "from kai", "from luna", "mine", "answer", "all of us"]);
    expect(row(KAI)).toBeUndefined();
  });

  it.each([["", 300], [", also with an older date", 600]])(
    "a list from somebody I neither know nor have answered does not count%s",
    async (_when, ago) => {
      const theirs = [said(MARCUS, "from marcus", 500), said(ZARA, "from zara", 450)];
      await had(ROOM, [KAI, ME, LUNA], [...theirs, said(ME, "mine", 400), said(KAI, "from kai", ago)], { subject: "Trip" });
      expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
      expect(texts(ROOM)).toEqual(["from marcus", "from zara", "mine"]);
      expect(texts(KAI)).toEqual(["from kai"]);
      expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA].sort(), g: ROOM });
    },
  );

  it("a list that came with a message that is gone does not count", async () => {
    const left = [said(MARCUS, "from marcus", 500), said(ZARA, "from zara", 450), said(ME, "mine", 400), said(MARCUS, "again", 300)];
    await had(ROOM, [KAI, ME, LUNA], left);
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
    expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA].sort(), g: ROOM });
  });

  it("a date far ahead is not when the room began, nor when it got its name", async () => {
    await had(
      ROOM,
      [MARCUS, ME, ZARA],
      [said(MARCUS, "from marcus", 500), said(ME, "mine", 400), said(MARCUS, "from next year", -31_536_000)],
      { subject: "Trip" },
    );
    expect(row(ROOM)?.openedAt).toBeLessThanOrEqual(now());
    await vi.advanceTimersByTimeAsync(5000);
    await backlog({ from: ZARA, to: [ME, MARCUS], g: ROOM, subject: "Later", text: "after it" });
    expect(row(ROOM)).toMatchObject({ subject: "Later", lastMessagePreview: "after it" });
  });

  it("a list from somebody I have answered there counts", async () => {
    await had(ROOM, [MARCUS, ME, ZARA], [said(MARCUS, "one", 500), said(ME, "mine", 400), said(MARCUS, "two", 300)]);
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
  });

  it("whoever wrote after me stays when there is nobody else", async () => {
    await had(ROOM, [KAI, ME, ZARA], [said(ME, "mine", 500), said(MARCUS, "from marcus", 400), said(ZARA, "from zara", 300)]);
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
    expect(texts(ROOM)).toEqual(["mine", "from marcus", "from zara"]);
  });

  it("the messages of a room without anybody I know wait with their senders until it is opened again", async () => {
    await had(ROOM, [ZARA, ME, MARCUS], [said(MARCUS, "from marcus", 500), said(ZARA, "from zara", 400)], { subject: "Trip" });
    expect(dm().contacts.map((c) => [c.pubkey, !!c.isRoom]).sort()).toEqual([[MARCUS, false], [ZARA, false]].sort());
    await backlog({ from: MARCUS, to: [ME, ZARA], g: ROOM, subject: "Trip", text: "again" });
    expect(texts(ROOM)).toEqual(["from marcus", "from zara", "again"]);
    expect(dm().contacts).toHaveLength(1);
  });

  it("the chat with the only one I am sure of goes back into the room when they name its people", async () => {
    await had(ROOM, [KAI, ME, LUNA], [said(MARCUS, "from marcus", 500), said(ME, "mine", 400), said(KAI, "from kai", 300)]);
    expect(texts(MARCUS)).toEqual(["from marcus", "mine"]);
    expect(await answer(MARCUS)).toEqual({ to: [MARCUS], g: undefined });
    await backlog({ from: MARCUS, to: [ME, ZARA], g: ROOM, text: "all of us" });
    expect(texts(ROOM)).toEqual(["from marcus", "mine", "all of us"]);
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
    expect(texts(MARCUS)).toEqual(["answer"]);
  });

  it("our own list counts, also after an earlier version was used for a while", async () => {
    await backlog({ from: MARCUS, to: [ME, ZARA], g: ROOM, text: "hi all", ago: 900 });
    flushPendingSave();
    const state = JSON.parse(h.saved.get("dm_state")!);
    const fromKai = said(KAI, "from kai", 50);
    state.messages[ROOM].push(fromKai);
    state.processedWrapIds.push(fromKai.wrapId);
    state.contacts[0].participants = [KAI, LUNA, ME];
    h.saved.set("dm_state", JSON.stringify(state));
    await start();
    expect(peopleIn(ROOM)).toEqual([MARCUS, ZARA].sort());
    expect(texts(ROOM)).toEqual(["hi all"]);
    expect(texts(KAI)).toEqual(["from kai"]);
    expect(await answer(ROOM)).toEqual({ to: [MARCUS, ZARA].sort(), g: ROOM });
  });

  it("a room under the key of its people stays theirs", async () => {
    await had(roomOf(MARCUS, ZARA), [KAI, ME, MARCUS], [said(ZARA, "from zara", 300), said(KAI, "from kai", 200)]);
    expect(peopleIn(roomOf(MARCUS, ZARA))).toEqual([MARCUS, ZARA].sort());
    expect(texts(roomOf(MARCUS, ZARA))).toEqual(["from zara"]);
    expect(texts(KAI)).toEqual(["from kai"]);
  });

  it.each([["any word", "room-1"], ["the key of other people", [LUNA, MARCUS, ZARA].sort().join(",")]])(
    "a room under %s goes on under the key of its people",
    async (_what, id) => {
      await had(id, [ZARA, ME, MARCUS], [said(MARCUS, "from marcus", 300), said(KAI, "from kai", 200), said(ME, "mine", 100)], { subject: "Trip" });
      expect(texts(roomOf(MARCUS, ZARA))).toEqual(["from marcus", "mine"]);
      expect(row(roomOf(MARCUS, ZARA))).toMatchObject({ isRoom: true, subject: "Trip" });
      expect(texts(KAI)).toEqual(["from kai"]);
      expect(row(id)).toBeUndefined();
      expect(await answer(roomOf(MARCUS, ZARA))).toEqual({ to: [MARCUS, ZARA].sort(), g: undefined });
    },
  );

  it("a room of two is the chat with the other one", async () => {
    await had(ROOM, [MARCUS, ME], [said(MARCUS, "from marcus", 300), said(ME, "mine", 200)]);
    expect(dm().contacts.map((c) => c.pubkey)).toEqual([MARCUS]);
    expect(texts(MARCUS)).toEqual(["from marcus", "mine"]);
    expect(await answer(MARCUS)).toEqual({ to: [MARCUS], g: undefined });
  });

  it.each([
    ["the conversation is deleted", () => store.dispatch(deleteDMConversation(ROOM))],
    ["the account is switched", () => signIn(ZARA)],
  ])("are left alone when %s meanwhile", async (_what, change) => {
    const message = said(MARCUS, "from marcus");
    const contact = { pubkey: ROOM, isRoom: true, participants: [MARCUS, ZARA], lastMessageAt: message.createdAt, lastMessagePreview: "", unreadCount: 0 };
    store.dispatch(restoreDMState({ messages: { [ROOM]: [message] }, contacts: [contact] }));
    const sorting = settleSavedRooms();
    change();
    await sorting;
    expect(dm().contacts).toEqual([]);
    expect(all()).toEqual([]);
  });

  it("are left alone when another account that has the same room signs in meanwhile", async () => {
    const message = said(MARCUS, "from marcus");
    const contact = { pubkey: ROOM, isRoom: true, participants: [MARCUS, ZARA], lastMessageAt: message.createdAt, lastMessagePreview: "", unreadCount: 0 };
    const saved = { messages: { [ROOM]: [message] }, contacts: [contact] };
    store.dispatch(restoreDMState(saved));
    const sorting = settleSavedRooms();
    signIn(KAI);
    store.dispatch(restoreDMState(saved));
    const before = dm();
    await sorting;
    expect(dm()).toBe(before);
  });

  it("are sorted once", async () => {
    await had(ROOM, [ZARA, ME, MARCUS], [said(MARCUS, "from marcus", 500), said(KAI, "from kai", 400), said(ME, "mine", 300)]);
    const before = dm();
    await restart();
    expect(dm().contacts).toEqual(before.contacts);
    expect(dm().messages).toEqual(before.messages);
  });
});
