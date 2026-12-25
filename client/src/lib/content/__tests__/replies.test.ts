/** Which replies in a thread are shown at once, and which wait behind a button. */
import { describe, it, expect } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import { foldReplies, replyFilters, tagsCrowd, type ReplyReader } from "../replies";

const ME = "me";
const AUTHOR = "author";
const FRIEND = "friend";
const NOTE = "note";

/** A reply of `pubkey` to `parent`, in the thread under NOTE. */
function reply(id: string, pubkey: string, parent = NOTE, tagged: string[] = []): NostrEvent {
  const tags = [["e", NOTE, "", "root"], ["e", parent, "", "reply"], ...tagged.map((p) => ["p", p])];
  return { id, pubkey, created_at: 1, kind: 1, tags, content: "", sig: "" };
}

const crowd = (size: number) => Array.from({ length: size }, (_, i) => `p${i}`);
const reader = (over: Partial<ReplyReader> = {}): ReplyReader => ({
  me: ME,
  author: AUTHOR,
  circle: new Set([FRIEND]),
  strangers: false,
  ...over,
});
const ids = (split: ReturnType<typeof foldReplies>) => [split.shown, split.folded].map((l) => l.map((e) => e.id).join(" "));

describe("foldReplies", () => {
  it("shows the reader, the note's author and the reader's circle, and folds strangers", () => {
    const replies = [reply("a", "x"), reply("b", FRIEND), reply("c", AUTHOR), reply("d", "y"), reply("e", ME)];
    expect(ids(foldReplies(replies, reader()))).toEqual(["b c e", "a d"]);
  });

  it("keeps a stranger's reply that somebody known answered, and what that one answers", () => {
    const replies = [reply("q", "x"), reply("more", "y", "q"), reply("a", AUTHOR, "more"), reply("other", "z", "q")];
    expect(ids(foldReplies(replies, reader()))).toEqual(["q more a", "other"]);
  });

  it("finds the answer in the whole thread when only a part is listed", () => {
    const question = reply("q", "x");
    expect(ids(foldReplies([question], reader(), [question, reply("a", FRIEND, "q")]))).toEqual(["q", ""]);
    expect(ids(foldReplies([question], reader()))).toEqual(["", "q"]);
  });

  it("shows what is written to the reader", () => {
    expect(ids(foldReplies([reply("a", "x"), reply("b", "y", "a")], reader({ author: ME })))).toEqual(["a", "b"]);
    expect(ids(foldReplies([reply("mine", ME), reply("b", "x", "mine")], reader()))).toEqual(["mine b", ""]);
  });

  it("folds nobody while nobody is followed", () => {
    expect(ids(foldReplies([reply("a", "x")], reader({ circle: new Set(), strangers: true })))).toEqual(["a", ""]);
  });

  it("folds a stranger who tags a crowd wherever the others are shown", () => {
    const loud = (pubkey: string) => [reply("a", pubkey, NOTE, crowd(21))];
    expect(ids(foldReplies(loud("x"), reader({ strangers: true })))).toEqual(["", "a"]);
    expect(ids(foldReplies(loud("x"), reader({ author: ME })))).toEqual(["", "a"]);
    expect(ids(foldReplies(loud(FRIEND), reader()))).toEqual(["a", ""]);
  });

  it("is not caught by replies that name each other as their parent", () => {
    const replies = [reply("a", FRIEND, "b"), reply("b", FRIEND, "a"), reply("self", FRIEND, "self")];
    expect(ids(foldReplies(replies, reader()))).toEqual(["a b self", ""]);
  });

  it("knows nobody by a missing key", () => {
    const replies = [reply("a", "x")];
    expect(ids(foldReplies(replies, { me: null, author: undefined, circle: new Set(), strangers: false }))).toEqual(["", "a"]);
  });
});

describe("replyFilters", () => {
  const [note, root] = ["1".repeat(64), "2".repeat(64)];
  const asked = (rootId: string | null) => replyFilters(note, rootId, 50).map((f) => f["#e"]);

  it("asks for the replies to the note, and to the root it names", () => {
    expect(replyFilters(note, root, 50)[0]).toEqual({ kinds: [1], "#e": [note], limit: 50 });
    expect(asked(root)).toEqual([[note], [root]]);
    expect(asked(null)).toEqual([[note]]);
  });

  it("leaves out a root that is no id", () => {
    for (const bad of ["", "root", root.slice(1), root.toUpperCase().replace("2", "A"), `${root}0`]) expect(asked(bad)).toEqual([[note]]);
  });
});

describe("tagsCrowd", () => {
  it("counts accounts, not tags", () => {
    expect(tagsCrowd(reply("a", "x", NOTE, crowd(20)))).toBe(false);
    expect(tagsCrowd(reply("a", "x", NOTE, crowd(21)))).toBe(true);
    expect(tagsCrowd(reply("a", "x", NOTE, [...crowd(20), ...crowd(20)]))).toBe(false);
  });
});
