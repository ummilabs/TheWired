import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import type { Space } from "@/types/space";

vi.mock("@/features/notifications/osNotify", () => ({ showOsNotification: vi.fn() }));

import { store, resetAll } from "@/store";
import { login, setMuteList, type MuteEntry } from "@/store/slices/identitySlice";
import { setSpaces, setChannels, setActiveSpace, setActiveChannel } from "@/store/slices/spacesSlice";
import {
  setSpaceNotifSettings,
  setSpaceMute,
  clearChannelUnread,
  settleSpaceUnread,
  DEFAULT_SPACE_NOTIF_MODE,
} from "@/store/slices/notificationSlice";
import {
  evaluateCollaboratorNotification,
  evaluateDMNotification,
  evaluateFriendAcceptNotification,
  evaluateFriendRequestNotification,
  evaluateNotification,
} from "../notificationEvaluator";
import { setMyChannelOverrides } from "@/store/slices/spaceConfigSlice";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);
const SPACE = "space-1";
const CHANNEL = `${SPACE}:c1`;

const space: Space = {
  id: SPACE,
  name: "Space",
  hostRelay: "wss://host.example",
  mode: "read-write",
  isPrivate: false,
  adminPubkeys: [OTHER],
  memberPubkeys: [ME, OTHER],
  feedPubkeys: [],
  creatorPubkey: OTHER,
  createdAt: 0,
  spaceType: "platform",
};

let seq = 0;
function chat(
  opts: { mention?: boolean; content?: string; channel?: string; space?: string; agoSec?: number } = {},
): NostrEvent {
  seq += 1;
  return {
    id: seq.toString(16).padStart(64, "0"),
    pubkey: OTHER,
    kind: 9,
    created_at: Math.floor(Date.now() / 1000) + seq - (opts.agoSec ?? 0),
    tags: [
      ["h", opts.space ?? SPACE],
      ...(opts.channel ? [["channel", opts.channel]] : []),
      ...(opts.mention ? [["p", ME]] : []),
    ],
    content: opts.content ?? "hello",
    sig: "0".repeat(128),
  };
}

const n = () => store.getState().notifications;
const mentionToasts = () => n().notifications.filter((x) => x.type === "mention");
const channelEntries = () => n().notifications.filter((x) => x.type === "chat");

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  store.dispatch(setSpaces([space]));
  store.dispatch(
    setChannels({
      spaceId: SPACE,
      channels: [
        {
          id: "c1",
          spaceId: SPACE,
          type: "chat",
          label: "#chat",
          position: 0,
          isDefault: true,
          adminOnly: false,
          slowModeSeconds: 0,
          feedMode: "all",
        },
        {
          id: "c2",
          spaceId: SPACE,
          type: "chat",
          label: "music-talk",
          position: 1,
          isDefault: false,
          adminOnly: false,
          slowModeSeconds: 0,
          feedMode: "all",
        },
      ],
    }),
  );
});

const setMode = (mode: "all" | "mentions" | "nothing") =>
  store.dispatch(
    setSpaceNotifSettings({
      spaceId: SPACE,
      settings: { mode, suppressEveryone: false, suppressRoleMentions: false },
    }),
  );

