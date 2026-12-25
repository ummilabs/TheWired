import type { ReactNode } from "react";
import { useProfile } from "@/features/profile/useProfile";
import { nameInLabel } from "@/lib/content/linkLabel";
import { BULLET, type MessageBlock } from "@/lib/content/messageBlocks";
import type { ContentSegment } from "@/lib/content/parseContent";
import { AppLink } from "./AppLink";

export { parseMessageBlocks } from "@/lib/content/messageBlocks";

export interface MessageBlocksProps {
  /** The message's text, from `parseMessageBlocks`. */
  blocks: MessageBlock[];
  /** Draws every segment but a `link`: the caller's own inline renderer. */
  renderSegment: (segment: ContentSegment, key: number) => ReactNode;
}

type Render = MessageBlocksProps["renderSegment"];

/** The first and last block sit flush with the message's edges. */
const EDGES = "first:mt-0 last:mb-0";
const HEADING_SIZE = ["text-xl font-bold", "text-lg font-semibold", "text-base font-semibold"];
const INDENT = ["", "pl-4", "pl-8", "pl-12"];

/**
 * The text of a chat or DM message with its block-level markdown drawn:
 * headings, quotes, lists, rules and `[label](url)` links. Rendered inside
 * `RichContent`'s text container, in place of the plain run of segments.
 *
 * `RichContent` loads this chunk the first time a message has a block mark.
 */
export function MessageBlocks({ blocks, renderSegment }: MessageBlocksProps) {
  return (
    <>
      {blocks.map((block, i) => (
        <Block key={i} block={block} render={renderSegment} />
      ))}
    </>
  );
}

function Block({ block, render }: { block: MessageBlock; render: Render }) {
  switch (block.type) {
    case "heading":
      // Levels 4 to 6: a message's headings rank below the app's own.
      return (
        <div
          role="heading"
          aria-level={block.level + 3}
          className={`mt-3 mb-1 leading-snug text-heading ${HEADING_SIZE[block.level - 1]} ${EDGES}`}
        >
          <Items items={block.items} render={render} />
        </div>
      );
    case "quote":
      return (
        <blockquote className={`my-2 border-l-2 border-border pl-3 text-soft ${EDGES}`}>
          <Items items={block.items} render={render} />
        </blockquote>
      );
    case "list": {
      // Numbers share one column, as wide as the longest: "9." lines up with "10.".
      const numberWidth = Math.max(...block.rows.map((row) => (row.marker === BULLET ? 0 : row.marker.length)));
      return (
        <div role="list" className={`my-2 ${EDGES}`}>
          {block.rows.map((row, i) => (
            <div key={i} role="listitem" className={`flex gap-2 ${INDENT[row.depth]}`}>
              <span
                className="shrink-0 text-right tabular-nums text-muted"
                style={row.marker === BULLET ? undefined : { minWidth: `${numberWidth}ch` }}
              >
                {row.marker}
              </span>
              <div className="min-w-0 flex-1">
                <Items items={row.items} render={render} />
              </div>
            </div>
          ))}
        </div>
      );
    }
    case "rule":
      return <hr className={`my-3 border-border ${EDGES}`} />;
    default:
      return (
        <div>
          <Items items={block.items} render={render} />
        </div>
      );
  }
}

function Items({ items, render }: { items: ContentSegment[]; render: Render }) {
  return <>{items.map((item, i) => (item.type === "link" ? <MaskedLink key={i} link={item} render={render} /> : render(item, i)))}</>;
}

/**
 * A link that shows its label instead of its address. The label is the
 * sender's word for where it leads, so the host it really leads to is printed
 * next to it: the desktop app has no status bar to show it on hover.
 *
 * Both are `<bdi>`: a direction override character in the label, or anywhere
 * earlier in the line, would otherwise print the host back to front.
 */
function MaskedLink({ link, render }: { link: Extract<ContentSegment, { type: "link" }>; render: Render }) {
  const label = (
    <bdi>
      {link.label.map((item, i) =>
        item.type === "mention" ? <NameInLabel key={i} pubkey={item.pubkey} host={link.host} /> : render(item, i),
      )}
    </bdi>
  );
  // The platform's own pages open inside the app.
  if (link.path) {
    return (
      <AppLink url={link.url} path={link.path}>
        {label}
      </AppLink>
    );
  }
  return (
    <>
      <a
        href={link.url}
        title={link.url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary light:text-primary-soft hover:underline"
      >
        {label}
      </a>
      {" "}
      <bdi dir="ltr" className="text-xs text-muted">
        ({link.host})
      </bdi>
    </>
  );
}

/** A mention inside a link's label: the name only, since a click there follows
 *  the link. A name that reads as another site's address is not shown. */
function NameInLabel({ pubkey, host }: { pubkey: string; host: string }) {
  const { profile } = useProfile(pubkey);
  const name = profile?.display_name || profile?.name;
  return <>@{(name && nameInLabel(name, host)) || `${pubkey.slice(0, 8)}...`}</>;
}
