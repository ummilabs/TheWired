import { describe, it, expect } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import { classifyActivity, classifyThreadReply, classifyWatched, reactionEmoji } from "../classify";

const ME = "a".repeat(64);
const ADA = "b".repeat(64);
const BO = "c".repeat(64);
const MY_NOTE = "1".repeat(64);
const BOS_NOTE = "2".repeat(64);

function ev(kind: number, tags: string[][], content = "", pubkey = ADA, created_at = 1): NostrEvent {
  return { id: "f".repeat(64), pubkey, kind, created_at, tags, content, sig: "0".repeat(128) };
}

const authors: Record<string, string> = { [MY_NOTE]: ME, [BOS_NOTE]: BO };
const authorOf = (id: string) => authors[id];
const unknown = () => undefined;

describe("classifyActivity", () => {
  it("ignores my own events and events that do not tag me", () => {
    expect(classifyActivity(ev(1, [["p", ME]], "hi", ME), ME, authorOf)).toBeNull();
    expect(classifyActivity(ev(1, [["p", BO]], "hi"), ME, authorOf)).toBeNull();
  });

  it("a note that tags me without a thread is a mention that opens itself", () => {
    const e = ev(1, [["p", ME]], "hey nostr:npub…");
    expect(classifyActivity(e, ME, authorOf)).toEqual({ kind: "mention", noteId: e.id });
  });

  it("a reply to my note is a reply, opened on the reply", () => {
    const e = ev(1, [["e", MY_NOTE, "", "root"], ["p", ME]], "nice");
    expect(classifyActivity(e, ME, authorOf)).toEqual({ kind: "reply", noteId: e.id, targetId: MY_NOTE });
  });

  it("a reply to a note I hold nothing about counts as a reply to me", () => {
    const e = ev(1, [["e", MY_NOTE, "", "root"], ["p", ME]], "nice");
    expect(classifyActivity(e, ME, unknown)?.kind).toBe("reply");
  });

  it("a reply to someone else's note that only lists me in the thread is a mention", () => {
    const e = ev(1, [["e", BOS_NOTE, "", "root"], ["p", BO], ["p", ME]], "agreed");
    expect(classifyActivity(e, ME, authorOf)?.kind).toBe("mention");
  });

  it("a note that tags a crowd mentions nobody, but may still answer me", () => {
    const crowd = Array.from({ length: 20 }, (_, i) => ["p", String(i).padStart(64, "0")]);
    expect(classifyActivity(ev(1, [["p", ME], ...crowd]), ME, authorOf)).toBeNull();
    expect(classifyActivity(ev(1, [["e", BOS_NOTE, "", "root"], ["p", ME], ...crowd]), ME, authorOf)).toBeNull();
    expect(classifyActivity(ev(1, [["e", MY_NOTE, "", "root"], ["p", ME], ...crowd]), ME, authorOf)?.kind).toBe("reply");
    expect(classifyActivity(ev(1, [["p", ME], ...crowd.slice(1)]), ME, authorOf)?.kind).toBe("mention");
  });

  it("follows the reply marker over the root", () => {
    const e = ev(1, [["e", BOS_NOTE, "", "root"], ["e", MY_NOTE, "", "reply"], ["p", ME]], "re");
    expect(classifyActivity(e, ME, authorOf)).toMatchObject({ kind: "reply", targetId: MY_NOTE });
  });

  it("a reaction targets the last e tag, with its emoji", () => {
    const e = ev(7, [["e", BOS_NOTE], ["e", MY_NOTE], ["p", ME]], "🔥");
    expect(classifyActivity(e, ME, authorOf)).toEqual({
      kind: "reaction",
      noteId: MY_NOTE,
      targetId: MY_NOTE,
      emoji: "🔥",
    });
  });

  it("drops a downvote and a reaction with nothing to point at", () => {
    expect(classifyActivity(ev(7, [["e", MY_NOTE], ["p", ME]], "-"), ME, authorOf)).toBeNull();
    expect(classifyActivity(ev(7, [["p", ME]], "+"), ME, authorOf)).toBeNull();
  });

  it("leaves reactions to space chat messages to the chat", () => {
    expect(classifyActivity(ev(7, [["e", MY_NOTE], ["p", ME], ["h", "space"]], "+"), ME, authorOf)).toBeNull();
    expect(classifyActivity(ev(7, [["e", MY_NOTE], ["p", ME], ["k", "9"]], "+"), ME, authorOf)).toBeNull();
  });

  it.each([6, 16])("a kind-%i repost of my note", (kind) => {
    const e = ev(kind, [["e", MY_NOTE], ["p", ME]]);
    expect(classifyActivity(e, ME, authorOf)).toEqual({ kind: "repost", noteId: MY_NOTE, targetId: MY_NOTE });
  });

  it("a repost that copied the e tags of my reply is about the reply, not the thread's first note", () => {
    const e = ev(6, [["e", BOS_NOTE], ["p", BO], ["e", MY_NOTE], ["p", ME]]);
    expect(classifyActivity(e, ME, authorOf)).toEqual({ kind: "repost", noteId: MY_NOTE, targetId: MY_NOTE });
  });

  it("a reaction to someone else's note that copies my p tag is not about me", () => {
    // Bo's note is known: its author decides.
    expect(classifyActivity(ev(7, [["e", BOS_NOTE], ["p", ME], ["p", BO]], "+"), ME, authorOf)).toBeNull();
    // Unknown note: the last p tag names its author (NIP-25).
    const unknownNote = "3".repeat(64);
    expect(classifyActivity(ev(7, [["e", unknownNote], ["p", ME], ["p", BO]], "+"), ME, unknown)).toBeNull();
    expect(classifyActivity(ev(7, [["e", unknownNote], ["p", BO], ["p", ME]], "+"), ME, unknown)?.kind).toBe("reaction");
  });

  it("a repost is mine only if the note it carries is", () => {
    const carried = JSON.stringify({ id: BOS_NOTE, pubkey: BO, kind: 1, content: "", tags: [] });
    expect(classifyActivity(ev(6, [["e", BOS_NOTE], ["p", ME]], carried), ME, unknown)).toBeNull();
    const mine = JSON.stringify({ id: MY_NOTE, pubkey: ME, kind: 1, content: "", tags: [] });
    expect(classifyActivity(ev(6, [["e", MY_NOTE], ["p", ME]], mine), ME, unknown)?.kind).toBe("repost");
  });

  it("a reply to an unknown note uses the author the e tag names, else the last p tag", () => {
    const parent = "4".repeat(64);
    expect(classifyActivity(ev(1, [["e", parent, "", "reply", BO], ["p", ME], ["p", BO]], "x"), ME, unknown)?.kind).toBe("mention");
    expect(classifyActivity(ev(1, [["e", parent, "", "reply", ME], ["p", BO], ["p", ME]], "x"), ME, unknown)?.kind).toBe("reply");
    expect(classifyActivity(ev(1, [["e", parent, "", "reply"], ["p", ME], ["p", BO]], "x"), ME, unknown)?.kind).toBe("mention");
  });

  it("ignores targets that are not event ids", () => {
    expect(classifyActivity(ev(7, [["e", "../settings"], ["p", ME]], "+"), ME, authorOf)).toBeNull();
    expect(classifyActivity(ev(6, [["e", "nope"], ["p", ME]]), ME, authorOf)).toBeNull();
    expect(classifyActivity(ev(1, [["e", "nope", "", "reply"], ["p", ME]], "x"), ME, authorOf)?.kind).toBe("mention");
  });

  it("does not decide zap receipts (verifyZap does)", () => {
    expect(classifyActivity(ev(9735, [["p", ME]]), ME, authorOf)).toBeNull();
  });
});

