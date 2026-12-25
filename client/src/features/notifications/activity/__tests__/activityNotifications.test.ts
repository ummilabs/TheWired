import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "@/types/nostr";

vi.mock("@/features/notifications/osNotify", () => ({ showOsNotification: vi.fn() }));
const lnurl = vi.hoisted(() => ({ resolveZapEndpoint: vi.fn() }));
vi.mock("@/lib/lightning/lnurl", () => lnurl);
const profiles = vi.hoisted(() => ({ getCached: vi.fn() }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: profiles }));
// Signatures matter here; the shared setup says yes to all of them.
vi.mock("@/lib/nostr/verifyWorkerBridge", async () => {
  const { verifyEventSync } = await import("@/lib/nostr/verifyEvent");
  return { verifyBridge: { verify: async (event: NostrEvent) => verifyEventSync(event), drainPending: vi.fn() } };
});

import { store, resetAll } from "@/store";
import { login, markProfileChecked, setMuteList, setProfile, type MuteEntry } from "@/store/slices/identitySlice";
import { addEvent } from "@/store/slices/eventsSlice";
import { markReleasesSeen, setPreferences, setThreadFollow, watchPubkey } from "@/store/slices/notificationSlice";
import { evaluateNotification } from "@/lib/nostr/notificationEvaluator";
import { openFeedWindow, closeFeedWindow, markFeedCaughtUp } from "../feedWindow";
import { evaluateActivityEvent, replayEarly, resetActivity } from "../activityNotifications";
import { forgetProviderKeys } from "@/lib/lightning/verifiedZap";
import { describeNotification } from "../../notificationText";

const ME_SK = generateSecretKey();
const ME = getPublicKey(ME_SK);
const ADA_SK = generateSecretKey();
const ADA = getPublicKey(ADA_SK);
const PROVIDER_SK = generateSecretKey();
const PROVIDER = getPublicKey(PROVIDER_SK);
const NOW = 1_800_000_000;
const LIVE_FROM = NOW - 10;
const BOLT11_1000_SATS = "lnbc10u1p3unwfusp5t9r3yymhpfqculx78u027lxspgxcr2n2987";

function signed(sk: Uint8Array, kind: number, tags: string[][], content = "", created_at = NOW): NostrEvent {
  return finalizeEvent({ kind, tags, content, created_at }, sk) as unknown as NostrEvent;
}

const MY_NOTE_EVENT = signed(ME_SK, 1, [], "my original note", NOW - 5000);
const MY_NOTE = MY_NOTE_EVENT.id;

const bell = () => store.getState().notifications.notifications;

/** Lets the dynamic import in the evaluator and any awaits settle. */
const settled = async () => {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  store.dispatch(addEvent(MY_NOTE_EVENT));
  profiles.getCached.mockReset().mockImplementation((pk: string) =>
    pk === ME ? { lud16: "me@wallet.example" } : pk === ADA ? { name: "ada" } : null,
  );
  lnurl.resolveZapEndpoint.mockReset().mockResolvedValue({ allowsNostr: true, nostrPubkey: PROVIDER });
  forgetProviderKeys();
  resetActivity();
  openFeedWindow({ pubkey: ME, floor: NOW - 3600, liveFrom: LIVE_FROM, firstRun: false });
});

afterEach(() => {
  closeFeedWindow(ME);
  vi.useRealTimers();
});