describe("space chat notification modes", () => {
  it("default to 'mentions', the server's and the mobile app's default", () => {
    expect(DEFAULT_SPACE_NOTIF_MODE).toBe("mentions");
  });

  it("defaults to mentions: a mention badges and toasts, a plain message only counts unread", () => {
    evaluateNotification(chat({ mention: true }));
    expect(n().spaceMentions[SPACE]).toBe(1);
    expect(mentionToasts()).toHaveLength(1);

    evaluateNotification(chat());
    expect(n().spaceMentions[SPACE]).toBe(1);
    expect(n().channelUnread[CHANNEL]).toBe(2);
    expect(mentionToasts()).toHaveLength(1);
  });

  it("'nothing' keeps mentions to the unread dot: no badge, no toast", () => {
    setMode("nothing");
    evaluateNotification(chat({ mention: true }));
    evaluateNotification(chat());
    expect(n().spaceMentions[SPACE] ?? 0).toBe(0);
    expect(mentionToasts()).toHaveLength(0);
    expect(n().channelUnread[CHANNEL]).toBe(2);
  });

  it("'all' still badges and toasts mentions", () => {
    setMode("all");
    evaluateNotification(chat({ mention: true }));
    expect(n().spaceMentions[SPACE]).toBe(1);
    expect(mentionToasts()).toHaveLength(1);
  });

  it("a muted space silences everything, mentions included", () => {
    store.dispatch(setSpaceMute({ spaceId: SPACE, mute: { muted: true } }));
    evaluateNotification(chat({ mention: true }));
    expect(n().spaceMentions[SPACE] ?? 0).toBe(0);
    expect(n().channelUnread[CHANNEL] ?? 0).toBe(0);
    expect(mentionToasts()).toHaveLength(0);
  });

  it("'all' lists one quiet entry per channel that takes in every message, with no pop-up", () => {
    setMode("all");
    evaluateNotification(chat({ content: "first" }));
    evaluateNotification(chat({ content: "second" }));
    evaluateNotification(chat({ content: "elsewhere", channel: "c2" }));

    const entries = channelEntries();
    expect(entries.map((e) => [e.contextId, e.count ?? 1])).toEqual([
      [CHANNEL, 2],
      [`${SPACE}:c2`, 1],
    ]);
    expect(entries[0]).toMatchObject({
      quiet: true,
      toastShown: true,
      groupKey: `chat:${CHANNEL}`,
      detail: "#chat · Space",
      body: "second",
    });
    expect(n().channelUnread[`${SPACE}:c2`]).toBe(1);
  });

  it("'mentions' and 'nothing' list no channel entries", () => {
    evaluateNotification(chat());
    setMode("nothing");
    evaluateNotification(chat());
    expect(channelEntries()).toHaveLength(0);
  });

  it("a message is counted in the channel its tag names", () => {
    evaluateNotification(chat({ channel: "c2" }));
    expect(n().channelUnread[`${SPACE}:c2`]).toBe(1);
    expect(n().channelUnread[CHANNEL] ?? 0).toBe(0);
  });

  it("lists nothing for the channel being viewed, but does once the window is out of sight", () => {
    setMode("all");
    store.dispatch(setActiveSpace(SPACE));
    store.dispatch(setActiveChannel(CHANNEL));
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    evaluateNotification(chat());
    expect(channelEntries()).toHaveLength(0);

    focus.mockReturnValue(false); // closed to the background, or another app in front
    evaluateNotification(chat());
    expect(channelEntries()).toHaveLength(1);
    expect(n().channelUnread[CHANNEL] ?? 0).toBe(0);
    focus.mockRestore();
  });

  it("lists nothing for a channel the sender names but the person cannot see", () => {
    setMode("all");
    evaluateNotification(chat({ channel: "no-such-channel" }));
    store.dispatch(setMyChannelOverrides({ spaceId: SPACE, overrides: { c2: { allow: [], deny: ["VIEW_CHANNEL"] } } }));
    evaluateNotification(chat({ channel: "c2" }));
    expect(channelEntries()).toHaveLength(0);
  });

  it("counts nothing under a channel the space does not have: the count could never be cleared", () => {
    evaluateNotification(chat({ channel: "no-such-channel" }));
    evaluateNotification(chat({ channel: "no-such-channel", mention: true }));
    expect(n().spaceUnread[SPACE] ?? 0).toBe(0);
    expect(n().spaceMentions[SPACE] ?? 0).toBe(0);
    expect(n().channelUnread).toEqual({});
    expect(mentionToasts()).toHaveLength(0);
  });

  it("counts nothing under a channel hidden from the person", () => {
    store.dispatch(setMyChannelOverrides({ spaceId: SPACE, overrides: { c2: { allow: [], deny: ["VIEW_CHANNEL"] } } }));
    evaluateNotification(chat({ channel: "c2" }));
    evaluateNotification(chat({ channel: "c2", mention: true }));
    expect(n().spaceUnread[SPACE] ?? 0).toBe(0);
    expect(n().spaceMentions[SPACE] ?? 0).toBe(0);
    expect(mentionToasts()).toHaveLength(0);
  });

  it("opening every channel of a space leaves nothing on the space", () => {
    evaluateNotification(chat());
    evaluateNotification(chat({ channel: "c2", mention: true }));
    evaluateNotification(chat({ channel: "no-such-channel" }));
    store.dispatch(clearChannelUnread(CHANNEL));
    store.dispatch(clearChannelUnread(`${SPACE}:c2`));
    expect(n().spaceUnread).toEqual({});
    expect(n().spaceMentions).toEqual({});
  });

  it("before a space's channels are known a message is counted as tagged, and the channel list settles it", () => {
    const other = "space-2";
    store.dispatch(setSpaces([space, { ...space, id: other, name: "Other" }]));
    evaluateNotification(chat({ space: other, channel: "general" }));
    evaluateNotification(chat({ space: other, channel: "gone", mention: true }));
    evaluateNotification(chat()); // another space's counts are not touched
    expect(n().spaceUnread[other]).toBe(2);

    // The list loads: "general" is a channel, "gone" is not.
    store.dispatch(settleSpaceUnread({ spaceId: other, channelIds: ["general"] }));
    expect(n().spaceUnread[other]).toBe(1);
    expect(n().channelUnread).toEqual({ [`${other}:general`]: 1, [CHANNEL]: 1 });
    expect(n().spaceMentions[other]).toBeUndefined();
    expect(n().channelMentions).toEqual({});
    expect(n().spaceUnread[SPACE]).toBe(1);

    store.dispatch(clearChannelUnread(`${other}:general`));
    expect(n().spaceUnread[other]).toBeUndefined();
  });

  it("settling a space with nothing out of place changes nothing", () => {
    evaluateNotification(chat());
    const before = n();
    store.dispatch(settleSpaceUnread({ spaceId: SPACE, channelIds: ["c1", "c2"] }));
    expect(n()).toBe(before);
  });

  it("'all' lists a message missed while the app was closed without a pop-up or a banner", () => {
    setMode("all");
    evaluateNotification(chat({ agoSec: 3600 }));
    expect(channelEntries()).toHaveLength(1);
    expect(channelEntries()[0]).toMatchObject({ silent: true, toastShown: true });
    expect(n().channelUnread[CHANNEL]).toBe(1);

    // A live one after it makes the entry audible again.
    evaluateNotification(chat());
    expect(channelEntries()).toHaveLength(1);
    expect(channelEntries()[0].silent).toBeFalsy();
  });

  it("'all' lists nothing for a page of old history, which still counts as unread", () => {
    setMode("all");
    evaluateNotification(chat({ channel: "c2", agoSec: 30 * 24 * 3600 }));
    expect(channelEntries()).toHaveLength(0);
    expect(n().channelUnread[`${SPACE}:c2`]).toBe(1);
  });

  it("a mention from old history is listed without a pop-up; a recent one pops up", () => {
    evaluateNotification(chat({ mention: true, agoSec: 30 * 24 * 3600 }));
    expect(mentionToasts()).toHaveLength(1);
    expect(mentionToasts()[0]).toMatchObject({ silent: true, toastShown: true });
    expect(n().channelMentions[CHANNEL]).toBe(1);

    evaluateNotification(chat({ mention: true, agoSec: 3600 }));
    expect(mentionToasts()).toHaveLength(2);
    expect(mentionToasts().filter((m) => !m.silent)).toHaveLength(1);
  });

  it("an encrypted space's mention keeps its text out of the entry", () => {
    const sealed = "e2e1-" + "b".repeat(32);
    store.dispatch(setSpaces([space, { ...space, id: sealed, name: "Sealed" }]));
    evaluateNotification(chat({ space: sealed, content: "secret", mention: true }));
    expect(mentionToasts()).toHaveLength(1);
    expect(mentionToasts()[0].body).toBe("");
  });

  it("never puts an encrypted space's words in the entry", () => {
    const sealed = "e2e1-" + "a".repeat(32);
    store.dispatch(setSpaces([space, { ...space, id: sealed, name: "Sealed" }]));
    store.dispatch(
      setSpaceNotifSettings({ spaceId: sealed, settings: { mode: "all", suppressEveryone: false, suppressRoleMentions: false } }),
    );
    evaluateNotification(chat({ space: sealed, content: "secret" }));
    expect(channelEntries()).toHaveLength(1);
    expect(channelEntries()[0].body).toBe("");
  });
});