describe("reactionEmoji", () => {
  it("reads likes, downvotes and short emoji; long text is a like", () => {
    expect(reactionEmoji("")).toBe("+");
    expect(reactionEmoji("+")).toBe("+");
    expect(reactionEmoji("-")).toBeNull();
    expect(reactionEmoji(" 🤙 ")).toBe("🤙");
    expect(reactionEmoji(":soapbox:")).toBe(":soapbox:");
    expect(reactionEmoji("x".repeat(200))).toBe("+");
  });
});

describe("classifyWatched", () => {
  const since = 0;
  it("posts, releases and what is not news", () => {
    expect(classifyWatched(ev(1, [], "hello"), ME, since)).toEqual({ kind: "post", noteId: "f".repeat(64) });
    expect(classifyWatched(ev(1, [], "hello"), ME, undefined)).toBeNull();
    expect(classifyWatched(ev(1, [], "hello", ME), ME, since)).toBeNull();
    expect(classifyWatched(ev(1, [["e", MY_NOTE, "", "root"]], "re"), ME, since)).toBeNull();
    expect(classifyWatched(ev(1, [["h", "s"]], "space"), ME, since)).toBeNull();
    expect(classifyWatched(ev(1, [], "old"), ME, 2)).toBeNull();
    expect(classifyWatched(ev(33123, [["d", "lp"], ["title", "LP"]]), ME, since)).toEqual({
      kind: "release",
      address: `33123:${ADA}:lp`,
      release: "project",
      title: "LP",
    });
    expect(classifyWatched(ev(31683, [["title", "no d"]]), ME, since)).toBeNull();
    expect(classifyWatched(ev(31683, [["d", "x"], ["visibility", "private"]]), ME, since)).toBeNull();
    expect(classifyWatched(ev(31683, [["d", "x"], ["visibility", "unlisted"]]), ME, since)).toBeNull();
    expect(classifyWatched(ev(31683, [["d", "x"], ["revision_summary", "louder"]]), ME, since)).toBeNull();
    expect(classifyWatched(ev(31683, [["d", "x"], ["catalog", "none"]]), ME, since)).toBeNull();
    expect(classifyWatched(ev(7, [], "+"), ME, since)).toBeNull();
  });

  it("a version of a release first published before the subscription is an edit", () => {
    const tagged = (published: number) => ev(31683, [["d", "x"], ["published_at", String(published)]], "", ADA, 500);
    expect(classifyWatched(tagged(100), ME, 200)).toBeNull();
    expect(classifyWatched(tagged(300), ME, 200)).toMatchObject({ kind: "release" });
  });

  it("a track of a project names the project", () => {
    const lp = `33123:${ADA}:lp`;
    expect(classifyWatched(ev(31683, [["d", "s1"], ["a", lp], ["a", `30023:${ADA}:x`]]), ME, 0)).toMatchObject({
      address: `31683:${ADA}:s1`,
      project: lp,
    });
  });
});

