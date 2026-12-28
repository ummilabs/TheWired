import { useMemo } from "react";
import { createSelector } from "@reduxjs/toolkit";
import { shallowEqual } from "react-redux";
import type { NostrEvent } from "../types/nostr";
import type { RootState } from "./index";
import { useAppSelector } from "./hooks";

/**
 * `createSelector` options for a selector that builds an array: hand back the
 * previous array when the new one holds the same items. `state.events.entities`
 * gets a new reference with every event, so a list built from it would
 * otherwise re-render its component for events it does not contain.
 */
export const stableArray = { memoizeOptions: { resultEqualityCheck: shallowEqual } };

const EMPTY_IDS: readonly string[] = [];

/** A selector for the loaded events of an id list, in list order. Make one per
 *  component: the kept result is the last one, so two lists sharing a selector
 *  would replace each other's. */
export function makeSelectEventsByIds() {
  return createSelector(
    [(state: RootState) => state.events.entities, (_state: RootState, ids: readonly string[]) => ids],
    (entities, ids) => ids.map((id) => entities[id]).filter((e): e is NostrEvent => !!e),
    stableArray,
  );
}

/** A selector for the ids of all that is known to answer a note, directly or
 *  further down: every reply is filed under the note it answers. */
export function makeSelectAnswerIds(noteId: string) {
  return createSelector(
    [(state: RootState) => state.events.replies],
    (replies) => {
      const ids = new Set(replies[noteId]);
      // A set hands out what is added to it on the way, too.
      for (const id of ids) for (const answer of replies[id] ?? EMPTY_IDS) ids.add(answer);
      return [...ids];
    },
    stableArray,
  );
}

/**
 * The loaded events of an id list. The array changes only when one of those
 * events does, never because some other event arrived. Never select
 * `state.events.entities` (or `state.events`) in a component: use this.
 */
export function useEventsByIds(ids: readonly string[] = EMPTY_IDS): NostrEvent[] {
  const select = useMemo(makeSelectEventsByIds, []);
  return useAppSelector((state) => select(state, ids));
}
