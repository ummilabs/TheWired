import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { FileText } from "lucide-react";
import { isOwnBlobUrl, stripMediaGrant, withMediaGrant } from "@ishtarservices/core";
import { builtinEmoji } from "@/features/emoji/customEmoji";
import { ownBlossomOrigin } from "@/lib/api/blossom";
import { contentParser, type ContentSegment, type MediaHints, type MediaSource } from "@/lib/content/parseContent";
import { isMediaSegment, splitMessageSegments } from "@/lib/content/messageLayout";
import type { ExtractedMedia } from "@/lib/media/mediaUrlParser";
import { memo } from "react";
import { shallowEqual } from "react-redux";
import { kindFromMime, type MediaEventContext } from "@/lib/media/eventMedia";
import { peekProbedType, probeContentType } from "@/lib/media/mediaProbe";
import { ensureMediaGrant, useMediaGrant } from "@/lib/media/mediaGrant";
import { MentionLink } from "./MentionLink";
import { InlineMarkdown } from "./InlineMarkdown";
import { EmbedRenderer } from "./EmbedRenderer";
import { EmbeddedNote } from "./EmbeddedNote";
import { InviteCard } from "./InviteCard";
import { AppLink } from "./AppLink";
import { MusicLinkCard } from "./MusicLinkCard";
import { matchMusicEmbed } from "@/lib/content/musicEmbeds";
import { MusicEmbedShapeContext, type MusicEmbedShape } from "./musicEmbedContext";
import { EmbedSurfaceContext } from "./embedSurface";
import { MediaGallery, SmartImage, SmartVideo } from "../media";
import { InlineAudio } from "../media/InlineAudio";
import { ClickToLoad } from "../media/ClickToLoad";
import { useAppSetting } from "@/features/settings/useAppSetting";
import { ErrorBoundary, ItemBoundary } from "../ui/ErrorBoundary";

interface RichContentProps {
  content: string;
  /** NIP-30 emoji tags from the event: [["emoji", shortcode, url], ...] */
  emojiTags?: string[][];
  /**
   * The event the content belongs to (tags + author). Drives media handling:
   * imeta classification, the media-grant token for space events, and the
   * load-error fallbacks (docs/MEDIA_STORAGE.md §5).
   */
  event?: MediaEventContext;
  onMentionClick?: (pubkey: string, anchor: HTMLElement) => void;
  /**
   * Event ids already rendered elsewhere (e.g. a dedicated quote card) — skip
   * the inline embed for them so the same note isn't shown twice.
   */
  suppressEventIds?: string[];
  /** `poster`: chat and DMs draw a shared public track or project as its cover. */
  musicShape?: MusicEmbedShape;
  /**
   * `message` (chat and DMs): the text first, then its media as one gallery
   * (a grid for several images) and its cards (shared posts, link embeds)
   * below, all sized for chat. `flow` (default) renders everything in place.
   */
  layout?: "flow" | "message";
}

/**
 * Event content is the least trusted input the app renders, and every surface
 * (notes, chat, DMs, profiles) funnels it through here. The boundary keeps a
 * body that cannot be rendered from taking its card, row or page with it: the
 * author, timestamp and actions around it still draw.
 */
export const RichContent = memo(function RichContent(props: RichContentProps) {
  return (
    <ErrorBoundary
      variant="inline"
      scope="item"
      label="rich-content"
      noun="content"
      resetKeys={[props.content]}
    >
      <RichContentInner {...props} />
    </ErrorBoundary>
  );
}, sameContentProps);

/** Callers build `emojiTags` and `suppressEventIds` while rendering, so those
 *  two are compared by their items. */
function sameContentProps(a: RichContentProps, b: RichContentProps): boolean {
  return (
    shallowEqual(a.emojiTags, b.emojiTags) &&
    shallowEqual(a.suppressEventIds, b.suppressEventIds) &&
    shallowEqual({ ...a, emojiTags: 0, suppressEventIds: 0 }, { ...b, emojiTags: 0, suppressEventIds: 0 })
  );
}

