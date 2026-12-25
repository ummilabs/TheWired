import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "@/types/nostr";
import type { Space, SpaceChannel } from "@/types/space";

vi.mock("@/features/notifications/osNotify", () => ({ showOsNotification: vi.fn() }));
const profiles = vi.hoisted(() => ({ getCached: vi.fn() }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: profiles }));
// Judging only: priming has its own tests (spacePrime.test.ts).
const prime = vi.hoisted(() => ({ afterSpacePrime: vi.fn(() => false), ensureSpacePrimed: vi.fn() }));
vi.mock("../spacePrime", () => prime);

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setSpaces, setChannels, setActiveSpace, setActiveChannel } from "@/store/slices/spacesSlice";
import { setMyChannelOverrides } from "@/store/slices/spaceConfigSlice";
import {
  markChannelNotificationsRead,
  setChannelNotifMode,
  setSpaceNotifSettings,
  watchPubkey,
} from "@/store/slices/notificationSlice";
import { evaluateNotification } from "@/lib/nostr/notificationEvaluator";
import { openFeedWindow, closeFeedWindow } from "../feedWindow";
import { evaluateActivityEvent, replayEarly, resetActivity } from "../activityNotifications";
import { describeNotification } from "../../notificationText";

const ME_SK = generateSecretKey();
const ME = getPublicKey(ME_SK);
const ADA_SK = generateSecretKey();
const ADA = getPublicKey(ADA_SK);
const STRANGER_SK = generateSecretKey();
const NOW = 1_800_000_000;
const LIVE_FROM = NOW - 10;
const SPACE = "space-one";

const space: Space = {
  id: SPACE,
  name: "Studio",
  hostRelay: "wss://host.example",
  mode: "read-write",
  isPrivate: false,
  adminPubkeys: [ADA],
  memberPubkeys: [ME, ADA],
  feedPubkeys: [],
  creatorPubkey: ADA,
  createdAt: 0,
  spaceType: "platform",
};

const channel = (id: string, type: SpaceChannel["type"], extra: Partial<SpaceChannel> = {}): SpaceChannel => ({
  id,
  spaceId: SPACE,
  type,
  label: `#${id}`,
  position: 0,
  isDefault: false,
  adminOnly: false,
  slowModeSeconds: 0,
  feedMode: "all",
  ...extra,
});

let seq = 0;
function track(opts: { sk?: Uint8Array; d?: string; at?: number; tags?: string[][]; space?: string } = {}): NostrEvent {
  seq += 1;
  return finalizeEvent(
    {
      kind: 31683,
      created_at: opts.at ?? NOW,
      content: "",
      tags: [["d", opts.d ?? `t${seq}`], ["title", `Track ${seq}`], ["h", opts.space ?? SPACE], ...(opts.tags ?? [])],
    },
    opts.sk ?? ADA_SK,
  ) as unknown as NostrEvent;
}

function article(publishedAt: number, at = NOW, tags: string[][] = []): NostrEvent {
  seq += 1;
  return finalizeEvent(
    {
      kind: 30023,
      created_at: at,
      content: "words",
      tags: [["d", `a${seq}`], ["title", "Liner notes"], ["published_at", String(publishedAt)], ["h", SPACE], ...tags],
    },
    ADA_SK,
  ) as unknown as NostrEvent;
}

const bell = () => store.getState().notifications.notifications;
const posts = () => bell().filter((n) => n.type === "space_post");
const settled = async () => {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const setMode = (mode: "all" | "mentions" | "nothing", spaceId = SPACE) =>
  store.dispatch(
    setSpaceNotifSettings({ spaceId, settings: { mode, suppressEveryone: false, suppressRoleMentions: false } }),
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  store.dispatch(setSpaces([space]));
  store.dispatch(
    setChannels({
      spaceId: SPACE,
      channels: [
        channel("chat", "chat", { isDefault: true }),
        channel("music", "music"),
        channel("picks", "music", { feedMode: "curated" }),
        channel("notes", "articles"),
      ],
    }),
  );
  profiles.getCached.mockReset().mockImplementation((pk: string) => (pk === ADA ? { name: "ada" } : null));
  resetActivity();
  openFeedWindow({ pubkey: ME, floor: NOW - 3600, liveFrom: LIVE_FROM, firstRun: false });
  setMode("all");
});

afterEach(() => {
  closeFeedWindow(ME);
  vi.useRealTimers();
});