describe("activity through the notification evaluator", () => {
  it("a live reply to my note lists as a loud reply that opens the reply", async () => {
    const reply = signed(ADA_SK, 1, [["e", MY_NOTE, "", "root"], ["p", ME]], "great point");
    evaluateNotification(reply);
    await settled();

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({
      id: reply.id,
      type: "reply",
      noteId: reply.id,
      groupKey: `reply:${MY_NOTE}`,
      actorPubkey: ADA,
      title: "ada replied to you",
      body: "great point",
    });
    expect(bell()[0].quiet).toBeUndefined();
    expect(bell()[0].silent).toBeUndefined();
  });

  it("a live event moves the activity mark only once the catch-up is complete", () => {
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "one"));
    expect(store.getState().notifications.activitySeenAt).toBe(0);

    markFeedCaughtUp(ME);
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "two"));
    expect(store.getState().notifications.activitySeenAt).toBe(NOW);
  });

  it("caught-up events never move the mark, even after the catch-up", () => {
    markFeedCaughtUp(ME);
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "old", LIVE_FROM - 30));
    expect(bell()).toHaveLength(1);
    expect(store.getState().notifications.activitySeenAt).toBe(0);
  });

  it("holds what tags me before the feed opens, and judges it once the window opens", () => {
    closeFeedWindow(ME);
    const reply = signed(ADA_SK, 1, [["e", MY_NOTE, "", "root"], ["p", ME]], "early bird");
    evaluateActivityEvent(reply);
    expect(bell()).toHaveLength(0);

    openFeedWindow({ pubkey: ME, floor: NOW - 3600, liveFrom: LIVE_FROM, firstRun: false });
    replayEarly(ME);
    expect(bell().map((n) => n.id)).toEqual([reply.id]);
  });

  it("drops what was held for an account that signed out", () => {
    closeFeedWindow(ME);
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "early"));
    resetActivity();
    openFeedWindow({ pubkey: ME, floor: NOW - 3600, liveFrom: LIVE_FROM, firstRun: false });
    replayEarly(ME);
    expect(bell()).toHaveLength(0);
  });

  it("a reaction to someone else's note that tags me is not about my note", () => {
    const bosNote = signed(generateSecretKey(), 1, [["p", ME]], "bo's reply to me", NOW - 4000);
    store.dispatch(addEvent(bosNote));
    evaluateActivityEvent(signed(ADA_SK, 7, [["e", bosNote.id], ["p", ME], ["p", bosNote.pubkey]], "+"));
    // Not held here either: the last p names the note's author, not me.
    evaluateActivityEvent(signed(ADA_SK, 7, [["e", "9".repeat(64)], ["p", ME], ["p", ADA]], "+"));
    expect(bell()).toHaveLength(0);
  });

  it("a repost that carries someone else's note is not a repost of mine", () => {
    const other = signed(generateSecretKey(), 1, [], "not mine", NOW - 4000);
    evaluateActivityEvent(signed(ADA_SK, 6, [["e", other.id], ["p", ME]], JSON.stringify(other)));
    expect(bell()).toHaveLength(0);
  });

  it("on a first run, a backlog of reactions to one note lists as one read entry", () => {
    closeFeedWindow(ME);
    openFeedWindow({ pubkey: ME, floor: NOW - 3600, liveFrom: LIVE_FROM, firstRun: true });
    for (let i = 0; i < 3; i++) {
      evaluateActivityEvent(signed(generateSecretKey(), 7, [["e", MY_NOTE], ["p", ME]], "+", LIVE_FROM - 100 - i));
    }
    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ count: 3, read: true, toastShown: true });
  });

  it("reactions fold into one quiet, silent entry per note", async () => {
    const r1 = signed(ADA_SK, 7, [["e", MY_NOTE], ["p", ME]], "+");
    const r2 = signed(generateSecretKey(), 7, [["e", MY_NOTE], ["p", ME]], "🔥");
    evaluateNotification(r1);
    evaluateNotification(r2);
    await settled();

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({
      type: "reaction",
      quiet: true,
      silent: true,
      count: 2,
      noteId: MY_NOTE,
      body: "my original note",
    });
  });

  it("what happened before the session is listed silently; on a first run, as read", async () => {
    const old = signed(ADA_SK, 1, [["p", ME]], "earlier", LIVE_FROM - 100);
    evaluateNotification(old);
    await settled();
    expect(bell()[0]).toMatchObject({ silent: true });
    expect(bell()[0].read).toBeUndefined();

    store.dispatch(resetAll());
    store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
    openFeedWindow({ pubkey: ME, floor: NOW - 3600, liveFrom: LIVE_FROM, firstRun: true });
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "earlier still", LIVE_FROM - 200));
    expect(bell()[0]).toMatchObject({ silent: true, read: true });
  });

  it("ignores events older than the window, and everything while no feed runs", async () => {
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "ancient", NOW - 7200));
    closeFeedWindow(ME);
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "no feed"));
    expect(bell()).toHaveLength(0);
  });

  it("follows the per-kind switches", async () => {
    store.dispatch(setPreferences({ replies: false, reactions: false, reposts: false, mentions: false }));
    evaluateActivityEvent(signed(ADA_SK, 1, [["e", MY_NOTE, "", "root"], ["p", ME]], "r"));
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "m"));
    evaluateActivityEvent(signed(ADA_SK, 7, [["e", MY_NOTE], ["p", ME]], "+"));
    evaluateActivityEvent(signed(ADA_SK, 6, [["e", MY_NOTE], ["p", ME]]));
    expect(bell()).toHaveLength(0);
  });

  it("a muted author raises nothing, nor does a muted word, hashtag or thread", async () => {
    const thread = "7".repeat(64);
    const mutes: MuteEntry[] = [
      { type: "pubkey", value: ADA },
      { type: "word", value: "giveaway" },
      { type: "tag", value: "ads" },
      { type: "event", value: thread },
    ];
    for (const [i, mute] of mutes.entries()) {
      store.dispatch(setMuteList({ mutes: [mute], createdAt: i + 1 }));
      evaluateNotification(signed(ADA_SK, 1, [["e", thread, "", "root"], ["p", ME]], `a Giveaway! #ads ${i}`));
      await settled();
      expect(bell(), mute.type).toHaveLength(0);
    }
    store.dispatch(setMuteList({ mutes: [{ type: "word", value: "something else" }], createdAt: 9 }));
    evaluateNotification(signed(ADA_SK, 1, [["e", thread, "", "root"], ["p", ME]], "a Giveaway! #ads"));
    await settled();
    expect(bell()).toHaveLength(1);
  });

  it("an event that does not tag me never loads the activity chunk's decision", async () => {
    evaluateNotification(signed(ADA_SK, 1, [], "about something else"));
    await settled();
    expect(bell()).toHaveLength(0);
  });
});

