/**
 * Posts that leave a feed above the reader: which row the virtualizer is sent
 * to, and at what distance from the top. The virtualizer is a stand-in that
 * draws every row, 100px each. What it makes of the request in a real browser
 * is checked in e2e/virtual-feed.spec.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { StrictMode, useState, type ComponentType, type ReactNode } from "react";
import { VirtualFeed } from "../VirtualFeed";
import { FIRST_ITEM_BASE } from "@/lib/virtual/prependShift";
import { SCROLL_SETTLE_MS } from "@/lib/virtual/viewportAnchor";

const { scrollToIndex } = vi.hoisted(() => ({ scrollToIndex: vi.fn() }));

vi.mock("react-virtuoso", async (importOriginal) => {
  const { forwardRef, useImperativeHandle } = await import("react");
  interface StandInProps {
    data: string[];
    firstItemIndex: number;
    context: unknown;
    components: { List: ComponentType<{ context: unknown; children: ReactNode }> };
    computeItemKey: (index: number, item: string) => string;
    itemContent: (index: number, item: string) => ReactNode;
  }
  return {
    ...(await importOriginal<object>()),
    Virtuoso: forwardRef<unknown, StandInProps>(function Virtuoso(props, ref) {
      useImperativeHandle(ref, () => ({ scrollToIndex }));
      const { data, firstItemIndex, context, components, computeItemKey, itemContent } = props;
      return (
        <components.List context={context}>
          {data.map((item, i) => (
            <div key={computeItemKey(firstItemIndex + i, item)} data-item-index={firstItemIndex + i}>
              {itemContent(firstItemIndex + i, item)}
            </div>
          ))}
        </components.List>
      );
    }),
  };
});

const ROW = 100;
const all = Array.from({ length: 20 }, (_, i) => `post-${i}`);
const without = (...gone: number[]) => all.filter((_, i) => !gone.includes(i));
const itself = (item: string) => item;

function Feed({ items }: { items: string[] }) {
  const [parent, setParent] = useState<HTMLDivElement | null>(null);
  return (
    <div ref={setParent} data-testid="scroller">
      <VirtualFeed
        items={items}
        itemKey={itself}
        renderItem={(item) => <p>{item}</p>}
        scrollParent={parent}
        listKey="list"
        heightScope="removal"
        estimatedItemHeight={ROW}
      />
    </div>
  );
}

const scroller = () => screen.getByTestId("scroller");
const indexOf = (post: string) =>
  Number(screen.getByText(post).closest("[data-item-index]")!.getAttribute("data-item-index"));

/** Scroll there and come to rest. The view is 400px high. */
function readAt(scrollTop: number) {
  act(() => {
    scroller().scrollTop = scrollTop;
    scroller().dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(SCROLL_SETTLE_MS + 20);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  scrollToIndex.mockReset();
  const box = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const view = this.closest("[data-testid=scroller]");
    if (!view || this === view) return box(0, 400);
    const row = this.closest("[data-item-index]");
    const rows = [...view.querySelectorAll("[data-item-index]")];
    return row ? box(rows.indexOf(row) * ROW - view.scrollTop, ROW) : box(-view.scrollTop, rows.length * ROW);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("VirtualFeed when posts above the reader leave", () => {
  it("goes to the post the reader is on, at the distance it had", () => {
    const { rerender } = render(<Feed items={all} />);
    readAt(950); // post-9, 50px scrolled into
    rerender(<Feed items={without(0, 3, 4, 15)} />);
    expect(scrollToIndex.mock.calls).toEqual([[{ index: 6, align: "start", offset: 50 }]]);
    // The index the rows are counted from stays. (The virtualizer would drop
    // a higher one as soon as it measures a row.)
    expect(indexOf("post-1")).toBe(FIRST_ITEM_BASE);
  });

  it("goes to the next post on screen when the reader's own one is among them", () => {
    const { rerender } = render(<Feed items={all} />);
    readAt(950);
    rerender(<Feed items={without(2, 9, 10)} />);
    // post-11 was 150px below the top.
    expect(scrollToIndex.mock.calls).toEqual([[{ index: 8, align: "start", offset: -150 }]]);
  });

  it("goes to the first post after them when they were all the reader saw", () => {
    const { rerender } = render(<Feed items={all} />);
    readAt(950);
    rerender(<Feed items={without(8, 9, 10, 11, 12, 13)} />);
    expect(scrollToIndex).toHaveBeenCalledTimes(1);
    const [{ index, align, offset }] = scrollToIndex.mock.calls[0];
    expect([index, align]).toEqual([8, "start"]);
    expect(offset).toBeCloseTo(0);
  });

  it("counts the posts that arrive in their place", () => {
    const { rerender } = render(<Feed items={all} />);
    readAt(950);
    rerender(<Feed items={["late-1", "late-2", "late-3", ...without(0, 1)]} />);
    expect(scrollToIndex.mock.calls).toEqual([[{ index: 10, align: "start", offset: 50 }]]);
    expect(indexOf("late-1")).toBe(FIRST_ITEM_BASE);
  });

  it("Strict Mode: goes there once", () => {
    const ui = (items: string[]) => (
      <StrictMode>
        <Feed items={items} />
      </StrictMode>
    );
    const { rerender } = render(ui(all));
    readAt(950);
    rerender(ui(without(0)));
    rerender(ui(without(0)));
    expect(scrollToIndex.mock.calls).toEqual([[{ index: 8, align: "start", offset: 50 }]]);
  });

  it("goes nowhere when they were further down, or the top of the list is in view", () => {
    const { rerender } = render(<Feed items={all} />);
    readAt(950);
    rerender(<Feed items={without(12, 17)} />);
    readAt(0);
    rerender(<Feed items={without(0, 1, 12, 17)} />);
    expect(scrollToIndex).not.toHaveBeenCalled();
    expect(indexOf("post-2")).toBe(FIRST_ITEM_BASE);
  });

  it("has the virtualizer look at once, instead of a frame later", () => {
    const { rerender } = render(<Feed items={all} />);
    readAt(950);
    const heard: string[] = [];
    scrollToIndex.mockImplementation(() => heard.push("sent there"));
    scroller().addEventListener("scroll", (e) =>
      heard.push((e as Event & { suppressFlushSync?: boolean }).suppressFlushSync ? "look now" : "a scroll"),
    );
    rerender(<Feed items={without(0)} />);
    expect(heard).toEqual(["sent there", "look now"]);
  });
});
