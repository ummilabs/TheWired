/**
 * One long VirtualFeed under a header, for the real-layout checks in
 * e2e/virtual-feed.spec.ts. Served by the Vite dev server at
 * /e2e/harness/virtualFeed.html; never bundled.
 *
 * The page's rows are whatever `window.feed.set` was last given. Under another
 * list name it is another feed in the same scroller, each with its own place.
 */
import { useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { VirtualFeed, type VirtualFeedHandle } from "../../src/components/virtual/VirtualFeed";
import { readFeedScroll, writeFeedScroll } from "../../src/hooks/feedScrollMemory";
import { useAnchoredScrollRestore } from "../../src/hooks/useAnchoredScrollRestore";

export interface Post {
  id: string;
  author: string;
  height: number;
}

declare global {
  interface Window {
    feed: { set: (posts: Post[], list?: string) => void };
  }
}

const postId = (post: Post) => post.id;

let cards = 0;

/** `data-card` changes when the card was taken off the page and drawn anew. */
function Card({ post }: { post: Post }) {
  const [card] = useState(() => ++cards);
  return (
    <div
      data-post={post.id}
      data-feed-anchor={post.id}
      data-card={card}
      style={{ height: post.height, border: "1px solid", boxSizing: "border-box" }}
    >
      {post.author} {post.id}
    </div>
  );
}

function Harness() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [{ posts, list }, setShown] = useState<{ posts: Post[]; list: string }>({ posts: [], list: "harness" });
  window.feed = { set: (posts, list = "harness") => flushSync(() => setShown({ posts, list })) };
  // As in NotesFeed.
  const feed = useRef<VirtualFeedHandle>(null);
  const { containerRef } = useAnchoredScrollRestore({
    key: list,
    read: () => readFeedScroll(list),
    write: (place) => writeFeedScroll(list, place),
    cardAttr: "data-feed-anchor",
    scrollToAnchor: (id, offset) => feed.current?.scrollToKey(id, offset) ?? false,
  });
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef(node);
      setScroller(node);
    },
    [containerRef],
  );
  const place = readFeedScroll(list);
  return (
    <div ref={attach} data-testid="scroller" style={{ height: 600, width: 500, overflowY: "auto" }}>
      <div style={{ height: 80 }}>a composer</div>
      <VirtualFeed
        items={posts}
        itemKey={postId}
        renderItem={(post) => <Card post={post} />}
        scrollParent={scroller}
        listKey={list}
        handleRef={feed}
        initialAnchor={place?.anchorId ? { key: place.anchorId, offset: place.anchorOffset ?? 0 } : null}
        heightScope="harness"
        estimatedItemHeight={200}
        gap={16}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
