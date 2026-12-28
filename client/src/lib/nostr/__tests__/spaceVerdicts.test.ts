/**
 * A space's own relay decides what is posted there. What it refuses has to go
 * again from everywhere sending put it, with its words kept and the reason said;
 * and it is never sent again by itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import type { Space, SpaceChannel } from "@/types/space";

const h = vi.hoisted(() => ({
  store: null as unknown as ReturnType<typeof import("@/__tests__/helpers/createTestStore").createTestStore>,
  deleteOutbox: vi.fn().mockResolvedValue(undefined),
  deleteEvent: vi.fn().mockResolvedValue(undefined),
  forget: vi.fn(),
  reread: vi.fn(),
}));
vi.mock("@/store", () => ({
  store: {
    getState: () => h.store.getState(),
    dispatch: (a: Parameters<typeof h.store.dispatch>[0]) => h.store.dispatch(a),
  },
}));
vi.mock("@/lib/db/outboxStore", () => ({
  putOutbox: vi.fn().mockResolvedValue(undefined),
  deleteOutbox: h.deleteOutbox,
  getAllOutbox: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/db/eventStore", () => ({ deleteEvent: h.deleteEvent }));
vi.mock("@/lib/nostr/relayManager", () => ({ relayManager: { publish: vi.fn() } }));
vi.mock("../forgetSeen", () => ({ forgetSeenEvents: h.forget }));

import { addEvent, indexChatMessage, indexEditedMessage } from "@/store/slices/eventsSlice";
import { addTrack } from "@/store/slices/musicSlice";
import { addReaction, selectMyReaction } from "@/store/slices/reactionsSlice";
import { makeTrack } from "@/__tests__/fixtures/music";
import { momentLabel } from "@/features/spaces/postingLimits";
import { publishOutbox } from "../publishOutbox";
import { noteRefusal } from "../publishRefusals";
import {
  awaitNewVerdict,
  confirmSpacePost,
  takeBackIfRefused,
  wasRefused,
  wireSpaceVerdicts,
} from "../spaceVerdicts";

const ME = "aa".repeat(32);
const HOST = "wss://relay.example";
const MIRROR = "wss://mirror.example";
const GENERAL = "s1:general";
const NO = "restricted: only admins can post in this channel";

const channel = (over: Partial<SpaceChannel>): SpaceChannel =>
  ({ id: "general", spaceId: "s1", type: "chat", label: "general", isDefault: true, adminOnly: false, slowModeSeconds: 0, ...over }) as SpaceChannel;

let n = 0;
const post = (over: Partial<NostrEvent> = {}): NostrEvent => ({
  id: `event-${++n}`,
  pubkey: ME,
  created_at: 1_700_000_000 + n,
  kind: EVENT_KINDS.CHAT_MESSAGE,
  tags: [["h", "s1"], ["channel", "general"]],
  content: "hello",
  sig: "s",
  ...over,
});

/** What sending does before any relay has answered. */
function send(event: NostrEvent, shown = event, key = GENERAL) {
  publishOutbox.record(event, [HOST]);
  h.store.dispatch(addEvent({ ...shown, id: event.id }));
  h.store.dispatch(indexChatMessage({ groupId: key, eventId: event.id }));
}
const answer = (event: NostrEvent, message?: string, relay = HOST) =>
  message ? noteRefusal(event.id, message, relay) : publishOutbox.handleOK(event.id, true, relay);

const inChannel = (key = GENERAL) => h.store.getState().events.chatMessages[key] ?? [];
const refused = (key = GENERAL) => h.store.getState().spacePosts.refused[key] ?? [];

beforeEach(() => {
  const base = createTestStore().getState();
  h.store = createTestStore({
    ...base,
    identity: { ...base.identity, pubkey: ME },
    spaces: {
      ...base.spaces,
      list: [{ id: "s1", name: "Night School", hostRelay: HOST, mode: "read-write" } as Space],
      channels: {
        s1: [channel({}), channel({ id: "slow", label: "slow", isDefault: false, slowModeSeconds: 60 })],
      },
    },
  });
  for (const f of [h.deleteOutbox, h.deleteEvent, h.forget, h.reread]) f.mockClear();
  wireSpaceVerdicts(h.reread);
});
afterEach(() => vi.useRealTimers());

