import { describe, it, expect } from "vitest";
import { afterLive, afterPage, afterTop, pageOf, timesOf, type Position } from "../feedPosition";
import type { NostrEvent, NostrFilter } from "@/types/nostr";

const NOW = 1_780_000_000;
const top = (...times: number[]) => afterTop(undefined, times, NOW);

describe("where a relay's next page starts", () => {
  it("at the second its last answer ended in, with room for what it has sent of it", () => {
    const p = top(900, 800, 800);
    expect(p).toMatchObject({ newest: 900, next: 800, again: 2, pageTop: 900, done: false });
    expect(pageOf({ kinds: [1], limit: 30 }, p, 30, NOW)).toEqual({ kinds: [1], until: 800, limit: 32 });
  });

  it("goes down page by page, however few posts a page has", () => {
    let p = top(900, 800);
    p = afterPage(p, [800, 700]);
    expect(p).toMatchObject({ next: 700, again: 1, pageTop: 700, done: false });
    p = afterPage(p, [700, 600, 500]);
    expect(p).toMatchObject({ next: 500, again: 1, pageTop: 600, done: false });
  });

  it("only an empty answer is the end", () => {
    let p = top(900, 800);
    p = afterPage(p, [800]);
    expect(p).toMatchObject({ next: 799, again: 0, done: false });
    p = afterPage(p, []);
    expect(p.done).toBe(true);
    expect(top()).toMatchObject({ done: true });
  });
});

describe("posts of the same second", () => {
  it("stays in a second until it brings nothing new, then goes on below it", () => {
    let p = top(900, 800);
    p = afterPage(p, [800, 800, 800]);
    expect(p).toMatchObject({ next: 800, again: 3, done: false });
    // The page still reaches into that second: the list is not past it.
    expect(p.pageTop).toBe(800);
    p = afterPage(p, [800, 800, 800]);
    expect(p).toMatchObject({ next: 799, again: 0, done: false });
  });

  it("a second at the very start of time ends there", () => {
    const p = afterPage({ ...top(5, 0), next: 0, again: 1 }, [0]);
    expect(p.done).toBe(true);
  });
});

describe("answers that start with the newest posts again", () => {
  const before: Position = { ...top(900, 800), next: 500, again: 1, pageTop: 520 };

  it("go on where the relay was when nothing lies in between", () => {
    const p = afterTop(before, [950, 900, 850], NOW);
    expect(p).toMatchObject({ newest: 950, next: 500, again: 1, below: undefined });
  });

  it("start a second stretch when more was posted than one page holds", () => {
    let p = afterTop(before, [1200, 1100, 1000], NOW);
    expect(p).toMatchObject({ newest: 1200, next: 1000, done: false });
    expect(p.below).toMatchObject({ newest: 900, next: 500 });
    p = afterPage(p, [1000, 950]);
    expect(p).toMatchObject({ next: 950, below: { newest: 900 } });
    p = afterPage(p, [950, 900, 880]);
    expect(p).toMatchObject({ newest: 1200, next: 500, again: 1, below: undefined });
  });

  it("the same second is not enough to close the gap: the page may have ended in it", () => {
    const p = afterTop(before, [1000, 900], NOW);
    expect(p).toMatchObject({ next: 900, below: { newest: 900 } });
    expect(afterPage(p, [900, 899])).toMatchObject({ next: 500, below: undefined });
  });

  it("an empty one says nothing about a relay that had posts", () => {
    expect(afterTop(before, [], NOW)).toBe(before);
  });

  it("the end below a gap is still the end", () => {
    const ended = afterPage(before, []);
    const p = afterTop(ended, [1000, 950], NOW);
    expect(p.done).toBe(false);
    expect(afterPage(p, [950, 850]).done).toBe(true);
  });

  it("the end inside the gap ends it all: there was nothing in between, nor below", () => {
    const p = afterTop(before, [1000, 950], NOW);
    expect(afterPage(p, [])).toMatchObject({ done: true, below: undefined });
  });
});

describe("a relay's word is somebody else's data", () => {
  const event = (over: Partial<NostrEvent>): NostrEvent => ({
    id: "1".repeat(64), pubkey: "a".repeat(64), created_at: 700, kind: 1, tags: [], content: "", sig: "0".repeat(128), ...over,
  });
  const filter: NostrFilter = { kinds: [1], authors: ["a".repeat(64)], until: 800, limit: 5 };

  it("counts only what was asked for", () => {
    expect(timesOf(filter, [
      event({ created_at: 700 }),
      event({ created_at: 1, kind: 7 }),
      event({ created_at: 2, pubkey: "b".repeat(64) }),
      event({ created_at: 900 }),
      { created_at: 3 } as NostrEvent,
      null as unknown as NostrEvent,
    ])).toEqual([700]);
    expect(timesOf({ "#h": ["s"] }, [event({}), event({ created_at: 5, tags: [["h", "s"]] })])).toEqual([5]);
  });

  it("a post dated ahead of time is not the newest until then", () => {
    expect(afterTop(undefined, [NOW + 600, NOW - 5], NOW).newest).toBe(NOW);
    expect(afterLive(top(900), NOW + 600, NOW).newest).toBe(NOW);
  });

  it("asks for nothing that we would drop for lying too far ahead", () => {
    expect(pageOf({ kinds: [1] }, undefined, 30, NOW)).toEqual({ kinds: [1], until: NOW + 900, limit: 30 });
  });
});

it("a post published while the subscription is open is not missed, nor asked for again", () => {
  const p = afterLive(top(900, 800), 1000, NOW);
  expect(p).toMatchObject({ newest: 1000, next: 800 });
  expect(afterTop(p, [1100, 1000, 950], NOW)).toMatchObject({ newest: 1100, next: 800, below: undefined });
});
