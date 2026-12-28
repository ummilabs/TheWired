import { describe, it, expect } from "vitest";
import type { MuteEntry } from "@/store/slices/identitySlice";
import { mutedBy, muteRules, type Written } from "../muted";

const ME = "me";
const TROLL = "ab".repeat(32);
const THREAD = "cd".repeat(32);

const rules = (...list: MuteEntry[]) => muteRules(ME, list);
const account = (value: string): MuteEntry => ({ type: "pubkey", value });
const word = (value: string): MuteEntry => ({ type: "word", value });
const hashtag = (value: string): MuteEntry => ({ type: "tag", value });
const thread = (value: string): MuteEntry => ({ type: "event", value });

const post = (over: Partial<Written> = {}): Written => ({ id: "id", kind: 1, pubkey: "ada", tags: [], content: "", ...over });

describe("mutedBy", () => {
  it("nothing is hidden without mutes", () => {
    expect(mutedBy(post({ content: "anything #at all", tags: [["t", "x"]] }), rules())).toBeNull();
  });

  it("an account: its posts, and a repost of them by somebody else", () => {
    const r = rules(account(TROLL));
    expect(mutedBy(post({ pubkey: TROLL }), r)).toBe("account");
    for (const kind of [6, 16]) expect(mutedBy(post({ kind, tags: [["p", TROLL]] }), r)).toBe("account");
  });

  it("a post that only names a muted account stays", () => {
    const r = rules(account(TROLL));
    expect(mutedBy(post({ content: "do not listen to them", tags: [["p", TROLL]] }), r)).toBeNull();
    expect(mutedBy(post({ kind: 7, tags: [["p", TROLL]] }), r)).toBeNull();
  });

  it("a thread: its first note, the replies to it and the quotes of it", () => {
    const r = rules(thread(THREAD));
    expect(mutedBy(post({ id: THREAD }), r)).toBe("thread");
    expect(mutedBy(post({ tags: [["e", THREAD, "", "root"]] }), r)).toBe("thread");
    expect(mutedBy(post({ tags: [["q", THREAD]] }), r)).toBe("thread");
    expect(mutedBy(post({ tags: [["e", "another"]] }), r)).toBeNull();
  });

  it("a hashtag: as a tag or in the text, whatever its case", () => {
    const r = rules(hashtag("Größe"));
    expect(mutedBy(post({ tags: [["t", "GRÖSSE"], ["t", "größe"]] }), r)).toBe("hashtag");
    for (const content of ["#größe", "look:#GRÖßE!", "(#Größe)", "one\n#größe"]) {
      expect(mutedBy(post({ content }), r), content).toBe("hashtag");
    }
    for (const content of ["größe", "#größenwahn", "#größe_2", "https://x.example/#größe", "https://x.example/page#größe"]) {
      expect(mutedBy(post({ content }), r), content).toBeNull();
    }
  });

  it("a hashtag whose letters carry marks: read to its end", () => {
    for (const tag of ["हिन्दी", "เที่ยว", "café"]) {
      expect(mutedBy(post({ content: `one #${tag} two` }), rules(hashtag(tag))), tag).toBe("hashtag");
      // A part of it is another hashtag, and none starts right after a mark.
      expect(mutedBy(post({ content: `one #${tag} two` }), rules(hashtag(tag[0]))), tag).toBeNull();
      expect(mutedBy(post({ content: `${tag}#ads` }), rules(hashtag("ads"))), tag).toBeNull();
    }
  });

  it("a word: anywhere in the text, whatever its case", () => {
    const r = rules(word("Spoiler"), word("the end"));
    expect(mutedBy(post({ content: "no SPOILERS please" }), r)).toBe("word");
    expect(mutedBy(post({ content: "This is The End." }), r)).toBe("word");
    expect(mutedBy(post({ content: "the bitter end" }), r)).toBeNull();
  });

  it("a word in a title, a summary or a poll option", () => {
    const r = rules(word("spoiler"));
    for (const tag of [["title", "A spoiler"], ["summary", "Spoiler!"], ["subject", "spoiler"], ["option", "x1", "Spoiler"]]) {
      expect(mutedBy(post({ tags: [tag] }), r), tag[0]).toBe("word");
    }
    // Not a text anybody reads.
    expect(mutedBy(post({ tags: [["d", "spoiler"], ["client", "spoiler"]] }), r)).toBeNull();
  });

  it("a word is not looked for in keys, ids and file hashes", () => {
    const r = rules(word("cafe"), word("abc"));
    const id = `cafe${"0".repeat(60)}`;
    for (const content of [id, `nostr:note1abc${"q".repeat(58)}`, `https://files.example/${id}.png`]) {
      expect(mutedBy(post({ content }), r), content).toBeNull();
    }
    expect(mutedBy(post({ content: `${id} at the cafe` }), r)).toBe("word");
    expect(mutedBy(post({ content: "https://files.example/cafe.png" }), r)).toBe("word");
  });

  it("a key, an id or a file hash that is muted as a word is found", () => {
    const npub = `npub1${"q".repeat(58)}`;
    for (const muted of [npub, `nostr:${npub}`, TROLL.toUpperCase(), `${TROLL}.png`]) {
      expect(mutedBy(post({ content: `see nostr:${npub} and https://files.example/${TROLL}.png` }), rules(word(muted))), muted).toBe("word");
      expect(mutedBy(post({ content: `see nostr:npub1${"p".repeat(58)}` }), rules(word(muted))), muted).toBeNull();
    }
  });

  it("content that is data has no words: follow lists, reposts, reactions, zap receipts", () => {
    const r = rules(word("spoiler"), hashtag("spoiler"));
    for (const kind of [3, 6, 7, 16, 9735]) {
      expect(mutedBy(post({ kind, content: "spoiler #spoiler", tags: [["t", "spoiler"]] }), r), `kind ${kind}`).toBeNull();
    }
    // A message without a kind (a DM) has.
    expect(mutedBy({ id: "x", pubkey: "ada", tags: [], content: "spoiler" }, r)).toBe("word");
  });

  it("the text that is shown is the one that counts", () => {
    const r = rules(word("spoiler"));
    expect(mutedBy(post({ content: "a spoiler" }), r, "taken back")).toBeNull();
    expect(mutedBy(post({ content: "harmless" }), r, "a spoiler after all")).toBe("word");
  });

  it("never hides what the person wrote", () => {
    const r = rules(account(ME), thread(THREAD), word("spoiler"), hashtag("ads"));
    expect(mutedBy(post({ pubkey: ME, id: THREAD, content: "spoiler #ads", tags: [["t", "ads"]] }), r)).toBeNull();
    // Nor by their own key on the list: a repost of them, and views that read the accounts themselves.
    expect(mutedBy(post({ kind: 6, tags: [["p", ME]] }), r)).toBeNull();
    expect(r.accounts.size).toBe(0);
  });

  it("an entry without a value hides nothing", () => {
    const r = rules(word(""), hashtag(""), account(""), thread(""));
    expect(mutedBy(post({ content: "text", tags: [["t"], ["t", ""], ["e"], ["title"]] }), r)).toBeNull();
  });

  it("survives tags of any shape", () => {
    const r = rules(word("spoiler"), hashtag("ads"), thread(THREAD), account(TROLL));
    expect(mutedBy(post({ kind: 6, tags: [[], ["p"], ["e"], ["q"], ["t"], ["title"], ["option"]] }), r)).toBeNull();
    expect(mutedBy(post({ tags: [[], ["p"], ["e"], ["q"], ["t"], ["title"], ["option"]] }), r)).toBeNull();
  });
});