function RichContentInner({
  content,
  emojiTags,
  event,
  onMentionClick,
  suppressEventIds,
  musicShape,
  layout = "flow",
}: RichContentProps) {
  // Re-parse when the media grant arrives so space media picks up its token.
  useMediaGrant();
  const parse = contentParser(emojiTags, event);

  const body =
    layout === "message" ? (
      <MessageBody
        content={content}
        parse={parse}
        onMentionClick={onMentionClick}
        suppressEventIds={suppressEventIds}
      />
    ) : (
      <div className="whitespace-pre-wrap wrap-break-word">
        {parse(content).map((seg, i) => (
          <RichSegment
            key={i}
            segment={seg}
            onMentionClick={onMentionClick}
            suppressEventIds={suppressEventIds}
          />
        ))}
      </div>
    );
  return musicShape ? (
    <MusicEmbedShapeContext.Provider value={musicShape}>{body}</MusicEmbedShapeContext.Provider>
  ) : (
    body
  );
}

/** A provider link drawn as a card (not inline text) in a message. */
function isMusicCardUrl(url: string): boolean {
  return !!matchMusicEmbed(url);
}

function toGalleryMedia(seg: Extract<ContentSegment, { type: "image" | "video" | "audio" }>): ExtractedMedia {
  return {
    url: seg.url,
    type: seg.type,
    matchText: seg.url,
    ...mediaSource(seg),
    ...(seg.type !== "audio" ? mediaHints(seg) : {}),
  };
}

/**
 * What block-level markdown looks like in a message: a line that starts as a
 * heading, quote, list row or rule, or the `](` of a link. A message with none
 * of these never loads the block renderer.
 */
