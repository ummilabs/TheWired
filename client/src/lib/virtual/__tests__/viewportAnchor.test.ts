import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SCROLL_SETTLE_MS, SHIFT_HOLD_MS, ViewportAnchor, markProgrammaticScroll } from "../viewportAnchor";

/**
 * jsdom has no layout, so geometry is modelled: the list's rows sit at content
 * offsets that follow from their heights, and every rect is derived from the
 * scroller's scrollTop, like a real scrolling element.
 */
interface Model {
  scroller: HTMLDivElement;
  list: HTMLDivElement;
  heights: number[];
  rows: HTMLDivElement[];
  /** Blank space before the first row (the virtualizer's offset for unrendered rows). */
  padTop: number;
  /** The same after the last one. */
  padBottom: number;
  /** Take a row off the page and draw it anew, as another element. */
  redraw: (i: number) => void;
}

function model(heights: number[], padTop = 0): Model {
  const scroller = document.createElement("div");
  const list = document.createElement("div");
  scroller.appendChild(list);
  document.body.appendChild(scroller);
  const sum = (some: number[]) => some.reduce((a, b) => a + b, 0);
  /** How far the list is moved on screen. */
  const moved = () => Number(/translateY\((.+)px\)/.exec(list.style.transform)?.[1] ?? 0);
  const drawRow = (i: number) => {
    const row = document.createElement("div");
    row.getBoundingClientRect = () =>
      rect(100 - scroller.scrollTop + m.padTop + sum(m.heights.slice(0, i)) + moved(), m.heights[i]);
    return row;
  };
  const m: Model = {
    scroller,
    list,
    heights: [...heights],
    rows: [],
    padTop,
    padBottom: 0,
    redraw: (i) => {
      const row = drawRow(i);
      row.setAttribute("data-item-index", m.rows[i].getAttribute("data-item-index")!);
      m.rows[i].replaceWith(row);
      m.rows[i] = row;
    },
  };
  scroller.getBoundingClientRect = () => rect(100, 600);
  list.getBoundingClientRect = () => rect(100 - scroller.scrollTop + moved(), m.padTop + sum(m.heights));
  Object.defineProperty(scroller, "clientHeight", { get: () => 600 });
  Object.defineProperty(scroller, "scrollHeight", { get: () => m.padTop + sum(m.heights) + m.padBottom });
  heights.forEach((_, i) => {
    m.rows.push(drawRow(i));
    list.appendChild(m.rows[i]);
  });
  return m;
}

function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

/** Where a row's top edge is, relative to the scroller's top edge. */
const topOf = (m: Model, i: number) => m.rows[i].getBoundingClientRect().top - 100;

