/**
 * Where the Feed's posts come from. A source says whose posts are asked for and
 * which relays are asked, and nothing else: in which order they are shown is a
 * separate question, and no source may answer it.
 *
 * A post says nothing about the app it was written in. So there is no source
 * for "posts made in this app": `wired` is what The Wired's own relay holds.
 */
export type FeedSourceId = "following" | "wired" | "everything";

export interface FeedSource {
  id: FeedSourceId;
  label: string;
  description: string;
  /** `follows`: the person and those they follow. `anyone`: no list of authors,
   *  whatever the relays answer with. */
  authors: "follows" | "anyone";
  /** `own`: the person's read relays. `app`: The Wired's relay alone. */
  relays: "own" | "app";
}

export const FEED_SOURCES: readonly FeedSource[] = [
  {
    id: "following",
    label: "Following",
    description: "People you follow, from all your relays",
    authors: "follows",
    relays: "own",
  },
  {
    id: "wired",
    label: "The Wired",
    description: "Everyone posting to The Wired's relay",
    authors: "anyone",
    relays: "app",
  },
  {
    id: "everything",
    label: "Everything",
    description: "Everyone on all your relays. Nobody filters it",
    authors: "anyone",
    relays: "own",
  },
];

export const DEFAULT_FEED_SOURCE: FeedSourceId = "following";

/** What was stored may come from another version of the app. */
export function isFeedSourceId(value: unknown): value is FeedSourceId {
  return FEED_SOURCES.some((s) => s.id === value);
}

export function feedSource(id: FeedSourceId): FeedSource {
  return FEED_SOURCES.find((s) => s.id === id) ?? FEED_SOURCES[0];
}