describe("a refusal we didn't see coming", () => {
  it("has the space's settings read again, whatever was refused", () => {
    for (const e of [post(), post({ kind: EVENT_KINDS.REACTION, tags: [["e", "x"], ["h", "s1"]], content: "+" })]) {
      publishOutbox.record(e, [HOST]);
      answer(e, NO);
      expect(h.reread).toHaveBeenLastCalledWith("s1");
    }
    expect(h.reread).toHaveBeenCalledTimes(2);
  });

  it("doesn't when it was no setting that refused it", () => {
    for (const message of [
      `restricted: you are muted in this space until ${1_700_000_900}`,
      "invalid: event is too large",
      "auth-required: not a member of this group (banned)",
    ]) {
      const e = post();
      publishOutbox.record(e, [HOST]);
      answer(e, message);
    }
    expect(h.reread).not.toHaveBeenCalled();
  });
});

describe("a message the space's relay refuses", () => {
  it("goes from the channel, and is kept with the reason", () => {
    const e = post();
    send(e);
    answer(e, NO);
    expect(inChannel()).not.toContain(e.id);
    expect(h.store.getState().events.entities[e.id]).toBeUndefined();
    expect(refused()).toEqual([{ event: e, message: NO }]);
    expect(h.deleteEvent).toHaveBeenCalledWith(e.id);
    expect(h.forget).toHaveBeenCalledWith([e.id]);
  });

  it("is dropped from the outbox, so no reconnect sends it later", () => {
    const e = post();
    send(e);
    answer(e, "restricted: slow mode is on in this channel, you can post again in 9 seconds, at 1700000100");
    expect(h.deleteOutbox).toHaveBeenCalledWith(e.id);
    expect(publishOutbox.awaitsHost(e.id)).toBe(false);
  });

  it("goes also when a mirror took it, and stays when only a mirror refused it", () => {
    const e = post();
    send(e);
    answer(e, undefined, MIRROR);
    answer(e, NO);
    expect(inChannel()).not.toContain(e.id);

    const f = post();
    send(f);
    answer(f, NO, MIRROR);
    expect(inChannel()).toContain(f.id);
    expect(refused().map((p) => p.event.id)).toEqual([e.id]);
  });

  it("stays when the answer is about the moment, not the message", () => {
    for (const message of ["rate-limited: slow down", "error: database", "auth-required: sign in first"]) {
      const e = post();
      send(e);
      answer(e, message);
      expect(inChannel(), message).toContain(e.id);
      expect(h.deleteOutbox, message).not.toHaveBeenCalled();
    }
  });

  it("is taken back again when the refusal came before sending was done here", () => {
    const e = post();
    publishOutbox.record(e, [HOST]);
    answer(e, NO);
    expect(wasRefused(e.id)).toBe(true);
    // The rest of the send puts it into the store after all.
    h.store.dispatch(addEvent(e));
    h.store.dispatch(indexChatMessage({ groupId: GENERAL, eventId: e.id }));
    takeBackIfRefused(e);
    expect(inChannel()).not.toContain(e.id);
    expect(refused()).toHaveLength(1);
  });

  it("without a channel tag belongs to the default chat channel", () => {
    const e = post({ tags: [["h", "s1"]] });
    send(e);
    answer(e, NO);
    expect(inChannel()).not.toContain(e.id);
    expect(refused()).toHaveLength(1);
  });

  it("of the account that was signed in before isn't offered to this one to send again", () => {
    // The outbox outlives a switch of account, and so do its answers.
    const e = post({ pubkey: "bb".repeat(32) });
    send(e);
    answer(e, NO);
    expect(inChannel()).not.toContain(e.id);
    expect(h.store.getState().events.entities[e.id]).toBeUndefined();
    expect(h.deleteEvent).toHaveBeenCalledWith(e.id);
    expect(h.store.getState().spacePosts.refused).toEqual({});
  });

  it("in an encrypted space keeps the words, not the sealed event", () => {
    const sealed = post({ kind: 4290, tags: [["h", "s1"]], content: "…" });
    const opened = post({ content: "a secret" });
    send(sealed, opened);
    answer(sealed, "restricted: your role can't send messages here");
    expect(inChannel()).not.toContain(sealed.id);
    expect(refused()[0].event).toMatchObject({ id: sealed.id, kind: 9, content: "a secret" });
  });
});

