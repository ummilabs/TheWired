import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import type { Space } from "@/types/space";

vi.mock("@/features/notifications/osNotify", () => ({ showOsNotification: vi.fn() }));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setSpaces, setChannels, setActiveSpace, setActiveChannel } from "@/store/slices/spacesSlice";
import { setSpaceNotifSettings, setSpaceMute, DEFAULT_SPACE_NOTIF_MODE } from "@/store/slices/notificationSlice";
import { evaluateNotification } from "../notificationEvaluator";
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
function chat(opts: { mention?: boolean; content?: string; channel?: string; space?: string } = {}): NostrEvent {
  seq += 1;
  return {
    id: seq.toString(16).padStart(64, "0"),
    pubkey: OTHER,
    kind: 9,
    created_at: Math.floor(Date.now() / 1000) + seq,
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
