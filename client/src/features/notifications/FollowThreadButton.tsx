import { Bell, BellRing } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { followedThreads, MAX_THREAD_SUBS, setThreadFollow } from "@/store/slices/notificationSlice";

/**
 * Follow a thread: a quiet notification for each new reply anywhere in it,
 * not only the replies addressed to me. Edits the list in Redux only; the
 * thread sync (lazy, started at sign-in) shares it with my other devices.
 */
export function FollowThreadButton({ rootId }: { rootId: string }) {
  const dispatch = useAppDispatch();
  const following = useAppSelector((s) => {
    const subs = s.notifications.threadSubs;
    return Object.prototype.hasOwnProperty.call(subs, rootId) && subs[rootId] > 0;
  });
  const full = useAppSelector((s) => followedThreads(s.notifications.threadSubs).length >= MAX_THREAD_SUBS);
  const disabled = !following && full;

  const label = following
    ? "Following: you get a notification for new replies in this thread. Click to stop."
    : disabled
      ? `You can follow at most ${MAX_THREAD_SUBS} threads`
      : "Follow: get a notification for new replies in this thread";

  const Icon = following ? BellRing : Bell;
  return (
    <button
      type="button"
      onClick={() => dispatch(setThreadFollow({ rootId, on: !following, at: Math.floor(Date.now() / 1000) }))}
      disabled={disabled}
      aria-pressed={following}
      title={label}
      className={cn(
        "flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        following ? "bg-primary/20 text-primary hover:bg-primary/30" : "bg-surface-hover text-heading hover:text-primary",
      )}
    >
      <Icon size={14} />
      {following ? "Following" : "Follow thread"}
    </button>
  );
}
