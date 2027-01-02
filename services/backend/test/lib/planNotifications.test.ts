import { describe, it, expect } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import type { IngestContext, NostrEvent } from "../../src/workers/ingestHandlers.js";
import {
  isQuietWrap,
  isSignalWrap,
  isSilentWrap,
  MAX_PUSH_RECIPIENTS,
  chatUrl,
  ownAddressed,
  planNotifications,
  preview,
  releaseUrl,
  SIGNAL_WRAP_MAX_TTL_SEC,
  threadParentId,
  type PlanDeps,
} from "../../src/lib/notifications/planNotifications.js";
import {
  mediaPhrase,
  mentionedInContent,
  noteLine,
  capLine,
  MAX_READ_CHARS,
  summarizeNote,
  targetNoun,
  UNKNOWN_NAME,
} from "../../src/lib/notifications/notePreview.js";
import { invoiceForSats } from "../helpers/bolt11.js";

const ME = "a".repeat(64);
const ALICE = "b".repeat(64);
const BOB = "c".repeat(64);
const NOTE = "e".repeat(64);
const OTHER_NOTE = "f".repeat(64);

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const ext: IngestContext = { relayUrl: "wss://ext", isOwnRelay: false, allowedSpaceIds: new Set(["s1"]) };

function ev(over: Partial<NostrEvent>): NostrEvent {
  return {
    id: "1".repeat(64),
    pubkey: ALICE,
    created_at: 1_700_000_000,
    kind: 1,
    tags: [],
    content: "hey",
    sig: "sig",
    ...over,
  };
}

function deps(over: Partial<PlanDeps> = {}): PlanDeps {
  return {
    publicRelayUrl: "wss://relay.test",
    parentAuthorOf: (id) => (id === NOTE ? ME : undefined),
    notePreviewOf: (id) => (id === NOTE ? "my original note" : undefined),
    displayName: (pk) => (pk === ALICE ? "alice" : pk === BOB ? "bob" : pk.slice(0, 8)),
    spaceName: (id) => (id === "s1" ? "neon" : undefined),
    watchersOf: () => [],
    ...over,
  };
}

describe("threadParentId (NIP-10)", () => {
  it("prefers reply, then root, then the last positional e; ignores mention markers", () => {
    expect(threadParentId(ev({ tags: [["e", "r", "", "root"], ["e", "p", "", "reply"]] }))).toBe("p");
    expect(threadParentId(ev({ tags: [["e", "r", "", "root"]] }))).toBe("r");
    expect(threadParentId(ev({ tags: [["e", "x"], ["e", "y"]] }))).toBe("y");
    expect(threadParentId(ev({ tags: [["e", "m", "", "mention"]] }))).toBeUndefined();
    expect(threadParentId(ev({ tags: [] }))).toBeUndefined();
  });
});

describe("preview", () => {
  it("names a link by its site and an unknown person as someone; collapses whitespace and caps length", () => {
    // Was "yo @mention check [link] now": neither word told the reader anything.
    expect(preview("yo nostr:npub1abc   check https://x.y/z\nnow")).toBe("yo @someone check x.y now");
    expect(preview("a".repeat(200)).length).toBe(120);
  });
});

