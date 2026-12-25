/**
 * One long VirtualFeed under a header, for the real-layout checks in
 * e2e/virtual-feed.spec.ts. Served by the Vite dev server at
 * /e2e/harness/virtualFeed.html; never bundled.
 *
 * The page's rows are whatever `window.feed.set` was last given.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { VirtualFeed } from "../../src/components/virtual/VirtualFeed";

export interface Post {
  id: string;
  author: string;
  height: number;
}

declare global {
  interface Window {
    feed: { set: (posts: Post[]) => void };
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
      data-card={card}
      style={{ height: post.height, border: "1px solid", boxSizing: "border-box" }}
    >
      {post.author} {post.id}
    </div>
  );
}

function Harness() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [posts, setPosts] = useState<Post[]>([]);
  window.feed = { set: (next) => flushSync(() => setPosts(next)) };
  return (
    <div ref={setScroller} data-testid="scroller" style={{ height: 600, width: 500, overflowY: "auto" }}>
      <div style={{ height: 80 }}>a composer</div>
      <VirtualFeed
        items={posts}
        itemKey={postId}
        renderItem={(post) => <Card post={post} />}
        scrollParent={scroller}
        listKey="harness"
        heightScope="harness"
        estimatedItemHeight={200}
        gap={16}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
