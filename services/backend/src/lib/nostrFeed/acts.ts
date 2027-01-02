/**
 * What an event does to a note: who liked, reposted, answered, zapped or
 * reported which one. Pure. The signature is the caller's business, and so is
 * the one inside a zap receipt (`inner`).
 */
import { parseZapClaim, type SignedRequest } from "../ranking/zapClaim.js";
import { type FeedEvent, isHexId, isRestricted } from "./event.js";

export type ActName = "reaction" | "repost" | "comment" | "zap" | "report";

export interface Act {
  act: ActName;
  /** The notes it is about, two at most. */
  posts: string[];
  /** Who did it. Not the author of a zap receipt, who is a wallet service. */
  pubkey: string;
  /** A signed event inside this one that says who did it. */
  inner?: SignedRequest;
}

export const NOTE = 1;
export const REPORT = 1984;
export const ACT_KINDS: readonly number[] = [6, 7, 16, 1111, REPORT, 9735];
export const DELETION = 5;
export const VANISH = 62;

/** NIP-25: "-" is a dislike. The others say the same with a picture. */
const DISLIKES = new Set(["-", "👎", "🤮", "💩", "🖕"]);

/** NIP-56. "other" and "profanity" are too often a quarrel. */
const SERIOUS_REPORTS = new Set(["spam", "nudity", "malware", "illegal", "impersonation"]);

const eventRefs = (e: FeedEvent) => e.tags.filter((t) => t[0] === "e" && isHexId(t[1]));

/** Answers another note? Then it is part of that conversation and not a post. */
export const isReply = (e: FeedEvent): boolean => e.tags.some((t) => t[0] === "e" && t[3] !== "mention");

/** The note this one quotes (NIP-18), or null. */
export function quoted(e: FeedEvent): string | null {
  const ref = e.tags.find((t) => t[0] === "q" && isHexId(t[1]))?.[1];
  return ref ?? null;
}

function repliedTo(e: FeedEvent): string[] {
  const refs = eventRefs(e).filter((t) => t[3] !== "mention");
  if (refs.length === 0) return [];
  const marked = (name: string) => refs.find((t) => t[3] === name)?.[1];
  const parent = marked("reply") ?? marked("root") ?? refs[refs.length - 1][1];
  const root = marked("root") ?? refs[0][1];
  return [...new Set([parent, root])];
}

/** Null when it does nothing to a note that could count. */
export function readAct(e: FeedEvent): Act | null {
  const one = (act: ActName, posts: (string | undefined)[], more: Partial<Act> = {}): Act | null => {
    const ids = [...new Set(posts.filter(isHexId))].slice(0, 2);
    return ids.length > 0 ? { act, posts: ids, pubkey: e.pubkey, ...more } : null;
  };
  switch (e.kind) {
    case NOTE: {
      if (isRestricted(e.tags)) return null;
      if (isReply(e)) return one("comment", repliedTo(e));
      // A quote passes the note on, like a repost with a word of one's own.
      return one("repost", [quoted(e) ?? undefined]);
    }
    case 6:
    case 16:
      return one("repost", [eventRefs(e).at(-1)?.[1]]);
    case 7:
      return DISLIKES.has(e.content.trim()) ? null : one("reaction", [eventRefs(e).at(-1)?.[1]]);
    case 1111:
      return one("comment", [e.tags.find((t) => t[0] === "E")?.[1], eventRefs(e)[0]?.[1]]);
    case REPORT: {
      const ref = e.tags.find((t) => t[0] === "e" && isHexId(t[1]));
      return ref && SERIOUS_REPORTS.has(ref[2] ?? "") ? one("report", [ref[1]]) : null;
    }
    case 9735: {
      // Who zapped is signed. That they paid is not: anybody can write a
      // receipt around a request of their own. So the amount is left out.
      const claim = parseZapClaim(e.tags);
      if (!claim) return null;
      return one("zap", [claim.ref], { pubkey: claim.request.pubkey, inner: claim.request });
    }
    default:
      return null;
  }
}

/** The events a deletion (NIP-09) names, all of them: how many fit is a matter
 *  of LIMITS.frame. Whether they are the same person's is for the store to
 *  check. */
export const deletedIds = (e: FeedEvent): string[] => [...new Set(eventRefs(e).map((t) => t[1]))];

/** A request to vanish (NIP-62) from every relay. One that names relays is
 *  about those, and ours is not named by people who never used it. */
export const asksToVanish = (e: FeedEvent): boolean =>
  e.kind === VANISH && e.tags.some((t) => t[0] === "relay" && t[1]?.toUpperCase() === "ALL_RELAYS");
