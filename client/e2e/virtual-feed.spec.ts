/**
 * A long feed in a real browser: somebody's posts are taken out while the
 * reader is further down (they were blocked, or banned from the space). What
 * the reader is looking at stays where it is, wherever in the list the posts
 * were.
 */
import { test, expect, type Page } from "@playwright/test";
import type { Post } from "./harness/virtualFeed";

const HARNESS = "/e2e/harness/virtualFeed.html";

/** `count` posts of different heights by a few people. */
const posts = (count: number, label: string, author?: string): Post[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${label}-${i}`,
    author: author ?? ["ann", "ben", "cy"][i % 3],
    height: 90 + ((i * 137) % 7) * 80,
  }));

/** Put `extra` into `list` after every `every` posts. */
function spread(list: Post[], extra: Post[], every: number): Post[] {
  const out: Post[] = [];
  list.forEach((post, i) => {
    out.push(post);
    if (i % every === every - 1 && extra.length) out.push(extra.shift()!);
  });
  return out;
}

const without = (list: Post[], author: string) => list.filter((post) => post.author !== author);

/** The posts that can be seen: where each is, from the top of the scroller. */
const onScreen = (page: Page) =>
  page.getByTestId("scroller").evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll<HTMLElement>("[data-post]")]
      .map((row) => ({ id: row.dataset.post!, card: row.dataset.card!, box: row.getBoundingClientRect() }))
      .filter((row) => row.box.bottom > box.top + 1 && row.box.top < box.bottom - 1)
      .map((row) => ({ id: row.id, card: row.card, top: Math.round(row.box.top - box.top) }));
  });

/** Show `next`, and say where `post` was in each frame that was painted after that. */
const paintedTops = (page: Page, next: Post[], post: string) =>
  page.evaluate(
    async ({ next, post }) => {
      const scroller = document.querySelector('[data-testid="scroller"]')!;
      const tops: (number | null)[] = [];
      window.feed.set(next);
      const until = performance.now() + 700;
      while (performance.now() < until) {
        // A message sent from an animation frame is handled right after that frame's paint.
        await new Promise((painted) =>
          requestAnimationFrame(() => {
            const channel = new MessageChannel();
            channel.port1.onmessage = painted;
            channel.port2.postMessage(null);
          }),
        );
        const row = document.querySelector(`[data-post="${post}"]`);
        tops.push(row ? Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null);
      }
      return tops;
    },
    { next, post },
  );

async function open(page: Page, list: Post[]): Promise<void> {
  await page.goto(HARNESS);
  await page.waitForFunction(() => "feed" in window);
  await page.evaluate((list) => window.feed.set(list), list);
}

/** Scroll down with the wheel to `scrollTop`, and come to rest there. */
async function readAt(page: Page, scrollTop: number): Promise<void> {
  const scroller = page.getByTestId("scroller");
  await scroller.hover();
  while ((await scroller.evaluate((el) => el.scrollTop)) < scrollTop) {
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(600);
}

test("posts taken out all over the list above leave the reader where they are", async ({ page }) => {
  const list = [...posts(2, "new"), ...spread(posts(120, "post"), posts(30, "flood", "mo"), 2)];
  await open(page, list);
  await readAt(page, 9_000);
  const [first] = (await onScreen(page)).filter((row) => !row.id.startsWith("flood"));
  const tops = await paintedTops(page, without(list, "mo"), first.id);
  expect(new Set(tops)).toEqual(new Set([first.top]));
  // It is still the same card, with whatever the reader had opened in it.
  expect(await onScreen(page)).toContainEqual(first);
});

test("when the post at the top of the view leaves, the next one stays where it was", async ({ page }) => {
  const list = [...posts(2, "new"), ...spread(posts(120, "post"), posts(60, "flood", "mo"), 1)];
  await open(page, list);
  await readAt(page, 9_000);
  // Stop with one of the posts that will leave at the top edge.
  while (!(await onScreen(page))[0].id.startsWith("flood")) {
    await page.mouse.wheel(0, 60);
    await page.waitForTimeout(400);
  }
  const [first] = (await onScreen(page)).filter((row) => !row.id.startsWith("flood"));
  const tops = await paintedTops(page, without(list, "mo"), first.id);
  expect(new Set(tops)).toEqual(new Set([first.top]));
});

test("in the middle of a flood, the first post after it comes to the top", async ({ page }) => {
  const list = [...posts(40, "above"), ...posts(60, "flood", "mo"), ...posts(40, "below")];
  await open(page, list);
  await readAt(page, 24_000);
  expect((await onScreen(page)).every((row) => row.id.startsWith("flood"))).toBe(true);
  const tops = await paintedTops(page, without(list, "mo"), "below-0");
  expect(tops[tops.length - 1]).toBeGreaterThanOrEqual(0);
  expect(tops[tops.length - 1]).toBeLessThanOrEqual(16); // the gap above a post
});

test("posts that arrive above still leave the reader where they are", async ({ page }) => {
  const list = posts(120, "post");
  await open(page, list);
  await readAt(page, 9_000);
  const [first] = await onScreen(page);
  const late = [...list.slice(0, 5), ...posts(3, "late", "di"), ...list.slice(5)];
  const middle = await paintedTops(page, late, first.id);
  expect(middle[middle.length - 1]).toBe(first.top);
  const head = await paintedTops(page, [...posts(4, "newest", "ed"), ...late], first.id);
  expect(head[head.length - 1]).toBe(first.top);
});

/**
 * Going to another feed and back. Some posts are many screens high, which is
 * common in a feed of everybody's posts, and the guess for a post is 200px.
 */
test.describe("coming back to a feed", () => {
  const list: Post[] = posts(80, "post").map((post, i) => (i % 4 === 1 ? { ...post, height: 16_000 } : post));
  const other = posts(30, "other");

  const comeBack = async (page: Page, there = list) => {
    await page.evaluate((other) => window.feed.set(other, "other"), other);
    await page.waitForTimeout(400);
    await page.evaluate((list) => window.feed.set(list), there);
    await page.waitForTimeout(900);
  };

  test("far into a very high post is where the reader comes back to, every time", async ({ page }) => {
    await open(page, list);
    for (const scrollTop of [5_000, 14_000, 21_000, 40_000, 52_000]) {
      await readAt(page, scrollTop);
      const before = await onScreen(page);
      await comeBack(page);
      expect(await onScreen(page)).toEqual(before.map((row) => ({ ...row, card: expect.any(String) })));
    }
  });

  test("also when the posts above are no longer as high as they were", async ({ page }) => {
    await open(page, list);
    await readAt(page, 40_000);
    const [before] = await onScreen(page);
    const at = list.findIndex((post) => post.id === before.id);
    await comeBack(page, list.map((post, i) => (i < at ? { ...post, height: 300 } : post)));
    expect((await onScreen(page))[0]).toMatchObject({ id: before.id, top: before.top });
  });

  test("and when the list arrives with posts that came in on top", async ({ page }) => {
    await open(page, list);
    await readAt(page, 40_000);
    const [before] = await onScreen(page);
    await comeBack(page, [...posts(20, "late"), ...list]);
    expect((await onScreen(page))[0]).toMatchObject({ id: before.id, top: before.top });
  });
});

/**
 * Lists nobody thought up: any length, any share of posts that leave, one by
 * one or in runs, read anywhere, scrolled to with the wheel or in one jump
 * (then most heights above are still guesses). The same ones on every run.
 */
test.describe("any list", () => {
  const random = (seed: number) => () => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed / 2 ** 32;
  };

  for (let seed = 1; seed <= 24; seed++) {
    test(`no. ${seed}`, async ({ page }) => {
      const next = random(seed * 7_919);
      next();
      const count = 60 + Math.floor(next() * 140);
      const share = 0.05 + next() * 0.6;
      const inRuns = next() < 0.4;
      let leaves = false;
      const list: Post[] = Array.from({ length: count }, (_, i) => {
        if (!inRuns || next() < 0.12) leaves = next() < share;
        return { id: `p-${i}`, author: leaves ? "mo" : "ann", height: 60 + Math.floor(next() ** 2 * 700) };
      });
      const height = (some: Post[]) => some.reduce((sum, post) => sum + post.height + 16, 0);

      await open(page, list);
      const part = 0.05 + next() * 0.75;
      if (next() < 0.5) {
        await page.getByTestId("scroller").evaluate((el, part) => void (el.scrollTop = part * el.scrollHeight), part);
        await readAt(page, 0);
      } else await readAt(page, part * height(list));

      const seen = await onScreen(page);
      const from = list.findIndex((post) => post.id === seen[0].id);
      const kept = seen.find((row) => list.find((post) => post.id === row.id)!.author !== "mo");
      const held = kept?.id ?? list.slice(from).find((post) => post.author !== "mo")?.id;
      const left = without(list, "mo");
      const at = left.findIndex((post) => post.id === held);
      // Near an end of the list a post can't always be where it was.
      test.skip(height(left.slice(0, at)) < 700 || height(left.slice(at)) < 1_400, "an end of the list");

      const tops = await paintedTops(page, left, held!);
      const end = tops[tops.length - 1];
      expect(end).not.toBeNull();
      expect(Math.abs(end! - (kept?.top ?? 16))).toBeLessThanOrEqual(1);
      // At most the odd frame shows it anywhere else.
      expect(tops.filter((top) => top === null || Math.abs(top - end!) > 1).length).toBeLessThanOrEqual(2);
    });
  }
});
