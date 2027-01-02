import { describe, expect, it } from "vitest";
import { asksToVanish, deletedIds, readAct } from "../../src/lib/nostrFeed/acts.js";
import { expiration, isRestricted, isStorable, readEvent } from "../../src/lib/nostrFeed/event.js";
import { isSensitive, junkReason, storyKey, textKey } from "../../src/lib/nostrFeed/junk.js";
import { invoiceForSats } from "../helpers/bolt11.js";
import { note, signed, somebody, unsigned } from "./people.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

describe("readEvent", () => {
  const good = unsigned("hello");
  it("takes an event and nothing that came with it", () => {
    expect(readEvent({ ...good, extra: "x", __proto__: { a: 1 } })).toEqual(good);
  });
  it.each([
    ["nothing", null], ["a string", "x"], ["an array", []], ["an upper case id", { ...good, id: "A".repeat(64) }],
    ["a short id", { ...good, id: "1" }], ["no signature", { ...good, sig: undefined }],
    ["a kind that is text", { ...good, kind: "1" }], ["a kind out of range", { ...good, kind: 70_000 }],
    ["half a second", { ...good, created_at: 1.5 }], ["a date before 1970", { ...good, created_at: -1 }],
    ["a date that is no number", { ...good, created_at: 1e300 }], ["content that is no text", { ...good, content: {} }],
    ["tags that are no list", { ...good, tags: "e" }], ["a tag that is no list", { ...good, tags: ["e"] }],
    ["a tag value that is no text", { ...good, tags: [["e", 1]] }], ["too much text", { ...good, content: "x".repeat(200_000) }],
  ])("refuses %s", (_name, value) => {
    expect(readEvent(value)).toBeNull();
  });
  it("knows what the database cannot hold", () => {
    expect(isStorable(good)).toBe(true);
    expect(isStorable(unsigned("a\0b"))).toBe(false);
    expect(isStorable(unsigned("half \ud83d"))).toBe(false);
    expect(isStorable(unsigned("x", [["t", "\0"]]))).toBe(false);
  });
});

describe("what an event says about itself", () => {
  it("reads an expiry, and only a real one", () => {
    expect(expiration([["expiration", "1700000000"]])).toBe(1700000000);
    expect(expiration([["expiration", "soon"]])).toBeNull();
    expect(expiration([["expiration", "9".repeat(40)]])).toBeNull();
    expect(expiration([])).toBeNull();
  });
  it("leaves what is for some people only where it is", () => {
    expect(isRestricted([["h", "space"]])).toBe(true);
    expect(isRestricted([["-"]])).toBe(true);
    expect(isRestricted([["visibility", "private"]])).toBe(true);
    expect(isRestricted([["visibility", "public"], ["t", "h"]])).toBe(false);
  });
  it("finds a warning in each of its forms", () => {
    expect(isSensitive([["content-warning", ""]])).toBe(true);
    expect(isSensitive([["l", "nudity", "content-warning"]])).toBe(true);
    expect(isSensitive([["t", "NSFW"]])).toBe(true);
    expect(isSensitive([["t", "sfw"], ["t"]])).toBe(false);
  });
});

describe("readAct", () => {
  const act = (kind: number, content: string, tags: string[][]) => readAct(unsigned(content, tags, kind));
  it("reads a like, and not a dislike", () => {
    expect(act(7, "+", [["e", A], ["e", B]])).toMatchObject({ act: "reaction", posts: [B] });
    expect(act(7, "", [["e", A]])).toMatchObject({ act: "reaction" });
    expect(act(7, " - ", [["e", A]])).toBeNull();
    expect(act(7, "👎", [["e", A]])).toBeNull();
    expect(act(7, "+", [["e", "nonsense"]])).toBeNull();
  });
  it("counts a repost and a quote as passing it on", () => {
    expect(act(6, "", [["e", A]])).toMatchObject({ act: "repost", posts: [A] });
    expect(act(1, "look", [["q", A]])).toMatchObject({ act: "repost", posts: [A] });
    expect(act(1, "look", [["q", A], ["e", A, "", "mention"]])).toMatchObject({ act: "repost", posts: [A] });
  });
  it("counts a reply for what it answers and for the start, once each", () => {
    expect(act(1, "no", [["e", A, "", "root"], ["e", B, "", "reply"]])?.posts).toEqual([B, A]);
    expect(act(1, "no", [["e", A, "", "root"]])?.posts).toEqual([A]);
    expect(act(1, "no", [["e", A], ["e", C], ["e", B]])?.posts).toEqual([B, A]);
    expect(act(1111, "no", [["E", A], ["e", B]])?.posts).toEqual([A, B]);
  });
  it("counts no note and no answer inside a space", () => {
    expect(act(1, "hi", [])).toBeNull();
    expect(act(1, "hi", [["h", "space"], ["e", A]])).toBeNull();
  });
  it("takes a report only with a serious reason", () => {
    expect(act(1984, "", [["p", C], ["e", A, "spam"]])).toMatchObject({ act: "report", posts: [A] });
    expect(act(1984, "", [["p", C], ["e", A, "other"]])).toBeNull();
    expect(act(1984, "", [["p", C, "spam"]])).toBeNull();
  });
  it("reads who zapped from the signed request, not from the receipt", () => {
    const zapper = somebody("zapper");
    const request = signed(zapper, 9734, "", [["p", C], ["e", A], ["relays", "wss://x"], ["amount", "21000"]]);
    const receipt = act(9735, "", [["p", C], ["e", A], ["bolt11", invoiceForSats(21)], ["description", JSON.stringify(request)]]);
    expect(receipt).toMatchObject({ act: "zap", posts: [A], pubkey: zapper.pubkey });
    expect(receipt?.inner?.id).toBe(request.id);
    expect(act(9735, "", [["e", A], ["description", "{"]])).toBeNull();
  });
  it("reads deletions and requests to vanish", () => {
    expect(deletedIds(unsigned("", [["e", A], ["e", A], ["a", "30023:x:y"], ["e", "no"]], 5))).toEqual([A]);
    const many = Array.from({ length: 1_500 }, (_, i) => ["e", i.toString(16).padStart(64, "0")]);
    expect(deletedIds(unsigned("", many, 5))).toHaveLength(1_500);
    expect(asksToVanish(unsigned("", [["relay", "ALL_RELAYS"]], 62))).toBe(true);
    expect(asksToVanish(unsigned("", [["relay", "wss://other.example"]], 62))).toBe(false);
  });
});