describe("ViewportAnchor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Scroll the model somewhere and tell the keeper, as a scroll event would. */
  function scrollTo(m: Model, keeper: ViewportAnchor, scrollTop: number) {
    m.scroller.scrollTop = scrollTop;
    keeper.onScroll();
  }

  /** A keeper whose list was scrolled to `scrollTop` and has come to rest. */
  function settled(m: Model, scrollTop: number, opts: { up?: boolean; isPinned?: () => boolean } = {}) {
    const keeper = new ViewportAnchor({ scroller: m.scroller, list: m.list, isPinned: opts.isPinned });
    scrollTo(m, keeper, opts.up ? scrollTop + 300 : Math.max(0, scrollTop - 300));
    scrollTo(m, keeper, scrollTop);
    vi.advanceTimersByTime(SCROLL_SETTLE_MS + 20);
    return keeper;
  }

  it("holds the reader's row when a row above the viewport grows", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500); // row 2 is at the top edge, 100px scrolled into
    expect(topOf(m, 2)).toBe(-100);

    m.heights[0] = 320; // an image in the first row arrives
    expect(topOf(m, 2)).toBe(20); // everything below it moved down
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(620);
    expect(topOf(m, 2)).toBe(-100);
  });

  it("holds the reader's row when a row above the viewport shrinks", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    m.heights[1] = 140;
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(440);
    expect(topOf(m, 2)).toBe(-100);
  });

  it("does not move for a change below the reader's row", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    m.heights[4] = 900; // a streamed reply growing further down
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(500);
  });

  it("never undoes a scroll, whoever made it", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    // No input events are involved: a script, a jump, keys with the focus
    // elsewhere, the virtualizer making room for prepended rows.
    scrollTo(m, keeper, 800);
    expect(m.scroller.scrollTop).toBe(800);
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(800);
    scrollTo(m, keeper, 300);
    expect(m.scroller.scrollTop).toBe(300);
  });

  it("makes no corrections while the list is scrolling, then holds the place it came to rest on", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    scrollTo(m, keeper, 700);
    m.heights[0] = 320;
    keeper.onResize(); // mid-scroll: not ours to fix
    expect(m.scroller.scrollTop).toBe(700);

    vi.advanceTimersByTime(SCROLL_SETTLE_MS + 20);
    const row = m.rows.findIndex((_, i) => topOf(m, i) + m.heights[i] > 1);
    const held = topOf(m, row);
    m.heights[0] = 400;
    keeper.onResize();
    expect(topOf(m, row)).toBe(held);
    expect(m.scroller.scrollTop).toBe(780);
  });

  it("each scroll restarts the wait, so a continuous scroll is never interrupted", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    for (let top = 520; top <= 700; top += 20) {
      scrollTo(m, keeper, top);
      vi.advanceTimersByTime(SCROLL_SETTLE_MS - 30); // quiet, but not for long enough
      m.heights[0] += 10;
      keeper.onResize();
      expect(m.scroller.scrollTop).toBe(top);
    }
  });

  it("takes the place as it is after an upward scroll too, without moving the list", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500, { up: true });
    expect(m.scroller.scrollTop).toBe(500);
    m.heights[0] = 260;
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(560);
  });

  it("stands down at the very top, where new rows are meant to push in", () => {
    const m = model([200, 200, 200]);
    const keeper = new ViewportAnchor({ scroller: m.scroller, list: m.list });
    vi.advanceTimersByTime(SCROLL_SETTLE_MS + 20);
    m.heights[0] = 350;
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(0);
  });

  it("stands down while the start of the list is in view below other content", () => {
    // A feed under a header: scrolled 50px, the list starts 80px further down.
    const m = model([200, 200, 200, 200], 0);
    m.list.getBoundingClientRect = () => rect(180 - m.scroller.scrollTop, 800);
    const keeper = settled(m, 50);
    m.heights[0] = 400;
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(50);
  });

  it("stands down while the list is pinned to its end", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    let pinned = false;
    const keeper = settled(m, 500, { isPinned: () => pinned });
    pinned = true;
    m.heights[0] = 320;
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(500);
  });

  it("makes no corrections while the app scrolls the list on purpose, then holds where it landed", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    markProgrammaticScroll(m.scroller, 1000); // a scroll restore re-pinning for a while
    m.heights[0] = 320; // rows being measured meanwhile
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(500); // left alone
    scrollTo(m, keeper, 900);
    vi.advanceTimersByTime(1100);

    m.heights[0] = 400;
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(980);
  });

  it("keeps the reader's row through the scroll that makes room for rows added above", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500); // row 2, 100px scrolled into
    keeper.expectShift();
    // The virtualizer scrolls by the estimated height of the new rows (two
    // rows guessed at 60px each)...
    m.padTop = 120;
    scrollTo(m, keeper, 620);
    expect(topOf(m, 2)).toBe(-100);
    // ...and they then measure 100px each, 80px more than guessed.
    m.padTop = 200;
    keeper.onResize();
    expect(topOf(m, 2)).toBe(-20); // not corrected in the middle of the shift
    vi.advanceTimersByTime(60);
    expect(topOf(m, 2)).toBe(-100);
    expect(m.scroller.scrollTop).toBe(700);
  });

  it("goes back to taking scrolls as the new place once the shift is over", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    keeper.expectShift();
    m.padTop = 120;
    scrollTo(m, keeper, 620);
    vi.advanceTimersByTime(SHIFT_HOLD_MS + 60);
    scrollTo(m, keeper, 900); // the reader moves on
    vi.advanceTimersByTime(60);
    expect(m.scroller.scrollTop).toBe(900);
  });

  it("ignores an announced shift while no place is remembered (the reader is scrolling)", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    scrollTo(m, keeper, 560); // moving
    keeper.expectShift();
    scrollTo(m, keeper, 680);
    vi.advanceTimersByTime(60);
    expect(m.scroller.scrollTop).toBe(680);
  });

  /**
   * The virtualizer compensates for size changes above the viewport itself
   * while it believes the list is being scrolled up, and the keeper's own
   * upward correction looks exactly like that to it. Its scroll then lands on
   * top of the keeper's. It goes through the element's `scrollBy`, and the
   * keeper is told at that moment (`onVirtualizerScroll`).
   */
  /** The virtualizer scrolls the list by `delta` itself. */
  function virtualizerScrollsBy(m: Model, keeper: ViewportAnchor, delta: number) {
    m.scroller.scrollTop += delta;
    keeper.onVirtualizerScroll();
  }

  it("puts the reader's row back at once when the virtualizer corrects on top of the keeper's correction", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500); // row 2, 100px scrolled into
    m.heights[0] = 140; // a row above the viewport shrinks by 60
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(440);
    expect(topOf(m, 2)).toBe(-100);

    // The virtualizer takes the keeper's scroll for the reader going up and
    // scrolls the list a further 210px, for a change that was already handled.
    virtualizerScrollsBy(m, keeper, -210);
    expect(topOf(m, 2)).toBe(-100); // back before anything could be painted
    keeper.onScroll(); // one scroll event for both moves: nothing changed place
    virtualizerScrollsBy(m, keeper, -30); // and once more
    keeper.onScroll();
    expect(topOf(m, 2)).toBe(-100);
    expect(m.scroller.scrollTop).toBe(440);

    // It is still the same remembered place: a later change is corrected too.
    vi.advanceTimersByTime(5000);
    m.heights[0] = 200;
    keeper.onResize();
    expect(topOf(m, 2)).toBe(-100);
    expect(m.scroller.scrollTop).toBe(500);
  });

  it("leaves the virtualizer's correction alone when it is the one that put the row back", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    // A row above grows by 80 and the virtualizer compensates first.
    m.heights[0] = 280;
    virtualizerScrollsBy(m, keeper, 80);
    expect(m.scroller.scrollTop).toBe(580);
    keeper.onResize(); // then the keeper hears of the size change: nothing left to do
    expect(m.scroller.scrollTop).toBe(580);
    expect(topOf(m, 2)).toBe(-100);
  });

  it("a scroll event that finds the list where the keeper put it is not a new place, however many moves it stands for", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    m.heights[0] = 140;
    keeper.onResize(); // 440
    keeper.onScroll();
    keeper.onScroll();
    keeper.onScroll();
    m.heights[1] = 140; // still holding row 2
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(380);
    expect(topOf(m, 2)).toBe(-100);
  });

  it("still takes the reader's scroll right after a correction as the new place", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    m.heights[0] = 140;
    keeper.onResize(); // 440
    keeper.onScroll();
    scrollTo(m, keeper, 300); // the reader moves
    m.heights[0] = 200;
    keeper.onResize(); // moving: not corrected
    expect(m.scroller.scrollTop).toBe(300);
    virtualizerScrollsBy(m, keeper, 60); // nor is a virtualizer scroll touched
    expect(m.scroller.scrollTop).toBe(360);
  });

  it("does not answer the virtualizer's scroll during a jump made by the app", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    markProgrammaticScroll(m.scroller, 1000);
    virtualizerScrollsBy(m, keeper, 300); // on its way to the target row
    expect(m.scroller.scrollTop).toBe(800);
  });

  it("does not answer the scroll that makes room for rows added above until it has settled", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    keeper.expectShift();
    m.padTop = 200; // the new rows, measured
    virtualizerScrollsBy(m, keeper, 120); // scrolled by their estimate only
    expect(m.scroller.scrollTop).toBe(620); // mid-shift: left alone
    keeper.onScroll();
    vi.advanceTimersByTime(60);
    expect(topOf(m, 2)).toBe(-100);
    expect(m.scroller.scrollTop).toBe(700);
  });

  describe("when rows are taken out at or above the reader's row", () => {
    const FIRST = 1_000;

    /** Six rows in the middle of a long list, with the virtualizer's indexes on them. */
    function drawn(): Model {
      const m = model([200, 200, 200, 200, 200, 200], 5_000);
      m.padBottom = 5_000;
      number(m, FIRST);
      return m;
    }

    function number(m: Model, from: number) {
      m.rows.forEach((row, i) => row.setAttribute("data-item-index", String(from + i)));
    }

    /** The virtualizer goes to where it thinks the row is, with `padTop` for the rows before those drawn. */
    function virtualizerJumps(m: Model, keeper: ViewportAnchor, scrollTop: number, padTop: number) {
      m.scroller.scrollTop = scrollTop;
      m.padTop = padTop;
      keeper.onVirtualizerScroll("scrollTo");
      keeper.onScroll();
    }

    it("says which rows the reader is on, unless they scroll or have the start in view", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      expect(keeper.readerRows()).toEqual({ index: FIRST + 2, last: FIRST + 5 });
      scrollTo(m, keeper, 5_520);
      expect(keeper.readerRows()).toBeNull();
      vi.advanceTimersByTime(SCROLL_SETTLE_MS + 20);
      expect(keeper.readerRows()).toEqual({ index: FIRST + 2, last: FIRST + 5 });

      const top = drawn();
      top.padTop = 0;
      expect(settled(top, 0).readerRows()).toBeNull();
    });

    it("holds the row on screen while the virtualizer measures its way there, then scrolls to it", () => {
      const m = drawn();
      const keeper = settled(m, 5_500); // row 2, 100px scrolled into
      expect(keeper.expectRemoval(FIRST + 2, FIRST - 8)).toBe(-100); // ten rows above are leaving
      number(m, FIRST - 10);

      virtualizerJumps(m, keeper, 3_300, 3_000);
      expect(topOf(m, 2)).toBe(-100);
      expect(m.scroller.scrollTop).toBe(3_300); // no scroll of the keeper's: the two would chase each other
      m.padTop = 3_180; // measured
      keeper.onResize();
      expect(topOf(m, 2)).toBe(-100);
      expect(m.scroller.scrollTop).toBe(3_300);

      vi.advanceTimersByTime(60);
      expect(topOf(m, 2)).toBe(-100);
      expect(m.scroller.scrollTop).toBe(3_680);
      expect(m.list.style.transform).toBe("");

      // Still the reader's place: what changes above it later is made up for.
      keeper.onScroll();
      vi.advanceTimersByTime(5_000);
      m.heights[0] = 260;
      keeper.onResize();
      expect(topOf(m, 2)).toBe(-100);
      expect(m.scroller.scrollTop).toBe(3_740);
    });

    it("finds the row again when the virtualizer took it off the page and drew it anew", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      keeper.expectRemoval(FIRST + 2, FIRST - 8);
      number(m, FIRST - 10);
      m.rows[2].remove();
      m.scroller.scrollTop = 3_300;
      keeper.onVirtualizerScroll("scrollTo"); // nothing to hold for now
      expect(m.list.style.transform).toBe("");

      const gone = m.rows[2];
      m.list.insertBefore(gone, m.rows[3]);
      m.redraw(2);
      m.padTop = 3_000;
      keeper.onResize();
      expect(topOf(m, 2)).toBe(-100);
      vi.advanceTimersByTime(60);
      expect(topOf(m, 2)).toBe(-100);
      expect(m.scroller.scrollTop).toBe(3_500);
    });

    it("holds the next row where it is when the reader's own row leaves", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      expect(keeper.expectRemoval(FIRST + 3, FIRST + 2)).toBe(100);
      m.heights[2] = 0;
      m.rows[2].remove();
      m.rows.forEach((row, i) => i > 2 && row.setAttribute("data-item-index", String(FIRST + i - 1)));
      virtualizerJumps(m, keeper, 5_250, 5_000);
      expect(topOf(m, 3)).toBe(100);
      vi.advanceTimersByTime(60);
      expect(topOf(m, 3)).toBe(100);
      expect(m.scroller.scrollTop).toBe(5_300);
    });

    it("brings the row that follows to the top when all the reader saw has left", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      expect(keeper.expectRemoval(null, FIRST + 12)).toBe(0);
      [0, 1, 2, 3, 4, 5].forEach((i) => m.redraw(i));
      number(m, FIRST + 10); // the rows after them are drawn instead
      virtualizerJumps(m, keeper, 5_437, 5_000);
      expect(topOf(m, 2)).toBe(0);
      vi.advanceTimersByTime(60);
      expect(topOf(m, 2)).toBe(0);
      expect(m.scroller.scrollTop).toBe(5_400);
    });

    it("lets go as soon as the reader scrolls, and nothing jumps", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      keeper.expectRemoval(FIRST + 2, FIRST + 1);
      number(m, FIRST - 1);
      virtualizerJumps(m, keeper, 5_250, 4_800);
      expect(topOf(m, 2)).toBe(-100);

      m.scroller.scrollTop += 40;
      keeper.onScroll();
      expect(m.list.style.transform).toBe("");
      expect(topOf(m, 2)).toBe(-140);
      keeper.onResize();
      vi.advanceTimersByTime(SHIFT_HOLD_MS + 60);
      expect(topOf(m, 2)).toBe(-140);
    });

    it("doesn't take the browser for the reader when the list got shorter than where it was scrolled to", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      keeper.expectRemoval(FIRST + 2, FIRST - 18);
      number(m, FIRST - 20);
      m.padTop = 1_000;
      m.padBottom = 0;
      m.scroller.scrollTop = 1_600; // the browser puts it at the end: 2,200px of rows, 600 on screen
      keeper.onScroll();
      expect(topOf(m, 2)).toBe(-100);
      vi.advanceTimersByTime(60);
      expect(topOf(m, 2)).toBe(-100);
      expect(m.scroller.scrollTop).toBe(1_500);
    });

    it("stops at the start of the list when there isn't that much left above the row", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      expect(keeper.expectRemoval(FIRST + 3, FIRST)).toBe(100);
      [0, 1, 2].forEach((i) => {
        m.heights[i] = 0;
        m.rows[i].remove();
      });
      m.rows.forEach((row, i) => i > 2 && row.setAttribute("data-item-index", String(FIRST + i - 3)));
      virtualizerJumps(m, keeper, 0, 0);
      expect(topOf(m, 3)).toBe(0);
      expect(m.list.style.transform).toBe("");
      vi.advanceTimersByTime(60);
      expect(m.scroller.scrollTop).toBe(0);
    });

    it("leaves a jump the app makes meanwhile alone", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      keeper.expectRemoval(FIRST + 2, FIRST + 1);
      number(m, FIRST - 1);
      virtualizerJumps(m, keeper, 5_250, 4_800);
      expect(m.list.style.transform).not.toBe("");

      markProgrammaticScroll(m.scroller, 1_000);
      virtualizerJumps(m, keeper, 9_000, 8_600);
      expect(m.list.style.transform).toBe("");
      vi.advanceTimersByTime(SHIFT_HOLD_MS + 60);
      expect(m.scroller.scrollTop).toBe(9_000);
    });

    it("holds the same row when more rows leave before the first ones are settled", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      keeper.expectRemoval(FIRST + 2, FIRST + 1);
      number(m, FIRST - 1);
      virtualizerJumps(m, keeper, 5_250, 4_800);

      expect(keeper.readerRows()).toEqual({ index: FIRST + 1, last: FIRST + 1 });
      expect(keeper.expectRemoval(FIRST + 1, FIRST - 3)).toBe(-100);
      number(m, FIRST - 5);
      m.scroller.scrollTop = 4_100;
      m.padTop = 4_000;
      keeper.onVirtualizerScroll("scrollTo"); // the list was moved already: that counts
      expect(topOf(m, 2)).toBe(-100);
      vi.advanceTimersByTime(60);
      expect(topOf(m, 2)).toBe(-100);
      expect(m.scroller.scrollTop).toBe(4_500);
    });

    it("hands over to a shift when rows arrive above before it is settled", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      keeper.expectRemoval(FIRST + 2, FIRST + 1);
      number(m, FIRST - 1);
      virtualizerJumps(m, keeper, 5_250, 4_800);
      keeper.expectShift();
      expect(m.list.style.transform).toBe("");
      expect(topOf(m, 2)).toBe(-100);
      m.padTop += 120; // the new rows
      m.scroller.scrollTop += 80; // as many px as the virtualizer guessed for them
      keeper.onVirtualizerScroll("scrollBy");
      keeper.onScroll();
      vi.advanceTimersByTime(60);
      expect(topOf(m, 2)).toBe(-100);
    });

    it("is over after a while even if the list never comes to rest", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      keeper.expectRemoval(FIRST + 2, FIRST + 1);
      number(m, FIRST - 1);
      virtualizerJumps(m, keeper, 5_250, 4_800);
      for (let ms = 0; ms <= SHIFT_HOLD_MS; ms += 30) {
        m.padTop += 5;
        keeper.onResize();
        expect(topOf(m, 2)).toBe(-100);
        vi.advanceTimersByTime(30);
      }
      expect(m.list.style.transform).toBe("");
      expect(topOf(m, 2)).toBe(-100);
    });

    it("leaves nothing behind when the list goes away", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      keeper.expectRemoval(FIRST + 2, FIRST + 1);
      number(m, FIRST - 1);
      virtualizerJumps(m, keeper, 5_250, 4_800);
      expect(m.list.style.transform).not.toBe("");
      keeper.dispose();
      expect(m.list.style.transform).toBe("");
      vi.advanceTimersByTime(SHIFT_HOLD_MS + 60);
      expect(m.scroller.scrollTop).toBe(5_250);
    });

    it("has nothing to hold for a reader who is scrolling", () => {
      const m = drawn();
      const keeper = settled(m, 5_500);
      scrollTo(m, keeper, 5_560);
      expect(keeper.expectRemoval(FIRST + 2, FIRST + 1)).toBe(0);
      virtualizerJumps(m, keeper, 5_250, 4_800);
      expect(m.list.style.transform).toBe("");
      expect(m.scroller.scrollTop).toBe(5_250);
    });
  });

  it("starts over when its row was unmounted, without jumping", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    m.rows[2].remove();
    m.heights[0] = 320;
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(500);
  });

  it("takes its first place without any scroll (a list opened deep by the app)", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    m.scroller.scrollTop = 500;
    const keeper = new ViewportAnchor({ scroller: m.scroller, list: m.list });
    vi.advanceTimersByTime(SCROLL_SETTLE_MS + 20);
    m.heights[0] = 260;
    keeper.onResize();
    expect(m.scroller.scrollTop).toBe(560);
  });

  it("does nothing after dispose", () => {
    const m = model([200, 200, 200, 200, 200, 200]);
    const keeper = settled(m, 500);
    keeper.dispose();
    m.heights[0] = 320;
    keeper.onResize();
    keeper.onScroll();
    expect(m.scroller.scrollTop).toBe(500);
  });
});