describe("the person's mute list", () => {
  const mute = (...mutes: MuteEntry[]) => store.dispatch(setMuteList({ mutes, createdAt: 1 }));
  const bell = () => n().notifications;

  it("a chat message with a muted word is neither unread nor listed", () => {
    mute({ type: "word", value: "giveaway" });
    evaluateNotification(chat({ mention: true, content: "A GIVEAWAY for you" }));
    expect(n().channelUnread[CHANNEL] ?? 0).toBe(0);
    expect(bell()).toHaveLength(0);
    evaluateNotification(chat({ mention: true, content: "lunch?" }));
    expect(n().channelUnread[CHANNEL]).toBe(1);
    expect(bell()).toHaveLength(1);
  });

  /** What reaches the bell as a sender and their words. */
  const raise = {
    message: () => evaluateDMNotification(OTHER, "a giveaway"),
    request: () => evaluateFriendRequestNotification(OTHER, "a giveaway", 1, "r1"),
    accept: () => evaluateFriendAcceptNotification(OTHER, 1, "r2"),
    credit: () => evaluateCollaboratorNotification({ ...chat(), kind: 31683 }, "Giveaway", `31683:${OTHER}:song`),
  };

  it("messages, friend requests, their answers and credits by a muted account are not listed", () => {
    mute({ type: "pubkey", value: OTHER });
    for (const [name, evaluate] of Object.entries(raise)) {
      evaluate();
      expect(bell(), name).toHaveLength(0);
    }
  });

  it("nor is one whose own words are muted", () => {
    mute({ type: "word", value: "giveaway" });
    for (const evaluate of [raise.message, raise.request, raise.credit]) evaluate();
    expect(bell()).toHaveLength(0);
    raise.accept();
    expect(bell()).toHaveLength(1);
  });
});