describe("zaps", () => {
  function zapReceipt(opts: { signer?: Uint8Array; amountMsat?: number; requestSigner?: Uint8Array } = {}) {
    const request = signed(opts.requestSigner ?? ADA_SK, 9734, [
      ["p", ME],
      ["e", MY_NOTE],
      ["amount", String(opts.amountMsat ?? 1_000_000)],
    ], "for the note");
    return signed(opts.signer ?? PROVIDER_SK, 9735, [
      ["p", ME],
      ["e", MY_NOTE],
      ["bolt11", BOLT11_1000_SATS],
      ["description", JSON.stringify(request)],
    ]);
  }

  it("a receipt from my provider, for a request the zapper signed, names the zapper and the sats", async () => {
    const receipt = zapReceipt();
    evaluateActivityEvent(receipt);
    await settled();

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({
      id: receipt.id,
      type: "zap",
      actorPubkey: ADA,
      detail: "1,000",
      noteId: MY_NOTE,
      title: "ada zapped you 1,000 sats",
      body: "for the note",
    });
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledWith({ lud16: "me@wallet.example" });
  });

  it("ignores a receipt signed by anyone but my provider", async () => {
    store.dispatch(markProfileChecked());
    evaluateActivityEvent(zapReceipt({ signer: generateSecretKey() }));
    await settled();
    expect(bell()).toHaveLength(0);
  });

  it("holds a zap while only a saved copy of my profile, without an address, is known", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW * 1000);
    // The copy saved on this device predates the address added on a phone.
    profiles.getCached.mockImplementation((pk: string) => (pk === ME ? { name: "me" } : pk === ADA ? { name: "ada" } : null));
    evaluateActivityEvent(zapReceipt());
    await settled();
    expect(bell()).toHaveLength(0);

    store.dispatch(setProfile({ profile: { lud16: "me@wallet.example" }, createdAt: 2 }));
    await vi.advanceTimersByTimeAsync(61_000);
    await settled();
    expect(bell()).toHaveLength(1);
  });

  it("holds a receipt from another provider until the relays' copy of my profile settles it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW * 1000);
    const OTHER_SK = generateSecretKey();
    evaluateActivityEvent(zapReceipt({ signer: OTHER_SK }));
    await settled();
    expect(bell()).toHaveLength(0);

    // My address moved to a provider that signs with OTHER_SK.
    lnurl.resolveZapEndpoint.mockResolvedValue({ allowsNostr: true, nostrPubkey: getPublicKey(OTHER_SK) });
    store.dispatch(setProfile({ profile: { lud16: "me@new.example" }, createdAt: 2 }));
    await vi.advanceTimersByTimeAsync(61_000);
    await settled();
    expect(bell()).toHaveLength(1);
  });

  it("ignores a receipt whose request amount disagrees with the invoice", async () => {
    evaluateActivityEvent(zapReceipt({ amountMsat: 5_000_000 }));
    await settled();
    expect(bell()).toHaveLength(0);
  });

  it("ignores a receipt whose embedded request is not validly signed", async () => {
    const receipt = zapReceipt();
    const desc = receipt.tags.find((t) => t[0] === "description")!;
    const req = JSON.parse(desc[1]);
    req.sig = "0".repeat(128);
    desc[1] = JSON.stringify(req);
    evaluateActivityEvent(receipt);
    await settled();
    expect(bell()).toHaveLength(0);
  });

  it("shows no zaps when my profile has no Lightning address", async () => {
    profiles.getCached.mockImplementation((pk: string) => (pk === ADA ? { name: "ada" } : null));
    store.dispatch(markProfileChecked());
    evaluateActivityEvent(zapReceipt());
    await settled();
    expect(bell()).toHaveLength(0);
    expect(lnurl.resolveZapEndpoint).not.toHaveBeenCalled();
  });

  it("holds a receipt while the provider cannot be reached and decides once it can", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW * 1000);
    lnurl.resolveZapEndpoint.mockRejectedValueOnce(new Error("offline"));
    evaluateActivityEvent(zapReceipt());
    await settled();
    expect(bell()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(61_000);
    await settled();
    expect(bell()).toHaveLength(1);
  });

  it("holds a zap while my own profile is still loading, and shows it once it has loaded", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW * 1000);
    profiles.getCached.mockImplementation((pk: string) => (pk === ADA ? { name: "ada" } : null));
    evaluateActivityEvent(zapReceipt());
    await settled();
    expect(bell()).toHaveLength(0);

    store.dispatch(setProfile({ profile: { lud16: "me@wallet.example" }, createdAt: 1 }));
    await vi.advanceTimersByTimeAsync(61_000);
    await settled();
    expect(bell()).toHaveLength(1);
    expect(lnurl.resolveZapEndpoint).toHaveBeenCalledWith({ lud16: "me@wallet.example" });
  });

  it("gives up on a held zap after ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW * 1000);
    lnurl.resolveZapEndpoint.mockRejectedValue(new Error("offline"));
    evaluateActivityEvent(zapReceipt());
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(61_000);
      await settled();
    }
    const calls = lnurl.resolveZapEndpoint.mock.calls.length;
    lnurl.resolveZapEndpoint.mockResolvedValue({ allowsNostr: true, nostrPubkey: PROVIDER });
    await vi.advanceTimersByTimeAsync(5 * 61_000);
    await settled();
    expect(lnurl.resolveZapEndpoint.mock.calls.length).toBe(calls);
    expect(bell()).toHaveLength(0);
  });

  it("a zap to myself raises nothing", async () => {
    evaluateActivityEvent(zapReceipt({ requestSigner: ME_SK }));
    await settled();
    expect(bell()).toHaveLength(0);
  });

  it("a muted person's zap raises nothing", async () => {
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: ADA }], createdAt: 1 }));
    evaluateActivityEvent(zapReceipt());
    await settled();
    expect(bell()).toHaveLength(0);
  });

  it("a zap whose comment has a muted word raises nothing", async () => {
    store.dispatch(setMuteList({ mutes: [{ type: "word", value: "the note" }], createdAt: 1 }));
    evaluateActivityEvent(zapReceipt());
    await settled();
    expect(bell()).toHaveLength(0);
  });

  it("follows the zaps switch", async () => {
    store.dispatch(setPreferences({ zaps: false }));
    evaluateActivityEvent(zapReceipt());
    await settled();
    expect(bell()).toHaveLength(0);
  });
});

