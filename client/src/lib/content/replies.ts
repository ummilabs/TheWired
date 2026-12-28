import { directParentId } from "@ishtarservices/core";
import type { NostrEvent, NostrFilter } from "@/types/nostr";

/** The most accounts a note may tag and still be written to them. */
const CROWD = 20;

/**
 * Does the note tag a crowd? It is sent to be seen by everybody it names, and
 * an answer to it names them all again.
 */
export function tagsCrowd(event: NostrEvent): boolean {
  return new Set(event.tags.filter((t) => t[0] === "p").map((t) => t[1])).size > CROWD;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * What to ask relays for to list the replies to a note. An answer to one of
 * them names the root of the conversation, and need not name the note: in the
 * middle of a conversation, ask for what names its root as well. That root is
 * what the note says: a relay can refuse the whole request when it is no id.
 */
export function replyFilters(noteId: string, rootId: string | null, limit: number): NostrFilter[] {
  const ids = rootId && HEX64.test(rootId) ? [noteId, rootId] : [noteId];
  return ids.map((id) => ({ kinds: [1], "#e": [id], limit }));
}

export interface ReplyReader {
  me: string | null;
  /** Who wrote the note that is answered. */
  author: string | undefined;
  /** The people the reader follows, and in a space the ones it is about. */
  circle: ReadonlySet<string>;
  /** Show strangers as well: nobody is followed, or not known yet. */
  strangers: boolean;
}

/**
 * Which `replies` to show at once, and which to put behind a button: those of
 * people outside the reader's circle. A stranger's reply stays when it answers
 * the reader, or when somebody the reader knows answered it. `thread` is all
 * that is known of the conversation, where that is more than `replies`.
 */
export function foldReplies(
  replies: readonly NostrEvent[],
  { me, author, circle, strangers }: ReplyReader,
  thread = replies,
): { shown: NostrEvent[]; folded: NostrEvent[] } {
  const known = (e: NostrEvent) => e.pubkey === me || e.pubkey === author || circle.has(e.pubkey);
  const byId = new Map(thread.map((e) => [e.id, e]));
  const parentOf = (e: NostrEvent) => byId.get(directParentId(e) ?? "");

  const answered = new Set<string>();
  for (const e of thread) {
    if (!known(e)) continue;
    for (let p = parentOf(e); p && !answered.has(p.id); p = parentOf(p)) answered.add(p.id);
  }

  const shown: NostrEvent[] = [];
  const folded: NostrEvent[] = [];
  for (const e of replies) {
    const toMe = (parentOf(e)?.pubkey ?? author) === me;
    const show = known(e) || answered.has(e.id) || ((strangers || toMe) && !tagsCrowd(e));
    (show ? shown : folded).push(e);
  }
  return { shown, folded };
}