describe("classifyThreadReply", () => {
  const ROOT = "1".repeat(64);
  const following = (root: string) => (root === ROOT ? 100 : undefined);

  it("a reply in a followed thread, since I followed it, not mine, is news", () => {
    expect(classifyThreadReply(ev(1, [["e", ROOT, "", "root"]], "yes", ADA, 150), ME, following)).toEqual({
      kind: "thread_reply",
      noteId: "f".repeat(64),
      rootId: ROOT,
    });
    // Deeper in the thread: the root marker still names it.
    expect(
      classifyThreadReply(ev(1, [["e", ROOT, "", "root"], ["e", "2".repeat(64), "", "reply"]], "deep", ADA, 150), ME, following),
    ).toMatchObject({ rootId: ROOT });
  });

  it("what is not", () => {
    expect(classifyThreadReply(ev(1, [["e", ROOT, "", "root"]], "old", ADA, 50), ME, following)).toBeNull();
    expect(classifyThreadReply(ev(1, [["e", ROOT, "", "root"]], "mine", ME, 150), ME, following)).toBeNull();
    expect(classifyThreadReply(ev(1, [["e", "3".repeat(64), "", "root"]], "other", ADA, 150), ME, following)).toBeNull();
    expect(classifyThreadReply(ev(1, [], "top level", ADA, 150), ME, following)).toBeNull();
    expect(classifyThreadReply(ev(7, [["e", ROOT]], "+", ADA, 150), ME, following)).toBeNull();
  });
});
