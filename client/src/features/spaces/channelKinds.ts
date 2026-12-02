import { MessageSquare, Rss, Image, BookOpen, Music, Headphones, Video } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ChannelFeedMode, Space, SpaceChannelType } from "@/types/space";

/**
 * How each channel type is presented: one place, so the sidebar, the channel
 * header and the pickers agree.
 *
 * A space's channel list holds two different things. A **room** is somewhere
 * you post into, and what is posted belongs to the space (chat, voice, video).
 * A **feed** collects what people posted publicly, wherever they posted it
 * (notes, media, articles, music); it has no content of its own.
 */
export type ChannelGroup = "room" | "feed";

export interface ChannelKind {
  type: SpaceChannelType;
  group: ChannelGroup;
  /** Name of the type, as the pickers show it. */
  name: string;
  /** Its name in a read-only space, whose feeds come from chosen accounts. */
  sourcedName?: string;
  /** Rooms: what happens here. Feeds: what is collected ("Public posts"). */
  holds: string;
  icon: LucideIcon;
  /** Label a new space's channel of this type starts with. */
  defaultLabel: string;
}

const KINDS: Record<SpaceChannelType, ChannelKind> = {
  chat: {
    type: "chat",
    group: "room",
    name: "Chat",
    holds: "Messages between people in this space",
    icon: MessageSquare,
    defaultLabel: "#chat",
  },
  voice: {
    type: "voice",
    group: "room",
    name: "Voice",
    holds: "Talk live with people in this space",
    icon: Headphones,
    defaultLabel: "#voice",
  },
  video: {
    type: "video",
    group: "room",
    name: "Video",
    holds: "Talk live on camera with people in this space",
    icon: Video,
    defaultLabel: "#video",
  },
  notes: {
    type: "notes",
    group: "feed",
    name: "Member feed",
    sourcedName: "Posts",
    holds: "Public posts",
    icon: Rss,
    defaultLabel: "#member-feed",
  },
  media: {
    type: "media",
    group: "feed",
    name: "Media",
    holds: "Public photos and videos",
    icon: Image,
    defaultLabel: "#media",
  },
  articles: {
    type: "articles",
    group: "feed",
    name: "Articles",
    holds: "Articles",
    icon: BookOpen,
    defaultLabel: "#articles",
  },
  music: {
    type: "music",
    group: "feed",
    name: "Music",
    holds: "Public tracks and albums",
    icon: Music,
    defaultLabel: "#music",
  },
};

/** Rooms first, then feeds: the order the pickers list them in. */
export const CHANNEL_KINDS: readonly ChannelKind[] = [
  KINDS.chat,
  KINDS.voice,
  KINDS.video,
  KINDS.notes,
  KINDS.media,
  KINDS.articles,
  KINDS.music,
];

/** A type this build does not know (a newer client made it) is shown as chat. */
export function channelKind(type: string): ChannelKind {
  return Object.prototype.hasOwnProperty.call(KINDS, type) ? KINDS[type as SpaceChannelType] : KINDS.chat;
}

export function isFeedChannel(type: string): boolean {
  return channelKind(type).group === "feed";
}

interface KindContext {
  /** A read-only space: its feeds come from chosen accounts, not from members. */
  sourced?: boolean;
  feedMode?: ChannelFeedMode;
}

/** Name of a channel's type: "Chat", "Member feed", "Music". */
export function channelKindName(type: string, ctx: KindContext = {}): string {
  const kind = channelKind(type);
  return (ctx.sourced && kind.sourcedName) || kind.name;
}

/** The type as a short label next to a channel's name: "Chat", "Member feed", "Media feed". */
export function channelKindLabel(type: string, ctx: KindContext = {}): string {
  const name = channelKindName(type, ctx);
  if (channelKind(type).group === "room" || /feed$/i.test(name)) return name;
  return `${name} feed`;
}

/** One line on what the channel holds, with no space named: for pickers and tooltips. */
export function channelKindSummary(type: string, ctx: KindContext = {}): string {
  const kind = channelKind(type);
  if (kind.group === "room") return kind.holds;
  if (kind.type === "music" && ctx.feedMode === "curated") return "Tracks shared to this channel";
  return `${kind.holds} from ${ctx.sourced ? "this space's feed sources" : "people in this space"}`;
}

/** The same line for a channel's own header, naming the space it belongs to. */
export function describeChannel(
  channel: { type: string; feedMode?: ChannelFeedMode },
  space: Pick<Space, "name" | "mode">,
): string {
  const kind = channelKind(channel.type);
  if (kind.group === "room") return `in ${space.name}`;
  if (kind.type === "music" && channel.feedMode === "curated") return `Tracks shared to this channel in ${space.name}`;
  return space.mode === "read"
    ? `${kind.holds} from ${space.name}'s feed sources`
    : `${kind.holds} from people in ${space.name}`;
}

/**
 * A channel's name as shown. Labels are stored as `#name` for every type; the
 * `#` is shown only on chat, so it means "a room you type into" and nothing else.
 */
export function channelDisplayName(channel: { type: string; label: string }): string {
  if (channelKind(channel.type).type === "chat") return channel.label;
  return channel.label.replace(/^#+/, "") || channel.label;
}