describe("junkReason", () => {
  const reason = (content: string, tags: string[][] = []) => junkReason(unsigned(content, tags));
  it.each([
    ["good morning"], ["gm"], ["🌅"], ["ok"], ["https://example.com/photo.jpg"], ["おはようございます"], ["доброе утро"],
    ["three tracks i had on repeat https://a.example/1 https://b.example/2 https://c.example/3 and why they work"],
    ["https://a.example/1.jpg\nhttps://a.example/2.jpg\nhttps://a.example/3.jpg\nhttps://a.example/4.jpg"],
    ["haaaaaaaaaaa that was great"], ["{ this is not json }"],
    ["https://example.com/a/very/long/link/with/many/many/many/parts/and/no/space/in/it?and=a&query=too"],
  ])("keeps what a person writes: %s", (content) => {
    expect(reason(content)).toBeNull();
  });
  it.each([
    ["empty", "  \n "], ["empty", "\u200b\u2060\u{e0041}"],
    ["machine data", '{"type":"ping","n":1}'], ["machine data", '["EVENT","x"]'],
    ["machine data", "A".repeat(30) + "bC9/".repeat(20)], ["machine data", ("aB3+".repeat(16) + "\n").repeat(5)],
    ["gibberish", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa aaaaaaaaaaaaaaaaaab"],
    ["link farm", "win https://a.example https://b.example https://c.example"],
    ["link farm", "https://a.example/https://b.example/https://c.example/x"],
    ["spam site", "read https://ro.allgraph.ro/x"], ["too long", "word ".repeat(5_000)],
  ])("turns down %s", (why, content) => {
    expect(reason(content)).toBe(why);
  });
  it("turns down a note that calls a crowd, or is only hashtags", () => {
    const crowd = Array.from({ length: 30 }, (_, i) => ["p", i.toString(16).padStart(64, "0")]);
    expect(reason("hello all of you", crowd)).toBe("mention bomb");
    expect(reason(Array.from({ length: 20 }, (_, i) => `#tag${i}`).join(" "))).toBe("hashtag wall");
    expect(reason("new record out today", Array.from({ length: 30 }, (_, i) => ["t", `t${i}`]))).toBe("hashtag wall");
    expect(reason("x", [["r", "y".repeat(5_000)]])).toBe("too long");
    expect(reason("x", Array.from({ length: 20 }, () => ["r", "y".repeat(3_000)]))).toBe("too long");
  });
  it("stays quick on text made to be slow", () => {
    const nasty = [
      "https://".repeat(2_400), "#".repeat(19_000), "nostr:npub1".repeat(1_700), "a ".repeat(9_900), "[".repeat(19_000),
      "https://a" + ".a".repeat(9_000), "\u200b".repeat(19_000), "🏳️‍🌈".repeat(3_000), "npub1" + "q".repeat(19_000),
      "http://" + "/".repeat(19_000), "&?=".repeat(6_000) + "https://x.y/?v=" + "%".repeat(900),
    ];
    const started = process.cpuUsage();
    for (const content of nasty) {
      const e = unsigned(content);
      junkReason(e); textKey(e); storyKey(e);
    }
    const spent = process.cpuUsage(started);
    expect((spent.user + spent.system) / 1000).toBeLessThan(1_500);
  });
});

describe("sameness", () => {
  const key = (content: string, tags?: string[][]) => textKey(unsigned(content, tags));
  const text = "Claim your free tokens now, only today for the first hundred people";
  it("sees through the usual disguises", () => {
    const k = key(text);
    expect(k).not.toBeNull();
    expect(key(text.toUpperCase() + "!!! 🚀🚀 https://x.example/77")).toBe(k);
    expect(key(text.replace("o", "о").replace("a", "а"))).toBe(k); // Cyrillic
    expect(key(text.split("").join("\u200b"))).toBe(k);
    expect(key("4821 " + text + " #btc #eth")).toBe(k);
  });
  it("leaves short and different words alone", () => {
    expect(key("good morning")).toBeNull();
    expect(key(text)).not.toBe(key("A completely different sentence about the same old thing"));
  });
  it("finds notes about one thing", () => {
    const story = (content: string, tags?: string[][]) => storyKey(unsigned(content, tags));
    expect(story("wow https://www.site.example/a/?utm_source=x")).toBe(story("https://site.example/a"));
    expect(story("https://youtube.com/watch?v=1")).not.toBe(story("https://youtube.com/watch?v=2"));
    expect(story("yes", [["q", A]])).toBe(story("no", [["q", A]]));
    expect(story("https://x.example/a.jpg")).toBeNull();
    expect(story("https://[broken")).toBeNull();
  });
});

it("signs what the tests use", () => {
  expect(readEvent(note(somebody("x"), "hi"))).not.toBeNull();
});