describe("people I subscribe to", () => {
  beforeEach(() => {
    store.dispatch(watchPubkey({ pubkey: ADA, at: NOW - 1000 }));
  });

  it("a top-level note is a quiet post, folded per person, that opens the note", async () => {
    const p1 = signed(ADA_SK, 1, [], "first thought");
    const p2 = signed(ADA_SK, 1, [], "second thought");
    evaluateNotification(p1);
    evaluateNotification(p2);
    await settled();

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({
      type: "post",
      quiet: true,
      // A click opens the newest of them.
      noteId: p2.id,
      groupKey: `post:${ADA}`,
      count: 2,
      actorPubkey: ADA,
    });
    expect(bell()[0].silent).toBeFalsy();
  });

  it("replies, space notes and notes from before the subscription are not posts", () => {
    evaluateActivityEvent(signed(ADA_SK, 1, [["e", "9".repeat(64), "", "root"]], "a reply"));
    evaluateActivityEvent(signed(ADA_SK, 1, [["h", "space1"]], "in a space"));
    evaluateActivityEvent(signed(ADA_SK, 1, [], "before I subscribed", NOW - 2000));
    expect(bell()).toHaveLength(0);
  });

  it("a note with a content warning is announced by its warning, not its words", () => {
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME], ["content-warning", "spoilers"]], "the butler did it"));
    expect(bell()[0]).toMatchObject({ type: "mention", body: "Content warning: spoilers" });
  });

  it("a note that mentions me is a mention, not a post", () => {
    evaluateActivityEvent(signed(ADA_SK, 1, [["p", ME]], "hey you"));
    expect(bell()[0]).toMatchObject({ type: "mention" });
    expect(bell()[0].quiet).toBeUndefined();
  });

  it("a release is known by its address; an edit is not a second release; private ones never show", () => {
    const track = (title: string, created: number, extra: string[][] = []) =>
      signed(ADA_SK, 31683, [["d", "song"], ["title", title], ...extra], "", created);
    evaluateActivityEvent(track("Song", NOW - 10));
    evaluateActivityEvent(track("Song (fixed)", NOW));
    evaluateActivityEvent(signed(ADA_SK, 33123, [["d", "secret"], ["visibility", "private"]], ""));

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({
      id: `release:31683:${ADA}:song`,
      type: "release",
      quiet: true,
      contextId: `31683:${ADA}:song`,
      detail: "track",
      title: "ada released a new track",
      body: "Song",
    });
  });

  it("audio attached to a note is announced once, as the post: it is not a release", () => {
    // What attaching a voice memo publishes: a public track kept off the catalogue, and the note.
    evaluateActivityEvent(signed(ADA_SK, 31683, [["d", "memo"], ["title", "voice memo"], ["catalog", "none"]], "", NOW));
    evaluateActivityEvent(signed(ADA_SK, 1, [], "listen to this", NOW));
    expect(bell().map((n) => n.type)).toEqual(["post"]);
    // Put on the catalogue later, it is a release.
    evaluateActivityEvent(signed(ADA_SK, 31683, [["d", "memo"], ["title", "Memo (single)"]], "", NOW + 5));
    expect(bell().map((n) => n.type).sort()).toEqual(["post", "release"]);
  });

  it("an old track edited after I subscribed is not a release once its address is known", () => {
    store.dispatch(markReleasesSeen([`31683:${ADA}:old`]));
    evaluateActivityEvent(signed(ADA_SK, 31683, [["d", "old"], ["title", "Old, new cover"]], "", NOW));
    expect(bell()).toHaveLength(0);

    // A first-met address is a release, and is remembered.
    evaluateActivityEvent(signed(ADA_SK, 31683, [["d", "new"], ["title", "New"]], "", NOW));
    expect(bell()).toHaveLength(1);
    expect(store.getState().notifications.releasesSeen[`31683:${ADA}:new`]).toBe(true);
    // Met from before I subscribed: remembered, not announced.
    evaluateActivityEvent(signed(ADA_SK, 33123, [["d", "lp0"], ["title", "Old LP"]], "", NOW - 2000));
    expect(store.getState().notifications.releasesSeen[`33123:${ADA}:lp0`]).toBe(true);
    expect(bell()).toHaveLength(1);
  });

  it("a project and its tracks are one entry while unread", () => {
    const lp = `33123:${ADA}:lp`;
    evaluateActivityEvent(signed(ADA_SK, 33123, [["d", "lp"], ["title", "The LP"]], "", NOW));
    evaluateActivityEvent(signed(ADA_SK, 31683, [["d", "t1"], ["title", "One"], ["a", lp]], "", NOW));
    evaluateActivityEvent(signed(ADA_SK, 31683, [["d", "t2"], ["title", "Two"], ["a", lp]], "", NOW));
    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ groupKey: `release:${lp}`, count: 3 });
    expect(describeNotification(bell()[0], "ada").title).toBe("ada released new music");
  });

  it("follows the subscriptions switch, and stops with the subscription", () => {
    store.dispatch(setPreferences({ subscriptions: false }));
    evaluateActivityEvent(signed(ADA_SK, 1, [], "muted by the switch"));
    store.dispatch(setPreferences({ subscriptions: true }));
    store.dispatch({ type: "notifications/unwatchPubkey", payload: { pubkey: ADA, at: NOW } });
    evaluateNotification(signed(ADA_SK, 1, [], "after unsubscribing"));
    evaluateActivityEvent(signed(ADA_SK, 1, [], "after unsubscribing, direct"));
    expect(bell()).toHaveLength(0);
  });
});