describe("music and articles published into a space set to all", () => {
  it("a new track lists as one quiet entry per channel that opens the channel", async () => {
    evaluateNotification(track());
    await settled();
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({
      type: "space_post",
      quiet: true,
      contextId: `${SPACE}:music`,
      groupKey: `space:${SPACE}:music`,
      title: "ada posted in #music · Studio",
      body: "Track 1",
    });

    evaluateNotification(track());
    await settled();
    expect(posts()).toHaveLength(1);
    expect(describeNotification(posts()[0], "ada").title).toBe("2 new posts in #music · Studio");
  });

  it("what came before the session is remembered, not listed; a later version of it is an edit", () => {
    const old = track({ d: "old", at: NOW - 5000 });
    evaluateActivityEvent(old);
    expect(posts()).toHaveLength(0);
    expect(store.getState().notifications.spacePostsSeen[SPACE].posts).toHaveProperty(`31683:${ADA}:old`);
    // Kept apart from the release memory of people I subscribe to.
    expect(store.getState().notifications.releasesSeen).toEqual({});

    evaluateActivityEvent(track({ d: "old" }));
    expect(posts()).toHaveLength(0);
  });

  it("a post listed once is not listed again when a later version comes", () => {
    evaluateActivityEvent(track({ d: "new" }));
    vi.setSystemTime((NOW + 60) * 1000);
    evaluateActivityEvent(track({ d: "new", at: NOW + 60 }));
    expect(posts()).toHaveLength(1);
    expect(posts()[0].count ?? 1).toBe(1);
  });

  it("opening the channel marks its post entry read", () => {
    evaluateActivityEvent(track());
    store.dispatch(markChannelNotificationsRead(`${SPACE}:music`));
    expect(posts()[0].read).toBe(true);
  });

  it("a revision or a private version is never news", () => {
    evaluateActivityEvent(track({ tags: [["revision_summary", "remaster"]] }));
    evaluateActivityEvent(track({ tags: [["visibility", "unlisted"]] }));
    expect(posts()).toHaveLength(0);
  });

  it("only a space or channel set to all lists it", () => {
    setMode("mentions");
    evaluateActivityEvent(track());
    expect(posts()).toHaveLength(0);

    store.dispatch(setChannelNotifMode({ channelId: `${SPACE}:music`, mode: "all" }));
    evaluateActivityEvent(track());
    expect(posts()).toHaveLength(1);

    setMode("all");
    store.dispatch(setChannelNotifMode({ channelId: `${SPACE}:music`, mode: "muted" }));
    evaluateActivityEvent(track({ space: SPACE }));
    expect(posts()).toHaveLength(1);
  });

  it("in the channel the post names, a channel I can see, and not while I am looking at it", () => {
    evaluateActivityEvent(track({ tags: [["channel", "no-such-channel"]] }));
    evaluateActivityEvent(track({ tags: [["channel", "chat"]] })); // not a music channel
    expect(posts()).toHaveLength(0);

    store.dispatch(setMyChannelOverrides({ spaceId: SPACE, overrides: { picks: { allow: [], deny: ["VIEW_CHANNEL"] } } }));
    evaluateActivityEvent(track({ tags: [["channel", "picks"]] }));
    expect(posts()).toHaveLength(0);

    store.dispatch(setMyChannelOverrides({ spaceId: SPACE, overrides: {} }));
    evaluateActivityEvent(track({ tags: [["channel", "picks"]] }));
    expect(posts().map((n) => n.contextId)).toEqual([`${SPACE}:picks`]);

    store.dispatch(setActiveSpace(SPACE));
    store.dispatch(setActiveChannel(`${SPACE}:music`));
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    evaluateActivityEvent(track());
    expect(posts()).toHaveLength(1);
    focus.mockReturnValue(false); // the window was closed to the background
    evaluateActivityEvent(track());
    expect(posts()).toHaveLength(2);
    focus.mockRestore();
  });

  it("only from someone the space's feeds show", () => {
    evaluateActivityEvent(track({ sk: STRANGER_SK }));
    expect(posts()).toHaveLength(0);
  });

  it("an article with a content warning is listed by its warning, not its title", () => {
    evaluateActivityEvent(article(NOW, NOW, [["content-warning", "spoilers"]]));
    expect(posts().map((n) => n.body)).toEqual(["Content warning: spoilers"]);
  });

  it("an article lists in the articles channel; an edit of an older one does not", () => {
    evaluateActivityEvent(article(NOW));
    expect(posts().map((n) => n.contextId)).toEqual([`${SPACE}:notes`]);
    evaluateActivityEvent(article(NOW - 86_400));
    expect(posts()).toHaveLength(1);
  });

  it("a subscribed author's track is announced as their release, not a second time", async () => {
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW - 100 }));
    evaluateNotification(track());
    await settled();
    expect(bell().map((n) => n.type)).toEqual(["release"]);
  });

  it("a post met before the feed's window opens is remembered, never listed", () => {
    closeFeedWindow(ME);
    evaluateActivityEvent(track({ d: "early" }));
    expect(store.getState().notifications.spacePostsSeen[SPACE].posts).toHaveProperty(`31683:${ADA}:early`);

    // The window opens at the session start, after it.
    openFeedWindow({ pubkey: ME, floor: NOW - 3600, liveFrom: NOW + 5, firstRun: false });
    replayEarly(ME);
    evaluateActivityEvent(track({ d: "early", at: NOW + 10 }));
    expect(posts()).toHaveLength(0);
  });

  it("spaces not set to all keep nothing in mind", () => {
    setMode("mentions");
    evaluateActivityEvent(track({ d: "quiet", at: NOW - 5000 }));
    expect(store.getState().notifications.spacePostsSeen).toEqual({});
  });

  it("a subscribed author's article posted into the space is listed (articles are not releases)", () => {
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW - 100 }));
    evaluateActivityEvent(article(NOW));
    expect(posts().map((n) => n.contextId)).toEqual([`${SPACE}:notes`]);
  });

  it("audio kept with a note (catalog:none) lists only when it names a channel", () => {
    evaluateActivityEvent(track({ tags: [["catalog", "none"]] }));
    expect(posts()).toHaveLength(0);
    evaluateActivityEvent(track({ tags: [["catalog", "none"], ["channel", "music"]] }));
    expect(posts()).toHaveLength(1);
  });

  it("with no channel named, the first open channel of its type set to all lists it", () => {
    store.dispatch(
      setChannels({
        spaceId: SPACE,
        channels: [channel("music", "music"), channel("beats", "music"), channel("notes", "articles")],
      }),
    );
    setMode("mentions");
    store.dispatch(setChannelNotifMode({ channelId: `${SPACE}:beats`, mode: "all" }));
    evaluateActivityEvent(track());
    expect(posts().map((n) => n.contextId)).toEqual([`${SPACE}:beats`]);

    // Looking at another channel it shows in counts as having seen it.
    store.dispatch(setActiveSpace(SPACE));
    store.dispatch(setActiveChannel(`${SPACE}:music`));
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    evaluateActivityEvent(track());
    expect(posts()[0].count ?? 1).toBe(1);
    focus.mockRestore();
  });

  it("an article's published_at is never believed later than the version itself", () => {
    evaluateActivityEvent(article(NOW * 1000)); // milliseconds
    expect(posts()).toHaveLength(1);
  });

  it("an encrypted space lists the post without its title", () => {
    const sealed = "e2e1-" + "d".repeat(32);
    store.dispatch(setSpaces([space, { ...space, id: sealed, name: "Sealed" }]));
    store.dispatch(setChannels({ spaceId: sealed, channels: [{ ...channel("music", "music"), spaceId: sealed }] }));
    setMode("all", sealed);
    evaluateActivityEvent(track({ space: sealed }));
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toBe("");
  });

  it("a music post makes sure its space was primed; an article does not", () => {
    evaluateActivityEvent(track());
    expect(prime.ensureSpacePrimed).toHaveBeenCalledWith(SPACE);
    prime.ensureSpacePrimed.mockClear();
    evaluateActivityEvent(article(NOW));
    expect(prime.ensureSpacePrimed).not.toHaveBeenCalled();
  });

  it("a track that carries published_at is judged by it: an old one is an edit, a new one a post", () => {
    evaluateActivityEvent(track({ d: "old-tagged", tags: [["published_at", String(NOW - 86_400)]] }));
    expect(posts()).toHaveLength(0);
    evaluateActivityEvent(track({ d: "new-tagged", tags: [["published_at", String(NOW)]] }));
    expect(posts()).toHaveLength(1);
  });

  it("my own posts list nothing", () => {
    evaluateActivityEvent(track({ sk: ME_SK }));
    expect(posts()).toHaveLength(0);
  });
});
