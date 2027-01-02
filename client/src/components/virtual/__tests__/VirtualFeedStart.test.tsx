/**
 * What the list tells the virtualizer when it opens, and what it keeps of the
 * heights it hears back. The virtualizer is a stand-in (jsdom has no heights);
 * that the reader comes back to their place is checked in a real browser, in
 * e2e/virtual-feed.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { VirtualFeed, type VirtualFeedProps } from "../VirtualFeed";
import { peekItemHeight, rememberItemHeight, resetItemHeightsForTests } from "@/lib/virtual/itemHeights";

interface Given {
  defaultItemHeight?: number;
  heightEstimates?: number[];
  firstItemIndex: number;
  itemContent: (index: number, item: string) => ReactNode;
  itemsRendered: (rows: { size: number; data: string }[]) => void;
}

const { given } = vi.hoisted(() => ({ given: vi.fn<(props: unknown) => void>() }));

vi.mock("react-virtuoso", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Virtuoso: (props: Given) => {
    given(props);
    return <>{props.itemContent(props.firstItemIndex, "a")}</>;
  },
}));

beforeEach(() => {
  given.mockClear();
  resetItemHeightsForTests();
});

const itself = (item: string) => item;

/** Open a list of a, b and c, and return what the virtualizer was given. */
function open(props: Partial<VirtualFeedProps<string>> = {}): Given {
  render(
    <VirtualFeed
      items={["a", "b", "c"]}
      itemKey={itself}
      renderItem={itself}
      scrollParent={document.body}
      listKey="list"
      heightScope="start"
      estimatedItemHeight={200}
      gap={16}
      {...props}
    />,
  );
  return given.mock.calls[given.mock.calls.length - 1][0] as Given;
}

describe("the heights a list starts from", () => {
  it("are one guess for all while no row was ever measured", () => {
    expect(open()).toMatchObject({ defaultItemHeight: 216, heightEstimates: undefined });
  });

  it("are the measured ones, without a guess for all: that would count for every row", () => {
    rememberItemHeight("start", "c", 16_000);
    // The last entry is for rows that arrive later. They are not 16,000px high.
    expect(open()).toMatchObject({ defaultItemHeight: undefined, heightEstimates: [216, 216, 16_000, 216] });
  });
});

describe("the heights a list remembers", () => {
  it("are kept under its own scope", () => {
    open().itemsRendered([{ data: "a", size: 340 }]);
    expect(peekItemHeight("start", "a")).toBe(340);
    expect(peekItemHeight("other", "a")).toBeUndefined();
  });

  it("are measured: a row that has the guess was not", () => {
    rememberItemHeight("start", "a", 16_000);
    open().itemsRendered([{ data: "a", size: 216 }, { data: "b", size: 216 }]);
    expect(peekItemHeight("start", "a")).toBe(16_000);
    expect(peekItemHeight("start", "b")).toBeUndefined();
  });
});

describe("the entrance of the first rows", () => {
  const intro = (props: Partial<VirtualFeedProps<string>>) => {
    const renderItem = vi.fn((item: string, _index: number, _intro: boolean) => item);
    open({ renderItem, ...props });
    return renderItem.mock.calls[0][2];
  };

  it("plays when the list opens at the top", () => {
    expect(intro({})).toBe(true);
  });

  it("does not when it opens on the reader's place: it would move the row they are on", () => {
    expect(intro({ initialAnchor: { key: "b", offset: 30 } })).toBe(false);
  });
});
