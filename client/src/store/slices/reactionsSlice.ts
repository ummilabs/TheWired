import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import { reactionKey } from "@/features/emoji/customEmoji";
import { recordOf } from "../recordOf";

/** A reaction's reactor + content, keyed by its kind:7 event id. */
interface ReactionEntry {
  reactor: string;
  content: string;
  /** A custom emoji's image, from the reaction itself. */
  emojiUrl?: string;
}

interface ReactionsState {
  /** targetEventId → reactionEventId → {reactor, content}. Keyed by event id so
   *  re-delivery dedups and a user may hold multiple distinct reactions (chat
   *  multi-emoji). Replaces storing full kind:7 events in the entity adapter —
   *  ~70 bytes/reaction vs a full signed event, and the sorted adapter stays lean. */
  byTarget: Record<string, Record<string, ReactionEntry>>;
  /** reactionEventId → targetEventId, so a kind:5 deletion (which references the
   *  reaction by id) can find and remove it without us keeping the full event. */
  byEventId: Record<string, string>;
}

const initialState: ReactionsState = { byTarget: recordOf(), byEventId: {} };

export interface ReactionInput {
  targetEventId: string;
  reactor: string;
  content: string;
  eventId: string;
  /** From the event's NIP-30 tag; only for a `:shortcode:`. */
  emojiUrl?: string;
}

function applyReaction(state: ReactionsState, r: ReactionInput): void {
  let target = state.byTarget[r.targetEventId];
  if (!target) {
    target = {};
    state.byTarget[r.targetEventId] = target;
  }
  target[r.eventId] = {
    reactor: r.reactor,
    content: r.content || "+", // NIP-25: "" ⇒ "+"
    ...(r.emojiUrl ? { emojiUrl: r.emojiUrl } : {}),
  };
  state.byEventId[r.eventId] = r.targetEventId;
}

export const reactionsSlice = createSlice({
  name: "reactions",
  initialState,
  reducers: {
    addReaction(state, action: PayloadAction<ReactionInput>) {
      applyReaction(state, action.payload);
    },
    /** Batched variant used by the eventPipeline burst flush. */
    addReactions(state, action: PayloadAction<ReactionInput[]>) {
      for (const r of action.payload) applyReaction(state, r);
    },
    /** Remove a reaction referenced by its kind:7 event id (NIP-09 deletion).
     *  Only the original reactor may delete their own reaction. */
    removeReactionByEventId(
      state,
      action: PayloadAction<{ eventId: string; byPubkey: string }>,
    ) {
      const { eventId, byPubkey } = action.payload;
      const target = state.byEventId[eventId];
      if (target === undefined) return;
      const entry = state.byTarget[target]?.[eventId];
      if (!entry || entry.reactor !== byPubkey) return;
      delete state.byTarget[target][eventId];
      delete state.byEventId[eventId];
      if (Object.keys(state.byTarget[target]).length === 0) {
        delete state.byTarget[target];
      }
    },
  },
});

export const { addReaction, addReactions, removeReactionByEventId } =
  reactionsSlice.actions;

// --- Selectors (typed structurally to avoid a circular store import) ---
type WithReactions = { reactions: ReactionsState };

/** Total reactions on a target event (matches the legacy event-count semantics). */
export function selectReactionCount(state: WithReactions, targetId: string): number {
  const t = state.reactions.byTarget[targetId];
  return t ? Object.keys(t).length : 0;
}

/** The current user's reaction content on a target (one of them), else undefined.
 *  Used both for the "liked" flag and to know what the user reacted with. */
export function selectMyReaction(
  state: WithReactions,
  targetId: string,
  myPubkey: string | null,
): string | undefined {
  if (!myPubkey) return undefined;
  const t = state.reactions.byTarget[targetId];
  if (!t) return undefined;
  for (const id of Object.keys(t)) {
    if (t[id].reactor === myPubkey) return t[id].content;
  }
  return undefined;
}

/** Event ids of the current user's own kind:7 reactions on a target — the ids an
 *  un-react (kind:5) must reference. `content` narrows to one emoji (chat pill
 *  toggle); omitted, every own reaction on the target is returned (notes unlike). */
export function selectMyReactionEventIds(
  state: WithReactions,
  targetId: string,
  myPubkey: string | null,
  content?: string,
  emojiUrl?: string,
): string[] {
  if (!myPubkey) return [];
  const t = state.reactions.byTarget[targetId];
  if (!t) return [];
  const wanted = content === undefined ? undefined : reactionKey(content || "+", emojiUrl);
  const ids: string[] = [];
  for (const id of Object.keys(t)) {
    const entry = t[id];
    if (entry.reactor !== myPubkey) continue;
    if (wanted !== undefined && reactionKey(entry.content, entry.emojiUrl) !== wanted) continue;
    ids.push(id);
  }
  return ids;
}

/** Every known kind:7 event id on any of `targetIds`. An un-react is a kind:5
 *  that e-tags the *reaction* id (not the note), so engagement subscriptions
 *  union these with the note ids to catch retractions. */
export function selectReactionEventIdsFor(
  state: WithReactions,
  targetIds: readonly string[],
): string[] {
  const out: string[] = [];
  for (const targetId of targetIds) {
    const t = state.reactions.byTarget[targetId];
    if (t) out.push(...Object.keys(t));
  }
  return out;
}

export interface ReactionPill {
  content: string;
  /** A custom emoji's image, as the first of its reactions brought it. */
  emojiUrl?: string;
  count: number;
  /** True when `myPubkey` (if given) is among this emoji's reactors. */
  mine: boolean;
}

/** Group a target's reactions into emoji-pill counts. Pure helper so a component
 *  can subscribe to the (stable) map reference and memoize the grouping. */
export function aggregateReactions(
  map: Record<string, ReactionEntry> | undefined,
  myPubkey?: string | null,
): ReactionPill[] {
  if (!map) return [];
  const grouped = new Map<string, ReactionPill>();
  for (const { content, reactor, emojiUrl } of Object.values(map)) {
    const key = reactionKey(content, emojiUrl);
    let pill = grouped.get(key);
    if (!pill) grouped.set(key, (pill = { content, count: 0, mine: false, ...(emojiUrl ? { emojiUrl } : {}) }));
    pill.count += 1;
    if (myPubkey && reactor === myPubkey) pill.mine = true;
  }
  return [...grouped.values()];
}

export function selectReactionAggregate(
  state: WithReactions,
  targetId: string,
  myPubkey?: string | null,
): ReactionPill[] {
  return aggregateReactions(state.reactions.byTarget[targetId], myPubkey);
}