describe("a refused edit", () => {
  const original = post({ content: "first" });
  const edit = (content: string, at: number) =>
    post({ content, created_at: at, tags: [["h", "s1"], ["channel", "general"], ["e", original.id, "", "edit"]] });
  const sendEdit = (e: NostrEvent) => {
    publishOutbox.record(e, [HOST]);
    h.store.dispatch(addEvent(e));
    h.store.dispatch(indexEditedMessage({ originalId: original.id, editEventId: e.id }));
  };

  it("gives the message its previous words back", () => {
    send(original);
    const one = edit("second", 1_700_000_100);
    const two = edit("third", 1_700_000_200);
    sendEdit(one);
    answer(one);
    sendEdit(two);
    answer(two, NO);
    expect(h.store.getState().events.editedMessages[original.id]).toBe(one.id);
    expect(inChannel()).toContain(original.id);
    expect(refused().map((p) => p.event.content)).toEqual(["third"]);
  });

  it("leaves a message that was never edited before as it was written", () => {
    send(original);
    const one = edit("second", 1_700_000_100);
    sendEdit(one);
    answer(one, NO);
    expect(h.store.getState().events.editedMessages[original.id]).toBeUndefined();
  });
});

describe("a refused reaction", () => {
  it("is taken off, without a message to send again", () => {
    const target = "message-1";
    const e = post({ kind: 7, content: "🔥", tags: [["h", "s1"], ["e", target], ["p", ME]] });
    publishOutbox.record(e, [HOST]);
    h.store.dispatch(addReaction({ targetEventId: target, eventId: e.id, reactor: ME, content: "🔥" }));
    expect(selectMyReaction(h.store.getState(), target, ME)).toBe("🔥");
    answer(e, "restricted: your role can't add reactions here");
    expect(selectMyReaction(h.store.getState(), target, ME)).toBeUndefined();
    expect(h.store.getState().spacePosts.refused).toEqual({});
  });
});

describe("slow mode", () => {
  const SLOW = "s1:slow";
  const inSlow = (over: Partial<NostrEvent> = {}) => post({ tags: [["h", "s1"], ["channel", "slow"]], ...over });
  const last = () => h.store.getState().spacePosts.lastPostAt[SLOW];

  beforeEach(() => vi.useFakeTimers({ now: 1_800_000_000_400 }));

  it("counts from when the relay took the message", () => {
    const e = inSlow();
    send(e, e, SLOW);
    expect(last()).toBeUndefined();
    answer(e);
    expect(last()).toBe(1_800_000_000.4);
  });

  it("goes by the end the relay names when it refuses one", () => {
    const e = inSlow();
    send(e, e, SLOW);
    answer(e, "restricted: slow mode is on in this channel, you can post again in 20 seconds, at 1800000020");
    expect(last()).toBe(1_800_000_020 - 60);
  });

  it("never lasts longer than the interval, whatever the relay's clock says", () => {
    const e = inSlow();
    send(e, e, SLOW);
    answer(e, "restricted: slow mode is on in this channel, you can post again in 20 seconds, at 1900000000");
    expect(last()).toBe(1_800_000_000.4);
  });

  it("isn't touched by an edit, a reaction, a channel without it, or another account's message", () => {
    for (const e of [
      inSlow({ tags: [["h", "s1"], ["channel", "slow"], ["e", "x", "", "edit"]] }),
      inSlow({ kind: 7 }),
      post(),
      inSlow({ pubkey: "bb".repeat(32) }),
    ]) {
      publishOutbox.record(e, [HOST]);
      answer(e);
    }
    expect(h.store.getState().spacePosts.lastPostAt).toEqual({});
  });
});

