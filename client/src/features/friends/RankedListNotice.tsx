import { formatAge } from "@/features/discover/ranking";
import { useAppSelector } from "@/store/hooks";
import type { RankedList } from "@/store/slices/feedSlice";
import { feedOrder } from "./feedOrders";

/** Under the toolbar, when the list that the server made is not a fresh one, or
 *  the one they chose is not there. */
export function RankedListNotice({ list }: { list: RankedList | undefined }) {
  const missing = useAppSelector(({ feed, feedPrefs }) =>
    feedPrefs.source === "everything" && feed.rankedMissing === feedPrefs.order ? feedPrefs.order : null,
  );
  const text = missing ? `"${feedOrder(missing).label}" isn't available right now. This is Live.` : oldText(list);
  if (!text) return null;
  return (
    <p role="status" className="border-b border-border px-5 py-1.5 text-xs text-muted">
      {text}
    </p>
  );
}

function oldText(list: RankedList | undefined): string | null {
  if (!list || !(list.stale || list.refreshFailed)) return null;
  const age = list.builtAt > 0 ? `This list is ${formatAge(list.builtAt)} old.` : "This list is an older one.";
  return list.refreshFailed ? `Couldn't get a new list. ${age}` : age;
}