describe("encrypted spaces", () => {
  it("a reply from inside an encrypted space is listed without its text", () => {
    const sealed = "e2e1-" + "c".repeat(32);
    evaluateActivityEvent(signed(ADA_SK, 1, [["h", sealed], ["e", MY_NOTE, "", "root"], ["p", ME]], "secret words"));
    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ type: "reply", body: "" });
  });
});

describe("threads I follow", () => {
  const ROOT_EVENT = signed(ADA_SK, 1, [], "a thread", NOW - 4000);
  const ROOT = ROOT_EVENT.id;
  const BO_SK = generateSecretKey();

  beforeEach(() => {
    store.dispatch(setThreadFollow({ rootId: ROOT, on: true, at: NOW - 1000 }));
  });

  it("new replies anywhere in the thread are one quiet entry per thread that opens the newest", async () => {
    const r1 = signed(BO_SK, 1, [["e", ROOT, "", "root"], ["p", ADA]], "first");
    const r2 = signed(ADA_SK, 1, [["e", ROOT, "", "root"], ["e", r1.id, "", "reply"]], "second");
    evaluateNotification(r1);
    evaluateNotification(r2);
    await settled();

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({
      type: "thread_reply",
      quiet: true,
      groupKey: `thread:${ROOT}`,
      noteId: r2.id,
      count: 2,
    });
    expect(describeNotification(bell()[0], "ada").title).toBe("2 new replies in a thread you follow");
  });

  it("not before I followed, not my own, not once unfollowed, and not with the switch off", async () => {
    evaluateActivityEvent(signed(BO_SK, 1, [["e", ROOT, "", "root"]], "old", NOW - 2000));
    evaluateActivityEvent(signed(ME_SK, 1, [["e", ROOT, "", "root"]], "mine"));
    store.dispatch(setPreferences({ threads: false }));
    evaluateActivityEvent(signed(BO_SK, 1, [["e", ROOT, "", "root"]], "switch off"));
    store.dispatch(setPreferences({ threads: true }));
    store.dispatch(setThreadFollow({ rootId: ROOT, on: false, at: NOW }));
    evaluateNotification(signed(BO_SK, 1, [["e", ROOT, "", "root"]], "unfollowed"));
    await settled();
    expect(bell()).toHaveLength(0);
  });

  it("a reply to my own note stays a reply, not a thread entry", () => {
    store.dispatch(setThreadFollow({ rootId: MY_NOTE, on: true, at: NOW - 1000 }));
    evaluateActivityEvent(signed(BO_SK, 1, [["e", MY_NOTE, "", "root"], ["p", ME]], "to you"));
    expect(bell()).toHaveLength(1);
    expect(bell()[0].type).toBe("reply");
  });
});