describe("confirmSpacePost", () => {
  it("waits for the yes", async () => {
    const e = post();
    send(e);
    let done = false;
    const confirmed = confirmSpacePost(e.id).then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    answer(e);
    await confirmed;
  });

  it("throws the reason as a sentence, and leaves nothing in the channel", async () => {
    const e = post();
    send(e);
    const confirmed = confirmSpacePost(e.id);
    answer(e, NO);
    await expect(confirmed).rejects.toThrow("Only admins can post in this channel.");
    expect(refused()).toEqual([]);
  });

  it("knows an answer that came before anyone asked", async () => {
    const e = post();
    send(e);
    answer(e, NO);
    await expect(confirmSpacePost(e.id)).rejects.toThrow("Only admins can post in this channel.");
  });

  it("takes silence for a yes, since the outbox goes on trying", async () => {
    vi.useFakeTimers();
    const e = post();
    send(e);
    const confirmed = confirmSpacePost(e.id, 5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(confirmed).resolves.toBeUndefined();
  });

  it("asks nobody about something posted in no space", async () => {
    const e = post({ kind: 1, tags: [] });
    publishOutbox.record(e, [HOST]);
    await expect(confirmSpacePost(e.id)).resolves.toBeUndefined();
  });

  it("goes by the newest answer when the same event is sent again", async () => {
    const e = post();
    send(e);
    answer(e, NO);
    awaitNewVerdict(e.id);
    send(e);
    answer(e);
    await expect(confirmSpacePost(e.id)).resolves.toBeUndefined();
    expect(wasRefused(e.id)).toBe(false);
    expect(inChannel()).toContain(e.id);
  });
});

describe("a release that the space's relay refuses", () => {
  const release = () => post({ kind: EVENT_KINDS.MUSIC_TRACK, tags: [["d", `track-${n}`], ["title", "Night Drive"], ["h", "s1"]] });
  const keep = ({ id, tags }: NostrEvent) => h.store.dispatch(addTrack(makeTrack(ME, tags[0][1], { title: "Night Drive", eventId: id })));
  /** What the bell says; the part of the app that says it is loaded on demand. */
  const bell = async () => {
    await vi.dynamicImportSettled();
    return h.store.getState().notifications.notifications.map((said) => [said.title, said.body]);
  };
  const NOT_OUT = "“Night Drive” wasn't published";

  it("stays on this device, and the bell says why it is nowhere else", async () => {
    const e = release();
    publishOutbox.record(e, [HOST]);
    keep(e);
    answer(e, NO);
    expect(await bell()).toEqual([
      [NOT_OUT, "The relay refused it: only admins can post in this channel. This version is only on this device."],
    ]);
    expect(h.deleteEvent).not.toHaveBeenCalled();
    expect(refused()).toEqual([]);
  });

  it("is told once, also when the refusal came before it was kept here", async () => {
    const e = release();
    publishOutbox.record(e, [HOST]);
    answer(e, NO);
    expect(await bell()).toEqual([]);
    keep(e);
    takeBackIfRefused(e);
    takeBackIfRefused(e);
    expect((await bell()).map(([title]) => title)).toEqual([NOT_OUT]);
  });

  it("says until when I am muted as a time", async () => {
    const e = release();
    publishOutbox.record(e, [HOST]);
    keep(e);
    answer(e, "restricted: you are muted in this space until 1900000000");
    expect(await bell()).toEqual([
      [NOT_OUT, `You're muted in this space until ${momentLabel(1_900_000_000_000)}. This version is only on this device.`],
    ]);
  });

  it("isn't told by the bell when the form it was sent from says so", async () => {
    const e = release();
    publishOutbox.record(e, [HOST]);
    keep(e);
    const confirmed = confirmSpacePost(e.id);
    answer(e, NO);
    await expect(confirmed).rejects.toThrow("Only admins can post in this channel.");
    expect(await bell()).toEqual([]);
  });

  it("isn't said to be waiting once a mirror has it, though the space's own relay is silent", async () => {
    vi.useFakeTimers();
    const [taken, silent] = [release(), release()];
    for (const e of [taken, silent]) {
      publishOutbox.record(e, [HOST, MIRROR]);
      keep(e);
    }
    answer(taken, undefined, MIRROR);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    expect((await bell()).map(([, body]) => body)).toEqual(["No relay has answered. The app keeps trying for a day."]);
  });
});