const BLOCK_MARKS = /^ *(?:#{1,3} |> |[-*] |\d+\. |([-*_])\1\1)|\]\(/m;

type BlockRenderer = typeof import("./MessageBlocks");

let blockRenderer: BlockRenderer | undefined;
let blocksLoading = false;
const waitingForBlocks = new Set<() => void>();

/** Ask for the block renderer, and to be told when it is in. */
function requestBlocks(onLoad: () => void): () => void {
  waitingForBlocks.add(onLoad);
  if (!blockRenderer && !blocksLoading) {
    blocksLoading = true;
    import("./MessageBlocks").then(
      (mod) => {
        blockRenderer = mod;
        for (const notify of [...waitingForBlocks]) notify();
      },
      () => {
        blocksLoading = false;
      },
    );
  }
  return () => {
    waitingForBlocks.delete(onLoad);
  };
}

const requestNothing = () => () => {};

/**
 * The block renderer (`MessageBlocks`, a chunk of its own) once it is in.
 * Until then, and if it cannot be loaded, the caller draws the message with
 * inline marks only. A failed load is tried again by the next message, and
 * every message on screen is redrawn when it succeeds.
 */
function useBlockRenderer(wanted: boolean): BlockRenderer | undefined {
  const loaded = useSyncExternalStore(wanted ? requestBlocks : requestNothing, () => blockRenderer);
  return wanted ? loaded : undefined;
}

/** A message that is only custom emoji, and no more than a few: they are drawn
 *  big. */
function onlyEmoji(flow: readonly ContentSegment[]): boolean {
  const emoji = flow.filter((seg) => seg.type === "custom-emoji").length;
  return emoji > 0 && emoji <= 6 && flow.every((seg) => seg.type === "custom-emoji" || (seg.type === "text" && !seg.text.trim()));
}

/**
 * Chat / DM layout: text, then media, then cards — see `splitMessageSegments`.
 * Cards inside know they're in a message (`EmbedSurfaceContext`) and size
 * themselves for it.
 */
function MessageBody({
  content,
  parse,
  onMentionClick,
  suppressEventIds,
}: {
  content: string;
  parse: (content: string) => ContentSegment[];
  onMentionClick?: (pubkey: string, anchor: HTMLElement) => void;
  suppressEventIds?: string[];
}) {
  const renderer = useBlockRenderer(BLOCK_MARKS.test(content));
  const inline = (seg: ContentSegment, i: number) => (
    <RichSegment key={i} segment={seg} onMentionClick={onMentionClick} />
  );
  let text: ReactNode;
  let attachments: ContentSegment[];
  if (renderer) {
    const message = renderer.parseMessageBlocks(content, parse, isMusicCardUrl);
    attachments = message.attachments;
    if (message.blocks.length > 0) text = <renderer.MessageBlocks blocks={message.blocks} renderSegment={inline} />;
  } else {
    const message = splitMessageSegments(parse(content), isMusicCardUrl);
    attachments = message.attachments;
    if (message.flow.length > 0) {
      const big = onlyEmoji(message.flow);
      text = message.flow.map((seg, i) =>
        big && seg.type === "custom-emoji" ? <CustomEmoji key={i} shortcode={seg.shortcode} url={seg.url} big /> : inline(seg, i),
      );
    }
  }
  const media = attachments.filter(isMediaSegment).map(toGalleryMedia);
  const cards = attachments.filter((seg) => !isMediaSegment(seg));
  return (
    <EmbedSurfaceContext.Provider value="message">
      {text && <div className="whitespace-pre-wrap wrap-break-word">{text}</div>}
      {media.length > 0 && <MediaGallery media={media} density="chat" />}
      {cards.map((seg, i) => (
        <div key={i} className="max-w-full">
          <RichSegment segment={seg} suppressEventIds={suppressEventIds} chat />
        </div>
      ))}
    </EmbedSurfaceContext.Provider>
  );
}

/** Open a (possibly tokened) file URL while the link itself — what a
 *  right-click "copy link" copies — stays token-free. */
function openTokened(e: React.MouseEvent, url: string) {
  if (url === stripMediaGrant(url)) return;
  e.preventDefault();
  window.open(url, "_blank", "noopener,noreferrer");
}

/** The picture's address is the author's choice: with click-to-load it stays text. */
function CustomEmoji({ shortcode, url, big }: { shortcode: string; url: string; big?: boolean }) {
  const text = `:${shortcode}:`;
  const ours = builtinEmoji(shortcode, url);
  // One from the app itself asks no server for anything.
  if (!useAppSetting("autoLoadMedia") && !ours) return <>{text}</>;
  const image = (
    <img
      src={ours?.src ?? url}
      alt={text}
      title={text}
      className={`inline-block align-text-bottom object-contain ${big ? "h-11 w-11" : "h-5 w-5"}`}
      loading="lazy"
    />
  );
  if (!big || !ours?.motion) return image;
  // Plays once and rests on the still drawing. Less motion asked for: the still.
  return (
    <picture>
      <source srcSet={ours.motion} type="image/webp" media="(prefers-reduced-motion: no-preference)" />
      {image}
    </picture>
  );
}

function MediaSegment({
  kind,
  url,
  source,
  hints,
  chat,
}: {
  kind: "image" | "video" | "audio";
  url: string;
  source: MediaSource;
  hints?: MediaHints;
  chat?: boolean;
}) {
  if (chat && kind !== "audio") {
    return (
      <div className="mt-1.5">
        {kind === "image" ? (
          <SmartImage url={url} density="chat" dim={hints?.dim} {...source} />
        ) : (
          <SmartVideo url={url} density="chat" dim={hints?.dim} poster={hints?.poster} {...source} />
        )}
      </div>
    );
  }
  if (kind === "image") {
    return (
      <span className="mt-1 inline-block">
        <SmartImage url={url} density="inline" {...source} />
      </span>
    );
  }
  if (kind === "video") {
    return (
      <span className="mt-1 inline-block">
        <SmartVideo url={url} density="inline" {...source} />
      </span>
    );
  }
  return <InlineAudio src={url} className="mt-1 max-w-xs" />;
}

/**
 * An extensionless Blossom URL the event gave no type for: one cached HEAD
 * probe (carrying the grant when the URL has it) decides image / video /
 * audio; anything else stays a link.
 */
function ProbedBlob({
  url,
  source,
  hints,
  chat,
}: {
  url: string;
  source: MediaSource;
  hints?: MediaHints;
  chat?: boolean;
}) {
  const [type, setType] = useState<string | null | undefined>(() => peekProbedType(url));
  const gated = !!source.gated;
  useEffect(() => {
    let cancelled = false;
    const known = peekProbedType(url);
    if (known !== undefined) {
      setType(known);
      return;
    }
    void (async () => {
      // A members-only blob answers 404 without the grant: probe with it.
      let probeUrl = url;
      const own = ownBlossomOrigin();
      if (gated && isOwnBlobUrl(url, own) && !/[?&]tk=/.test(url)) {
        probeUrl = withMediaGrant(url, await ensureMediaGrant(), own);
      }
      const t = await probeContentType(probeUrl);
      if (!cancelled) setType(t);
    })();
    return () => {
      cancelled = true;
    };
  }, [url, gated]);

  if (type === undefined) {
    return chat ? (
      <span className="mt-1.5 block aspect-[4/3] w-80 max-w-full animate-pulse rounded-xl bg-surface" />
    ) : (
      <span className="mt-1 inline-block h-24 w-32 animate-pulse rounded-lg bg-surface align-bottom" />
    );
  }
  const kind = kindFromMime(type);
  if (kind === "image" || kind === "video" || kind === "audio") {
    return <MediaSegment kind={kind} url={url} source={source} hints={hints} chat={chat} />;
  }
  const href = stripMediaGrant(url);
  return (
    <a
      href={href}
      onClick={(e) => openTokened(e, url)}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary hover:underline break-all"
    >
      {href}
    </a>
  );
}

function mediaSource(segment: MediaSource): MediaSource {
  return { fallbacks: segment.fallbacks, author: segment.author, gated: segment.gated };
}

function mediaHints(segment: MediaHints): MediaHints {
  return {
    ...(segment.dim ? { dim: segment.dim } : {}),
    ...(segment.poster ? { poster: segment.poster } : {}),
  };
}

function RichSegment({
  segment,
  onMentionClick,
  suppressEventIds,
  chat,
}: {
  segment: ContentSegment;
  onMentionClick?: (pubkey: string, anchor: HTMLElement) => void;
  suppressEventIds?: string[];
  /** Lifted into a message's attachments: media at the chat size. */
  chat?: boolean;
}) {
  switch (segment.type) {
    case "text":
      return <InlineMarkdown text={segment.text} />;

    case "mention":
      return <MentionLink pubkey={segment.pubkey} onClick={onMentionClick} />;

    case "event-ref":
      // Already rendered as a dedicated quote card elsewhere — don't duplicate.
      if (suppressEventIds?.includes(segment.id)) return null;
      return (
        <ItemBoundary id={segment.id} label="embedded-note" noun="quoted note">
          <EmbeddedNote
            idRef={{
              id: segment.id,
              relays: segment.relays,
              author: segment.author,
              kind: segment.kind,
            }}
          />
        </ItemBoundary>
      );

    case "addr-ref":
      return (
        <ItemBoundary
          id={`${segment.kind}:${segment.pubkey}:${segment.identifier}`}
          label="embedded-note"
          noun="quoted note"
        >
          <EmbeddedNote
            addrRef={{
              kind: segment.kind,
              pubkey: segment.pubkey,
              identifier: segment.identifier,
              relays: segment.relays,
            }}
          />
        </ItemBoundary>
      );

    case "url": {
      // A music provider link without a player embed: a card, like soot.
      const music = matchMusicEmbed(segment.url);
      if (music) return <MusicLinkCard media={music} />;
      return (
        <a
          href={segment.url}
          // Set apart from the text around it: a direction override in front of
          // an address would print it back to front, as the name of another site.
          dir="ltr"
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:underline break-all"
        >
          {segment.url}
        </a>
      );
    }

    case "image":
    case "video":
      return (
        <MediaSegment
          kind={segment.type}
          url={segment.url}
          source={mediaSource(segment)}
          hints={mediaHints(segment)}
          chat={chat}
        />
      );

    case "audio":
      return <MediaSegment kind="audio" url={segment.url} source={mediaSource(segment)} chat={chat} />;

    case "blob":
      return (
        <ClickToLoad url={segment.url} also={[segment.poster, ...(segment.fallbacks ?? [])]} what="attachment">
          <ProbedBlob url={segment.url} source={mediaSource(segment)} hints={mediaHints(segment)} chat={chat} />
        </ClickToLoad>
      );

    case "file":
      return (
        <a
          href={stripMediaGrant(segment.url)}
          onClick={(e) => openTokened(e, segment.url)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 inline-flex items-center gap-2 rounded-lg border border-border-light bg-surface px-3 py-2 text-sm text-primary hover:bg-surface-hover transition-colors"
        >
          <FileText size={16} className="shrink-0 text-red-400/70" />
          <span className="truncate">{segment.filename}</span>
        </a>
      );

    case "invite":
      return <InviteCard code={segment.code} spaceId={segment.spaceId} />;

    case "app-link":
      return <AppLink url={segment.url} path={segment.path} />;

    case "embed":
      return <EmbedRenderer embed={segment.embed} />;

    case "custom-emoji":
      return <CustomEmoji shortcode={segment.shortcode} url={segment.url} />;

    case "hashtag":
      return <span className="text-primary/80 light:text-primary-soft font-medium">#{segment.value}</span>;

    default:
      return null;
  }
}