describe("note previews (notePreview)", () => {
  it("reads a hostile note in linear time, and only its start", () => {
    const dots = `https://a.example/${".".repeat(200_000)}x`;
    const started = performance.now();
    summarizeNote(dots);
    // Uncut input too: the scan itself must not be quadratic.
    summarizeNote(`https://a.example/${".".repeat(MAX_READ_CHARS)}`);
    mentionedInContent(`nostr:npub1${"q".repeat(200_000)}`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(summarizeNote(`${"a ".repeat(MAX_READ_CHARS)}${IMG}`).media).toEqual([]);
  });

  it("a cut line never ends in half an emoji", () => {
    expect(capLine("abc🔥def", 5)).toBe("abc…");
    expect(capLine("abc🔥def", 6)).toBe("abc🔥…");
  });

  const IMG = "https://blossom.test/aa11.jpg";
  const VID = "https://cdn.test/clip.mp4?x=1";
  const GIF = "https://media.test/party.gif";
  const HASH_URL = "https://blossom.test/" + "9".repeat(64);
  const nameOf = (pk: string) => (pk === ALICE ? "alice" : pk === BOB ? "bob" : undefined);

  it("reads a note into words, media, links and quotes", () => {
    expect(summarizeNote(`sunset ${IMG}`)).toMatchObject({ text: "sunset", words: "sunset", media: ["photo"], links: [] });
    expect(summarizeNote(`${IMG}\n${IMG}`)).toMatchObject({ text: "", words: "", media: ["photo", "photo"] });
    expect(summarizeNote(VID).media).toEqual(["video"]);
    expect(summarizeNote(GIF).media).toEqual(["gif"]);
    expect(summarizeNote("https://files.test/set.mp3").media).toEqual(["audio"]);
    // A link that is not media is shown as its site; a trailing full stop is the sentence's.
    expect(summarizeNote("read https://www.example.com/a/b?c=1.")).toMatchObject({
      text: "read example.com.",
      words: "read .",
      links: ["example.com"],
    });
    expect(summarizeNote("https://example.com/a")).toMatchObject({ text: "example.com", words: "", links: ["example.com"] });
    // A Blossom hash URL has no extension: the note's imeta tag says what it is.
    expect(summarizeNote(HASH_URL).media).toEqual([]);
    expect(summarizeNote(HASH_URL, { tags: [["imeta", `url ${HASH_URL}`, "m image/png"]] }).media).toEqual(["photo"]);
    expect(summarizeNote(HASH_URL, { tags: [["imeta", `url ${HASH_URL}`, "m image/gif"]] }).media).toEqual(["gif"]);
    // A quoted note is counted, never printed.
    const quote = summarizeNote(`this nostr:${nip19.noteEncode(NOTE)}`);
    expect(quote).toMatchObject({ text: "this", quotes: 1 });
  });

  it("names the people a note mentions, and never prints a key", () => {
    const text = `cc nostr:${nip19.npubEncode(ALICE)} and nostr:${nip19.nprofileEncode({ pubkey: BOB })} and @${nip19.npubEncode(ME)} #[0]`;
    const tags = [["p", BOB]];
    expect(mentionedInContent(text, tags)).toEqual([ALICE, BOB, ME]);
    const summary = summarizeNote(text, { nameOf, tags });
    expect(summary.text).toBe(`cc @alice and @bob and @${UNKNOWN_NAME} @bob`);
    expect(summary.text).not.toMatch(/npub1|nprofile1|[0-9a-f]{16}/);
    // A truncated entity is still one token, not a name with a tail.
    expect(summarizeNote("hi nostr:npub1abc!").text).toBe(`hi @${UNKNOWN_NAME}!`);
  });

  it("says what a wordless note carries", () => {
    expect(mediaPhrase(["photo"])).toBe("a photo");
    expect(mediaPhrase(["photo", "photo", "photo"])).toBe("3 photos");
    expect(mediaPhrase(["audio"])).toBe("an audio clip");
    expect(mediaPhrase(["photo", "video"])).toBe("2 attachments");
    expect(noteLine(summarizeNote(IMG), 120)).toBe("a photo");
    expect(noteLine(summarizeNote(IMG), 120, "posted")).toBe("posted a photo");
    expect(noteLine(summarizeNote("https://example.com/x"), 120)).toBe("a link to example.com");
    expect(noteLine(summarizeNote(`nostr:${nip19.noteEncode(NOTE)}`), 120)).toBe("a quoted note");
    expect(noteLine(summarizeNote(`words ${IMG}`), 120)).toBe("words");
    expect(targetNoun(summarizeNote(IMG))).toBe("photo");
    expect(targetNoun(summarizeNote(`${IMG} ${IMG}`))).toBe("photos");
    expect(targetNoun(summarizeNote(VID))).toBe("video");
    expect(targetNoun(summarizeNote(GIF))).toBe("gif");
    expect(targetNoun(summarizeNote(`${IMG} ${VID}`))).toBe("post");
    expect(targetNoun(summarizeNote("https://example.com/x"))).toBe("link");
    expect(targetNoun(summarizeNote(`caption ${IMG}`))).toBe("note");
  });

  // What the lock screen says, per situation. Every row here read "[link]"
  // or "@mention" before.
  const table: Array<{
    name: string;
    event: Partial<NostrEvent>;
    target?: { content: string; tags?: string[][] };
    title: string;
    body: string;
  }> = [
    {
      name: "like on a photo-only note",
      event: { kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" },
      target: { content: IMG },
      title: "alice liked your photo",
      body: "",
    },
    {
      name: "like on a video-only note",
      event: { kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" },
      target: { content: VID },
      title: "alice liked your video",
      body: "",
    },
    {
      name: "like on a gif",
      event: { kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" },
      target: { content: GIF },
      title: "alice liked your gif",
      body: "",
    },
    {
      name: "like on several photos",
      event: { kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" },
      target: { content: `${IMG}\n${IMG}` },
      title: "alice liked your photos",
      body: "",
    },
    {
      name: "like on a Blossom photo with no file extension (imeta)",
      event: { kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" },
      target: { content: HASH_URL, tags: [["imeta", `url ${HASH_URL}`, "m image/jpeg"]] },
      title: "alice liked your photo",
      body: "",
    },
    {
      name: "like on a link-only note",
      event: { kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" },
      target: { content: "https://www.example.com/article" },
      title: "alice liked your link",
      body: "example.com",
    },
    {
      name: "like on a captioned photo keeps the caption",
      event: { kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" },
      target: { content: `first light ${IMG}` },
      title: "alice liked your note",
      body: "first light",
    },
    {
      name: "emoji reaction to a photo",
      event: { kind: 7, tags: [["e", NOTE], ["p", ME]], content: "🔥" },
      target: { content: IMG },
      title: "alice reacted 🔥",
      body: "to your photo",
    },
    {
      name: "repost of a photo",
      event: { kind: 6, tags: [["e", NOTE], ["p", ME]], content: "{}" },
      target: { content: IMG },
      title: "alice reposted your photo",
      body: "",
    },
    {
      name: "repost of a note with words",
      event: { kind: 6, tags: [["e", NOTE], ["p", ME]], content: "{}" },
      target: { content: "the long way home" },
      title: "alice reposted your note",
      body: "the long way home",
    },
    {
      name: "reply that is only a photo",
      event: { kind: 1, tags: [["e", NOTE, "", "root"], ["p", ME]], content: IMG },
      title: "reply from alice",
      body: "a photo",
    },
    {
      name: "mention that names people",
      event: { kind: 1, tags: [["p", ME], ["p", BOB]], content: `cc nostr:${nip19.npubEncode(BOB)} look` },
      title: "alice mentioned you",
      body: "cc @bob look",
    },
    {
      name: "mention with a link",
      event: { kind: 1, tags: [["p", ME]], content: "this one https://example.com/a/b" },
      title: "alice mentioned you",
      body: "this one example.com",
    },
    {
      name: "quote of my note",
      event: {
        kind: 1,
        tags: [["q", NOTE, "", ME], ["p", ME]],
        content: `true nostr:${nip19.noteEncode(NOTE)}`,
      },
      title: "alice quoted your note",
      body: "true",
    },
  ];

  it.each(table)("$name", ({ event, target, title, body }) => {
    const out = planNotifications(
      ev(event),
      own,
      deps({
        notePreviewOf: (id) => (id === NOTE ? (target?.content ?? "my original note") : undefined),
        noteTagsOf: (id) => (id === NOTE ? target?.tags : undefined),
      }),
    );
    const mine = out.find((i) => i.recipient === ME)!;
    expect({ title: mine.title, body: mine.body }).toEqual({ title, body });
    expect(`${mine.title} ${mine.body}`).not.toMatch(/\[link\]|@mention|https?:\/\//);
  });

  it("a subscribed author's wordless post says what was posted", () => {
    const post = ev({ kind: 1, tags: [], content: `${IMG}\n${IMG}` });
    const [p] = planNotifications(post, own, deps({ watchersOf: () => [ME] }));
    expect(p).toMatchObject({ type: "post", title: "alice", body: "posted 2 photos" });
  });

  it("a repost filed into a space tells nobody: the note's author may not be a member", () => {
    const repost = ev({ kind: 6, tags: [["e", NOTE], ["p", ME], ["h", "club"]] });
    expect(planNotifications(repost, own, deps())).toEqual([]);
  });

  it("words that only look like the start of a note id stay words", () => {
    const say = (content: string) =>
      planNotifications(ev({ kind: 1, tags: [["p", ME]], content }), own, deps())[0].body;
    expect(say("Galaxy Note10 vs iPhone, see footnote12")).toBe("Galaxy Note10 vs iPhone, see footnote12");
    expect(say("Note10")).toBe("Note10");
    // A real one is still a quote, with or without the prefix.
    const id = `note1${"q".repeat(58)}`;
    expect(say(`look ${id}`)).toBe("look");
    expect(say(`look nostr:${id}`)).toBe("look");
  });

  it("a repost tells only the note's author, and a zap without a comment says what it was for", () => {
    // BOB is p-tagged on a repost of MY note (a mention inside it): not his repost.
    const repost = ev({ kind: 6, tags: [["e", NOTE], ["p", ME], ["p", BOB]], content: "{}" });
    expect(planNotifications(repost, own, deps()).map((i) => i.recipient)).toEqual([ME]);
    // A repost of a note we do not hold: the first p is its author (NIP-18).
    const unknown = ev({ kind: 6, tags: [["e", OTHER_NOTE], ["p", ME]], content: "{}" });
    expect(planNotifications(unknown, own, deps())[0]).toMatchObject({ title: "alice reposted your note", body: "" });

    const zsk = generateSecretKey();
    const request = finalizeEvent({ kind: 9734, created_at: 1, tags: [["amount", "21000"]], content: "" }, zsk);
    const zap = ev({
      kind: 9735,
      pubkey: BOB,
      tags: [
        ["p", ME],
        ["e", NOTE],
        ["bolt11", invoiceForSats(21)],
        ["description", JSON.stringify(request)],
      ],
    });
    const [z] = planNotifications(
      zap,
      own,
      deps({ notePreviewOf: (id) => (id === NOTE ? IMG : undefined), displayName: () => "zed" }),
    );
    expect(z).toMatchObject({ title: "21 sats from zed", body: "for your photo" });
  });

  it("an unknown sender is 'someone', never a key stub", () => {
    const unknownName = deps({ displayName: () => UNKNOWN_NAME });
    const reply = ev({ tags: [["e", NOTE, "", "root"], ["p", ME]], content: "nice" });
    expect(planNotifications(reply, own, unknownName)[0].title).toBe("reply from someone");
    const like = ev({ kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" });
    expect(planNotifications(like, own, unknownName)[0].title).toBe("someone liked your note");
  });
});

// One row per kind of notification: the exact words a lock screen is handed.
// (A gift wrap is content-free on purpose — the phone decrypts it and draws
// the real text; those rows are in the apps' own push tests.)
describe("every kind of notification, word for word", () => {
  const now = 1_700_000_000;
  const zsk = generateSecretKey();
  const zapRequest = (comment: string) =>
    finalizeEvent({ kind: 9734, created_at: 1, tags: [["amount", "21000"]], content: comment }, zsk);
  const zap = (comment: string) =>
    ev({
      kind: 9735,
      pubkey: BOB,
      tags: [
        ["p", ME],
        ["e", NOTE],
        ["bolt11", invoiceForSats(21)],
        ["description", JSON.stringify(zapRequest(comment))],
      ],
    });
  const wrap = (...tags: string[][]) =>
    ev({ kind: 1059, pubkey: "9".repeat(64), tags: [["p", ME], ...tags], content: "ciphertext" });
  const week = String(now + 7 * 86_400);

  const rows: Array<{ kind: string; event: NostrEvent; type: string; title: string; body: string }> = [
    {
      kind: "like",
      event: ev({ kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" }),
      type: "reaction",
      title: "alice liked your note",
      body: "my original note",
    },
    {
      kind: "repost",
      event: ev({ kind: 6, tags: [["e", NOTE], ["p", ME]], content: "{}" }),
      type: "reaction",
      title: "alice reposted your note",
      body: "my original note",
    },
    {
      kind: "reply",
      event: ev({ kind: 1, tags: [["e", NOTE, "", "root"], ["p", ME]], content: "on my way" }),
      type: "reply",
      title: "reply from alice",
      body: "on my way",
    },
    {
      kind: "mention",
      event: ev({ kind: 1, tags: [["p", ME]], content: `you and nostr:${nip19.npubEncode(BOB)} should hear this` }),
      type: "mention",
      title: "alice mentioned you",
      body: "you and @bob should hear this",
    },
    {
      kind: "zap with a comment",
      event: zap("great set"),
      type: "zap",
      title: "21 sats from zed",
      body: "great set",
    },
    {
      kind: "zap without one",
      event: zap(""),
      type: "zap",
      title: "21 sats from zed",
      body: "for your note",
    },
    { kind: "direct message", event: wrap(), type: "dm", title: "soot", body: "new message" },
    // A friend request is a wrap like any message: the server cannot tell.
    { kind: "friend request", event: wrap(), type: "dm", title: "soot", body: "new message" },
    {
      kind: "incoming call (the invite lives 120 s)",
      event: wrap(["expiration", String(now + 120)]),
      type: "dm",
      title: "soot",
      body: "new message",
    },
    {
      kind: "missed call (lives a week, unmarked since contract 1.8.0)",
      event: wrap(["expiration", week]),
      type: "dm",
      title: "soot",
      body: "new message",
    },
  ];

  it.each(rows)("$kind", ({ event, type, title, body }) => {
    const out = planNotifications(event, own, deps({ nowSec: now, displayName: (pk) => (pk === ALICE ? "alice" : pk === BOB ? "bob" : "zed") }));
    const mine = out.filter((i) => i.recipient === ME);
    expect(mine).toHaveLength(1);
    expect({ type: mine[0].type, title: mine[0].title, body: mine[0].body }).toEqual({ type, title, body });
    const text = `${mine[0].title} ${mine[0].body}`;
    // Never the placeholders, a bare "mention", an address or a piece of a key.
    expect(text).not.toMatch(/\[link\]|@mention|https?:\/\/|npub1|[0-9a-f]{8}…/);
    expect(mine[0].title).not.toBe("mention");
    expect(mine[0].body).not.toBe("mention");
  });

  // Call signalling, as the wire carries it (§5): a short lifetime, the
  // quiet mark, or both. None of it may ring a phone.
  const signalling: Array<[string, string[][]]> = [
    ["decline (+45 s, quiet)", [["expiration", String(now + 45)], ["quiet"]]],
    ["media key (+45 s, quiet)", [["expiration", String(now + 45)], ["quiet"]]],
    ["typing (+30 s, quiet)", [["expiration", String(now + 30)], ["quiet"]]],
    ["delivered / read receipt (+7 d, quiet)", [["expiration", week], ["quiet"]]],
    ["a decline from a build that does not mark (+45 s)", [["expiration", String(now + 45)]]],
    ["a missed call from a build before 1.8.0 (+45 s, quiet)", [["expiration", String(now + 45)], ["quiet"]]],
  ];
  it.each(signalling)("call signalling never pushes: %s", (_name, tags) => {
    expect(planNotifications(wrap(...tags), own, deps({ nowSec: now }))).toEqual([]);
  });
});

describe("planNotifications", () => {
  it("never plans from an external relay", () => {
    expect(planNotifications(ev({ tags: [["p", ME]] }), ext, deps())).toEqual([]);
  });

  it("kind 1: reply when the parent is mine, mention otherwise; never the author", () => {
    const reply = ev({ tags: [["e", NOTE, "", "root"], ["p", ME], ["p", ALICE]], content: "nice" });
    const [r] = planNotifications(reply, own, deps());
    expect(r).toMatchObject({
      recipient: ME,
      type: "reply",
      title: "reply from alice",
      body: "nice",
      // The reply itself, not my own note with the reply somewhere under it.
      url: `soot://note/${reply.id}`,
      collapseKey: `activity:${ME}`,
      data: { eventId: reply.id },
    });
    expect(r.url).not.toContain(NOTE);
    expect(planNotifications(reply, own, deps())).toHaveLength(1);

    const mention = ev({ tags: [["e", OTHER_NOTE, "", "root"], ["p", ME]], content: "cc nostr:npub1zz" });
    const [m] = planNotifications(mention, own, deps());
    expect(m).toMatchObject({ type: "mention", title: "alice mentioned you", body: "cc @someone" });
    expect(m.url).toBe(`soot://note/${"1".repeat(64)}`);
  });

  it("kind 1 in a space: no text reaches the push providers", () => {
    const reply = ev({ tags: [["e", NOTE, "", "root"], ["p", ME], ["h", "s1"]], content: "members-only words" });
    const [r] = planNotifications(reply, own, deps());
    expect(r).toMatchObject({ type: "reply", body: "replied to you" });
    const mention = ev({ tags: [["p", ME], ["h", "s1"]], content: "members-only words" });
    const [m] = planNotifications(mention, own, deps());
    expect(m).toMatchObject({ type: "mention", body: "mentioned you" });
  });

  it("an event tagging more than MAX_PUSH_RECIPIENTS people pushes only to the one it answers", () => {
    const crowd = Array.from({ length: MAX_PUSH_RECIPIENTS + 1 }, (_, i) => ["p", i.toString(16).padStart(64, "0")]);
    const spam = ev({ tags: crowd, content: "look" });
    expect(planNotifications(spam, own, deps())).toEqual([]);
    const reply = ev({ tags: [["e", NOTE, "", "root"], ...crowd, ["p", ME]], content: "in a long thread" });
    expect(planNotifications(reply, own, deps()).map((i) => [i.recipient, i.type])).toEqual([[ME, "reply"]]);
    const few = ev({ tags: crowd.slice(0, MAX_PUSH_RECIPIENTS), content: "ok" });
    expect(planNotifications(few, own, deps())).toHaveLength(MAX_PUSH_RECIPIENTS);
  });

  it("reads an event that names tens of thousands of people in one pass", () => {
    const crowd = Array.from({ length: 60_000 }, (_, i) => ["p", i.toString(16).padStart(64, "0")]);
    const release = ev({ kind: 31683, tags: [["d", "x"], ...crowd] });
    const watchersOf = () => [...crowd.map(([, pk]) => pk), BOB];
    const started = performance.now();
    expect(planNotifications(ev({ tags: crowd }), own, deps())).toEqual([]);
    expect(planNotifications(release, own, deps({ watchersOf })).map((i) => i.recipient)).toEqual([BOB]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("kind 1: a top-level note fans out to watchers as a post, skipping tagged recipients", () => {
    const post = ev({ tags: [["p", ME]], content: "out friday" });
    const out = planNotifications(post, own, deps({ watchersOf: () => [ME, BOB, ALICE] }));
    expect(out.map((i) => [i.recipient, i.type])).toEqual([
      [ME, "mention"],
      [BOB, "post"],
    ]);
    expect(out[1]).toMatchObject({ title: "alice", body: "out friday", collapseKey: `release:${BOB}` });
    // A reply never fans out.
    const reply = ev({ tags: [["e", OTHER_NOTE, "", "root"]] });
    expect(planNotifications(reply, own, deps({ watchersOf: () => [BOB] }))).toEqual([]);
  });

  it("kind 1: a space-exclusive (h-tagged) note never fans out to watchers; explicit mentions still push", () => {
    const spacePost = ev({ tags: [["h", "s1"], ["p", ME]], content: "members only" });
    const out = planNotifications(spacePost, own, deps({ watchersOf: () => [BOB] }));
    expect(out.map((i) => [i.recipient, i.type])).toEqual([[ME, "mention"]]);
  });

  it("kind 7: reaction with the target's preview; needs an e tag", () => {
    const like = ev({ kind: 7, tags: [["e", NOTE], ["p", ME]], content: "+" });
    const [r] = planNotifications(like, own, deps());
    expect(r).toMatchObject({
      type: "reaction",
      title: "alice liked your note",
      body: "my original note",
      url: `soot://note/${NOTE}`,
    });
    const fire = ev({ kind: 7, tags: [["e", NOTE], ["p", ME]], content: "🔥" });
    expect(planNotifications(fire, own, deps())[0].title).toBe("alice reacted 🔥");
    expect(planNotifications(ev({ kind: 7, tags: [["p", ME]] }), own, deps())).toEqual([]);
  });

  it("kind 7: the preview is only for the target's author, and long content is not an emoji", () => {
    // BOB p-tagged on a note ME wrote: he gets the reaction push, no preview.
    const misdirected = ev({ kind: 7, tags: [["e", NOTE], ["p", BOB]], content: "+" });
    const [m] = planNotifications(misdirected, own, deps());
    expect(m).toMatchObject({ recipient: BOB, body: "" });

    // A kilobyte of "emoji" falls back to the liked title.
    const essay = ev({ kind: 7, tags: [["e", NOTE], ["p", ME]], content: "x".repeat(1000) });
    expect(planNotifications(essay, own, deps())[0].title).toBe("alice liked your note");
  });

  it("kind 7: any emoji is named by its first emoji; a downvote tells nobody; a custom emoji is a plain reaction", () => {
    const title = (content: string, tags: string[][] = [["e", NOTE], ["p", ME]]) =>
      planNotifications(ev({ kind: 7, tags, content }), own, deps()).map((i) => i.title);
    expect(title("🔥🔥🔥")).toEqual(["alice reacted 🔥"]);
    expect(title("so good 😭")).toEqual(["alice reacted 😭"]);
    expect(title("👩‍🎤")).toEqual(["alice reacted 👩‍🎤"]);
    expect(title("-")).toEqual([]);
    expect(title("-", [["e", NOTE], ["p", ME], ["h", "s1"]])).toEqual([]);
    expect(title(":lurk:", [["e", NOTE], ["p", ME], ["emoji", "lurk", "https://cdn.example/lurk.png"]])).toEqual([
      "alice reacted to your note",
    ]);
    expect(title(":lurk:", [["e", NOTE], ["p", ME], ["h", "s1"]])).toEqual(["alice reacted to your message in neon"]);
    // Old clients' text reactions are likes, never a title of their words.
    expect(title("lol")).toEqual(["alice liked your note"]);
    expect(title("")).toEqual(["alice liked your note"]);
  });

  it("kind 7: an h-tagged chat reaction is worded and deep-linked as a space message, never a note", () => {
    const chatRx = ev({ kind: 7, tags: [["e", NOTE], ["p", ME], ["k", "9"], ["h", "s1"]], content: "🔥" });
    const [r] = planNotifications(chatRx, own, deps());
    expect(r).toMatchObject({
      recipient: ME,
      type: "reaction",
      title: "alice reacted 🔥 to your message in neon",
      body: "", // a space message is non-public: no preview in the push
      // The channel is not known here: the space.
      url: "soot://space/s1",
      collapseKey: `space:s1:${ME}`,
      data: { targetEventId: NOTE, spaceId: "s1" },
    });
    expect(r.data).not.toHaveProperty("channelId");
    // "+" / empty content never reads as "liked your note" for chat.
    const plus = ev({ kind: 7, tags: [["e", NOTE], ["p", ME], ["h", "s2"]], content: "+" });
    expect(planNotifications(plus, own, deps())[0].title).toBe("alice reacted to your message in a space");
  });

  it("kind 7: a chat reaction opens the channel at the message, for the message's author only", () => {
    const chatRx = ev({ kind: 7, tags: [["e", NOTE], ["p", ME], ["p", BOB], ["k", "9"], ["h", "s1"]], content: "🔥" });
    const inGeneral = deps({
      kindOf: (id) => (id === NOTE ? 9 : undefined),
      chatChannelOf: (id, space) => (id === NOTE && space === "s1" ? "general" : undefined),
    });
    const out = planNotifications(chatRx, own, inGeneral);
    const mine = out.find((i) => i.recipient === ME)!;
    expect(mine.url).toBe(`soot://space/s1/channel/general?m=${NOTE}`);
    expect(mine.data).toMatchObject({ targetEventId: NOTE, spaceId: "s1", channelId: "general" });
    expect(mine.title).toBe("alice reacted 🔥 to your message in neon");
    // Someone the reaction merely names did not write the message: the space.
    const theirs = out.find((i) => i.recipient === BOB)!;
    expect(theirs.url).toBe("soot://space/s1");
    expect(theirs.data).not.toHaveProperty("channelId");
    // A channel id is typed by the message's author: written as a link needs it.
    const odd = deps({ kindOf: () => 9, chatChannelOf: () => "a/b?c #d" });
    expect(planNotifications(chatRx, own, odd).find((i) => i.recipient === ME)!.url).toBe(
      `soot://space/s1/channel/${encodeURIComponent("a/b?c #d")}?m=${NOTE}`,
    );
  });

  it("kind 7: a reaction to a note posted into a space says note and opens the note", () => {
    const onNote = ev({ kind: 7, tags: [["e", NOTE], ["p", ME], ["k", "1"], ["h", "s1"]], content: "🔥" });
    const [claimed] = planNotifications(onNote, own, deps());
    expect(claimed).toMatchObject({
      title: "alice reacted 🔥 to your note in neon",
      body: "", // a space note is for its members: no preview
      url: `soot://note/${NOTE}`,
      collapseKey: `space:s1:${ME}`,
    });
    // Our own copy's kind wins over what the reaction says, both ways.
    const saysChat = ev({ kind: 7, tags: [["e", NOTE], ["p", ME], ["k", "9"], ["h", "s1"]], content: "+" });
    const [held] = planNotifications(saysChat, own, deps({ kindOf: () => 1, chatChannelOf: () => "general" }));
    expect(held).toMatchObject({ title: "alice reacted to your note in neon", url: `soot://note/${NOTE}` });
    const [chat] = planNotifications(onNote, own, deps({ kindOf: () => 9, chatChannelOf: () => "general" }));
    expect(chat).toMatchObject({
      title: "alice reacted 🔥 to your message in neon",
      url: `soot://space/s1/channel/general?m=${NOTE}`,
    });
  });

  it("a like, a repost and a zap of my own track, project or article name it and open its page", () => {
    const track = `31683:${ME}:night bus/live?`;
    const like = ev({ kind: 7, tags: [["e", NOTE], ["a", track], ["p", ME], ["k", "31683"]], content: "+" });
    const [liked] = planNotifications(like, own, deps());
    expect(liked).toMatchObject({
      type: "reaction",
      title: "alice liked your track",
      body: "",
      url: releaseUrl("track", track),
    });
    expect(liked.url).toBe(`soot://music/track/31683:${ME}:${encodeURIComponent("night bus/live?")}`);
    const fire = ev({ kind: 7, tags: [["e", NOTE], ["a", `33123:${ME}:tape-one`], ["p", ME]], content: "🔥" });
    expect(planNotifications(fire, own, deps())[0]).toMatchObject({
      title: "alice reacted 🔥",
      body: "to your project",
      url: `soot://music/album/33123:${ME}:tape-one`,
    });

    const essay = ev({ kind: 7, tags: [["e", NOTE], ["a", `30023:${ME}:on-rooms`], ["p", ME], ["k", "30023"]], content: "+" });
    const [article] = planNotifications(essay, own, deps());
    expect(article.title).toBe("alice liked your article");
    const naddr = article.url.replace("soot://article/", "");
    expect(nip19.decode(naddr)).toMatchObject({ type: "naddr", data: { kind: 30023, pubkey: ME, identifier: "on-rooms" } });

    const repost = ev({ kind: 16, tags: [["e", NOTE], ["a", track], ["p", ME], ["k", "31683"]] });
    expect(planNotifications(repost, own, deps())[0]).toMatchObject({
      title: "alice reposted your track",
      body: "",
      url: releaseUrl("track", track),
      data: { repost: true },
    });
    const repostedEssay = ev({ kind: 16, tags: [["e", NOTE], ["a", `30023:${ME}:on-rooms`], ["p", ME], ["k", "30023"]] });
    expect(planNotifications(repostedEssay, own, deps())[0]).toMatchObject({
      title: "alice reposted your article",
      url: article.url,
    });

    const bobSk = generateSecretKey();
    const request = finalizeEvent(
      { kind: 9734, created_at: 1_700_000_000, content: "", tags: [["amount", "21000"], ["p", ME], ["a", track]] },
      bobSk,
    );
    const zap = ev({
      kind: 9735,
      pubkey: "d".repeat(64),
      tags: [["p", ME], ["e", NOTE], ["a", track], ["bolt11", invoiceForSats(21)], ["description", JSON.stringify(request)]],
    });
    expect(planNotifications(zap, own, deps())[0]).toMatchObject({
      type: "zap",
      body: "for your track",
      url: releaseUrl("track", track),
    });
  });

  it("an address is only followed to the recipient's own page", () => {
    // Somebody else's track, a kind with no page, a `k` that says otherwise, no d: the note link stays.
    for (const tags of [
      [["a", `31683:${BOB}:theirs`], ["k", "31683"]],
      [["a", `34235:${ME}:clip`], ["k", "34235"]],
      [["a", `31683:${ME}:mine`], ["k", "1"]],
      [["a", `31683:${ME}:`], ["k", "31683"]],
      [["a", "31683"]],
    ]) {
      const like = ev({ kind: 7, tags: [["e", NOTE], ["p", ME], ...tags], content: "+" });
      expect(planNotifications(like, own, deps())[0].url).toBe(`soot://note/${NOTE}`);
    }
    expect(ownAddressed(ev({ kind: 7, tags: [["a", `31683:${ME}:mine`]] }), BOB)).toBeUndefined();
    expect(ownAddressed(ev({ kind: 7, tags: [["a", `31683:${ME}:mine`]] }), ME)).toEqual({
      noun: "track",
      url: `soot://music/track/31683:${ME}:mine`,
    });
  });

  it("chatUrl: the space, a channel, or a channel at one message", () => {
    expect(chatUrl("s1")).toBe("soot://space/s1");
    expect(chatUrl("s1", undefined, NOTE)).toBe("soot://space/s1");
    expect(chatUrl("s1", "general")).toBe("soot://space/s1/channel/general");
    expect(chatUrl("s1", "general", NOTE)).toBe(`soot://space/s1/channel/general?m=${NOTE}`);
    expect(chatUrl("s1", "general", "not-an-id")).toBe("soot://space/s1/channel/general");
  });

  it("kind 9735: sats from the SIGNED 9734 requester; self-zaps and unsettled receipts are silent", () => {
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);
    const req = finalizeEvent(
      { kind: 9734, created_at: 1_700_000_000, content: "great set", tags: [["amount", "21000"], ["p", ME]] },
      bobSk,
    );
    const zap = ev({
      kind: 9735,
      pubkey: "d".repeat(64), // the LNURL server key
      tags: [["p", ME], ["e", NOTE], ["bolt11", invoiceForSats(21)], ["description", JSON.stringify(req)]],
    });
    const zapDeps = deps({ displayName: (pk) => (pk === bobPk ? "bob" : pk.slice(0, 8)) });
    const [z] = planNotifications(zap, own, zapDeps);
    expect(z).toMatchObject({
      recipient: ME,
      type: "zap",
      title: "21 sats from bob",
      body: "great set",
      url: `soot://note/${NOTE}`,
      data: { actor: bobPk, sats: 21 },
    });
    const selfReq = finalizeEvent(
      { kind: 9734, created_at: 1_700_000_000, content: "", tags: [["amount", "21000"], ["p", bobPk]] },
      bobSk,
    );
    const self = { ...zap, tags: [["p", bobPk], ["bolt11", invoiceForSats(21)], ["description", JSON.stringify(selfReq)]] };
    expect(planNotifications(self, own, zapDeps)).toEqual([]);
    const unpaid = { ...zap, tags: zap.tags.filter((t) => t[0] !== "bolt11") };
    expect(planNotifications(unpaid, own, zapDeps)).toEqual([]);
  });

  it("kind 9735: a SIGNED request cannot overstate the amount — the bolt11 invoice is the figure", () => {
    // Bob really signs a 9734 claiming 50M sats, but attaches a 21-sat invoice.
    const bobSk = generateSecretKey();
    const inflated = finalizeEvent(
      { kind: 9734, created_at: 1_700_000_000, content: "", tags: [["amount", "50000000000"], ["p", ME]] },
      bobSk,
    );
    const zap = ev({
      kind: 9735,
      pubkey: "d".repeat(64),
      tags: [["p", ME], ["bolt11", invoiceForSats(21)], ["description", JSON.stringify(inflated)]],
    });
    expect(planNotifications(zap, own, deps())).toEqual([]);

    // An undecodable placeholder invoice is just as silent, whatever the claim.
    const vague = { ...zap, tags: [["p", ME], ["bolt11", "lnbc..."], ["description", JSON.stringify(inflated)]] };
    expect(planNotifications(vague, own, deps())).toEqual([]);
  });

  it("kind 9735: a forged receipt cannot attribute a zap to a key it doesn't control", () => {
    // The classic fake: unsigned description JSON naming someone else's pubkey.
    const forged = ev({
      kind: 9735,
      pubkey: "d".repeat(64),
      tags: [
        ["p", ME],
        ["bolt11", "x"],
        ["description", JSON.stringify({ pubkey: BOB, content: "payment sent as agreed", tags: [["amount", "50000000000"]] })],
      ],
    });
    expect(planNotifications(forged, own, deps())).toEqual([]);

    // A signed 9734 whose signature doesn't verify (tampered pubkey) is also silent.
    const sk = generateSecretKey();
    const signed = finalizeEvent(
      { kind: 9734, created_at: 1_700_000_000, content: "", tags: [["amount", "21000"]] },
      sk,
    );
    const tampered = { ...signed, pubkey: BOB };
    const spoofed = ev({
      kind: 9735,
      pubkey: "d".repeat(64),
      tags: [["p", ME], ["bolt11", "x"], ["description", JSON.stringify(tampered)]],
    });
    expect(planNotifications(spoofed, own, deps())).toEqual([]);

    // The bare P-tag fallback is gone: a receipt with only a P tag is silent.
    const pOnly = ev({
      kind: 9735,
      pubkey: "d".repeat(64),
      tags: [["p", ME], ["P", BOB], ["bolt11", "x"]],
    });
    expect(planNotifications(pOnly, own, deps())).toEqual([]);
  });

  it("kind 9: a space mention deep-links to the channel and names the space", () => {
    const chat = ev({ kind: 9, tags: [["h", "s1"], ["channel", "general"], ["p", ME]], content: "the secret plan" });
    const [c] = planNotifications(chat, own, deps());
    // Content-free: private-space chat must not transit the push providers.
    expect(c.body).not.toContain("secret");
    expect(c).toMatchObject({
      type: "chat",
      title: "alice in neon",
      body: "mentioned you",
      // The channel, at the message that names me. A client that does not
      // read `?m=` opens the channel.
      url: `soot://space/s1/channel/general?m=${"1".repeat(64)}`,
      collapseKey: `space:s1:${ME}`,
    });
    const untagged = ev({ kind: 9, tags: [["h", "s1"], ["p", ME]] });
    expect(planNotifications(untagged, own, deps())[0].url).toBe("soot://space/s1");
    // A space we cannot name is not called "a space" in the title.
    const nameless = ev({ kind: 9, tags: [["h", "s9"], ["p", ME]] });
    expect(planNotifications(nameless, own, deps())[0]).toMatchObject({
      title: "alice mentioned you",
      body: "in a space",
    });
    expect(planNotifications(ev({ kind: 9, tags: [["h", "s1"]] }), own, deps())).toEqual([]);
  });

  it("kind 9: @everyone reaches the members the emitter hands over, once each, and says so", () => {
    const CAROL = "d".repeat(64);
    const members = deps({ everyoneRecipients: (id) => (id === "s1" ? [ME, ALICE, BOB, CAROL] : []) });
    const ping = ev({
      kind: 9,
      tags: [["h", "s1"], ["channel", "general"], ["p", BOB]],
      content: "@everyone doors at ten, the secret plan",
    });
    const out = planNotifications(ping, own, members);
    // Bob was tagged by name: the personal push, not a second one. The
    // author (alice) never pings herself.
    expect(out.map((i) => [i.recipient, i.body]).sort()).toEqual(
      [
        [BOB, "mentioned you"],
        [ME, "mentioned everyone"],
        [CAROL, "mentioned everyone"],
      ].sort(),
    );
    const mine = out.find((i) => i.recipient === ME)!;
    expect(mine).toMatchObject({
      type: "chat",
      title: "alice in neon",
      // The channel, at the message that names me. A client that does not
      // read `?m=` opens the channel.
      url: `soot://space/s1/channel/general?m=${"1".repeat(64)}`,
      collapseKey: `space:s1:${ME}`,
      data: { spaceId: "s1", channelId: "general", everyone: true },
    });
    // Content-free like every space push.
    expect(JSON.stringify(out)).not.toContain("secret");
    // The personal mention carries no everyone flag: its switches differ.
    expect(out.find((i) => i.recipient === BOB)!.data.everyone).toBeUndefined();
  });

  it("kind 9: no fan-out without the emitter's say, for look-alikes, or from another relay", () => {
    const members = deps({ everyoneRecipients: () => [ME, BOB] });
    const chat = (content: string) => ev({ kind: 9, tags: [["h", "s1"]], content });
    // The emitter hands over nobody when the author may not ping everyone.
    expect(planNotifications(chat("@everyone hi"), own, deps())).toEqual([]);
    expect(planNotifications(chat("@everyone hi"), own, members)).toHaveLength(2);
    expect(planNotifications(chat("hey @Everyone!"), own, members)).toHaveLength(2);
    for (const text of ["@everyoneelse hi", "mail me@everyone.example", "everyone hi", "@every one"]) {
      expect(planNotifications(chat(text), own, members)).toEqual([]);
    }
    expect(planNotifications(chat("@everyone hi"), ext, members)).toEqual([]);
  });

  it("kind 1059: content-free 'new message' for the recipient only", () => {
    const wrap = ev({ kind: 1059, pubkey: "9".repeat(64), tags: [["p", ME]], content: "ciphertext" });
    const [d] = planNotifications(wrap, own, deps());
    expect(d).toEqual({
      recipient: ME,
      type: "dm",
      title: "soot",
      body: "new message",
      url: "soot://dm?segment=messages",
      collapseKey: `dm:${ME}`,
      // DMPushData: what the iOS extension needs to fetch + decrypt on device.
      data: { type: "dm", eventId: "1".repeat(64), relay: "wss://relay.test" },
    });
    expect(JSON.stringify(d)).not.toContain("ciphertext");
    // The payload goes through Expo/APNs/FCM: it must not name the account.
    expect(JSON.stringify(d?.data)).not.toContain(ME);
  });

  it("kind 1059: a typing-style wrap (expiring within a minute) plans no push; a call invite and a receipt still do", () => {
    const now = 1_700_000_000;
    const wrapExpiring = (inSec: number) =>
      ev({ kind: 1059, pubkey: "9".repeat(64), tags: [["p", ME], ["expiration", String(now + inSec)]] });
    // typing (20014): expiration = created_at + 30
    expect(planNotifications(wrapExpiring(30), own, deps({ nowSec: now }))).toEqual([]);
    expect(planNotifications(wrapExpiring(SIGNAL_WRAP_MAX_TTL_SEC), own, deps({ nowSec: now }))).toEqual([]);
    // already expired
    expect(planNotifications(wrapExpiring(-5), own, deps({ nowSec: now }))).toEqual([]);
    // call control and media keys (+45, contract 1.5.0): a room's key fan-out
    // on every join / leave / reconnect must never ring the phone.
    expect(planNotifications(wrapExpiring(45), own, deps({ nowSec: now }))).toEqual([]);
    // call invite (+120 s) and receipt (+7 d) push as before
    const [invite] = planNotifications(wrapExpiring(120), own, deps({ nowSec: now }));
    expect(invite).toBeDefined();
    // The dispatcher retires the row once the wrap itself has expired.
    expect(invite.data).toMatchObject({ expiresAt: (now + 120) * 1000 });
    expect(planNotifications(wrapExpiring(7 * 86_400), own, deps({ nowSec: now }))).toHaveLength(1);
    // A late-ingested call invite (70 s old) is a stale ring: no push.
    expect(planNotifications(wrapExpiring(120 - 70), own, deps({ nowSec: now }))).toEqual([]);
  });

  it("kind 1059: a wrap its sender marked quiet plans no push, whatever its expiration", () => {
    const now = 1_700_000_000;
    const wrap = (...tags: string[][]) => ev({ kind: 1059, pubkey: "9".repeat(64), tags: [["p", ME], ...tags] });
    const plan = (e: ReturnType<typeof ev>) => planNotifications(e, own, deps({ nowSec: now }));
    const week = ["expiration", String(now + 7 * 86_400)];

    // receipt (20015): +7 d, far past the 60-s line — only the mark stops it
    expect(plan(wrap(week, ["quiet"]))).toEqual([]);
    // edit / delete / un-react / friend accept: no expiration at all
    expect(plan(wrap(["quiet"]))).toEqual([]);
    // a disappearing chat's edit (any lifetime), and the mark ahead of the other tags
    expect(plan(wrap(["quiet"], ["expiration", String(now + 3600)]))).toEqual([]);
    expect(plan(ev({ kind: 1059, pubkey: "9".repeat(64), tags: [["quiet"], ["p", ME]] }))).toEqual([]);
    // a later form that carries a value still reads as quiet
    expect(plan(wrap(["quiet", "1"]))).toEqual([]);

    // The same wraps from a sender that does not mark (an older app, another
    // NIP-17 client) push as before; the phone discards them.
    expect(plan(wrap(week))).toHaveLength(1);
    expect(plan(wrap())).toHaveLength(1);
    // Look-alikes are not the mark.
    expect(plan(wrap(["quieter"]))).toHaveLength(1);
    expect(plan(wrap(["q", "quiet"]))).toHaveLength(1);
    expect(plan(wrap(["t", "quiet"]))).toHaveLength(1);
    expect(plan(wrap(["Quiet"]))).toHaveLength(1);
  });

  it("isQuietWrap / isSilentWrap: the mark or a short lifetime, either is enough", () => {
    const now = 1_700_000_000;
    const w = (tags: string[][]) => ev({ kind: 1059, tags: [["p", ME], ...tags] });
    expect(isQuietWrap(w([]))).toBe(false);
    expect(isQuietWrap(w([["quiet"]]))).toBe(true);
    expect(isQuietWrap(w([[]]))).toBe(false);

    expect(isSilentWrap(w([]), now)).toBe(false);
    expect(isSilentWrap(w([["expiration", String(now + 7 * 86_400)]]), now)).toBe(false);
    expect(isSilentWrap(w([["expiration", String(now + 7 * 86_400)], ["quiet"]]), now)).toBe(true);
    expect(isSilentWrap(w([["expiration", String(now + 30)]]), now)).toBe(true);
    // A marked signal whose sender's clock runs a minute fast: the lifetime
    // rule alone would have pushed it.
    expect(isSignalWrap(w([["expiration", String(now + 45 + 60)]]), now)).toBe(false);
    expect(isSilentWrap(w([["expiration", String(now + 45 + 60)], ["quiet"]]), now)).toBe(true);
  });

  it("isSignalWrap: no or malformed expiration is a message", () => {
    const now = 1_700_000_000;
    const w = (tags: string[][]) => ev({ kind: 1059, tags: [["p", ME], ...tags] });
    expect(isSignalWrap(w([]), now)).toBe(false);
    expect(isSignalWrap(w([["expiration", ""]]), now)).toBe(false);
    expect(isSignalWrap(w([["expiration", "soon"]]), now)).toBe(false);
    expect(isSignalWrap(w([["expiration", String(now + 30)]]), now)).toBe(true);
    expect(isSignalWrap(w([["expiration", String(now + 61)]]), now)).toBe(false);
  });

  it("a release link holds the whole address, whatever its d tag is", () => {
    const urlOf = (kind: number, d: string) =>
      planNotifications(ev({ kind, tags: [["d", d]] }), own, deps({ watchersOf: () => [ME] }))[0].url;
    const names = ["a/b", "what?", "no#1", "50% off", "a:b", "über mir", "\u{1F3B5}"];
    for (const d of names) {
      const url = urlOf(31683, d);
      expect(url).toMatch(/^soot:\/\/music\/track\/[A-Za-z0-9:%._~!'()*-]+$/);
      expect(decodeURIComponent(url.slice("soot://music/track/".length))).toBe(`31683:${ALICE}:${d}`);
    }
    // Half of a surrogate pair is not text an address can hold.
    expect(urlOf(33123, "x\ud83c")).toBe(`soot://music/album/33123:${ALICE}:x%EF%BF%BD`);
  });

  it("releases fan out to watchers with the public title; private ones never", () => {
    const track = ev({ kind: 31683, tags: [["d", "midnight"], ["title", "Midnight"], ["p", BOB]] });
    const out = planNotifications(track, own, deps({ watchersOf: () => [ME, BOB] }));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      recipient: ME,
      type: "release",
      title: "alice",
      body: "new track: Midnight",
      url: `soot://music/track/31683:${ALICE}:midnight`,
      collapseKey: `release:${ME}`,
    });
    const album = ev({ kind: 33123, tags: [["d", "lp"], ["title", "LP"]] });
    expect(planNotifications(album, own, deps({ watchersOf: () => [ME] }))[0]).toMatchObject({
      body: "new project: LP",
      url: `soot://music/album/33123:${ALICE}:lp`,
    });
    const priv = ev({ kind: 31683, tags: [["d", "x"], ["visibility", "private"]] });
    expect(planNotifications(priv, own, deps({ watchersOf: () => [ME] }))).toEqual([]);
    // Space-exclusive (h-tagged) releases are as silent as private ones.
    const scoped = ev({ kind: 31683, tags: [["d", "x"], ["title", "X"], ["h", "s1"]] });
    expect(planNotifications(scoped, own, deps({ watchersOf: () => [ME] }))).toEqual([]);
    expect(planNotifications(ev({ kind: 31683, tags: [] }), own, deps({ watchersOf: () => [ME] }))).toEqual([]);
    // No title: "new track", not "new track: untitled".
    const untitled = ev({ kind: 31683, tags: [["d", "x"]] });
    expect(planNotifications(untitled, own, deps({ watchersOf: () => [ME] }))[0].body).toBe("new track");
  });

  it("other kinds are silent", () => {
    for (const kind of [0, 3, 5, 6, 30023]) {
      expect(planNotifications(ev({ kind, tags: [["p", ME]] }), own, deps())).toEqual([]);
    }
  });
});
