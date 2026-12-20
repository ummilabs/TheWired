import { store } from "@/store";
import { mergeThreadSubs } from "@/store/slices/notificationSlice";
import { mergeFlooredStamps } from "@ishtarservices/core";
import {
  THREAD_SUBS_D_TAG,
  buildThreadSubsBody,
  foldThreadSubsRecord,
  parseThreadSubsRecord,
  pruneThreadSubs,
  sameStamps,
  type ThreadSubsKnown,
  type ThreadSubsRecord,
} from "./threadSubsRecord";
import { startRecordSync, type RecordAdapter } from "./selfRecordSync";

/**
 * Keeps the threads I follow in step with my other devices through the
 * `thewired:thread_subs` record. Copies and local edits merge per thread
 * (signed stamps), so any order of edits on any devices converges; the
 * engine (`selfRecordSync`) decides when publishing is safe.
 */

const adapter: RecordAdapter<ThreadSubsRecord, ThreadSubsKnown> = {
  dTag: THREAD_SUBS_D_TAG,
  parse: parseThreadSubsRecord,
  fold: foldThreadSubsRecord,
  apply: (known) => store.dispatch(mergeThreadSubs(known.stamps)),
  outgoing(known) {
    const { threadSubs, threadSubsFloor } = store.getState().notifications;
    const held = known?.stamps ?? { map: {}, floor: 0 };
    const merged = pruneThreadSubs(mergeFlooredStamps(held, { map: threadSubs, floor: threadSubsFloor }));
    // Nothing new here, and the copy relays keep has all of it.
    if (known ? sameStamps(merged, known.kept) : Object.keys(merged.map).length === 0) return null;
    const body = buildThreadSubsBody(known?.keptRaw ?? null, merged);
    return {
      body,
      next: (at: number): ThreadSubsKnown => ({ stamps: merged, kept: merged, keptRaw: body, keptAt: at }),
      // A pruned floor comes back here too.
      published: () => store.dispatch(mergeThreadSubs(merged)),
    };
  },
  select: (state) => state.notifications.threadSubs,
};

/** Start for the signed-in account. Returns the stop function. */
export function startThreadSubsSync(pubkey: string): () => void {
  return startRecordSync(pubkey, adapter);
}
