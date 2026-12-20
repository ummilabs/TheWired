import { useEffect, useRef, useState, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { X, MessageCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { removeNotification, markNotificationRead, markNotificationToastShown, type InAppNotification } from "@/store/slices/notificationSlice";
import { useInAppNotifications } from "./useNotifications";
import { navigateToNotification } from "./navigateToNotification";
import { followUser } from "@/lib/nostr/follow";
import { acceptFriendRequestAction } from "@/lib/nostr/friendRequest";
import { useProfile } from "@/features/profile/useProfile";
import { NOTIFICATION_ICONS, NOTIFICATION_COLORS } from "./notificationIcons";
import { describeNotification, leadActor, nameOrKey } from "./notificationText";

const AUTO_DISMISS_MS = 5_000;
const MAX_VISIBLE = 5;

/** Do Not Disturb is on right now (it may have an end time). */
function dndActive(prefs: { dnd: boolean; dndUntil?: number }): boolean {
  return prefs.dnd && (!prefs.dndUntil || prefs.dndUntil > Date.now());
}

export function NotificationToastStack() {
  const notifications = useInAppNotifications();
  const prefs = useAppSelector((s) => s.notifications.preferences);
  const dispatch = useAppDispatch();
  // Ids whose toast is on screen. Driven by local state, not the Redux
  // filter, so marking a notification as toast-shown (for persistence)
  // doesn't immediately unmount it. What a toast says is read from Redux, so
  // a group that takes in another event updates its toast in place.
  const [displaying, setDisplaying] = useState<string[]>([]);
  // Seen per id and count: a group entry that folded in a new event toasts again.
  const seenRef = useRef<Set<string>>(new Set());

  // Pick up any notification that hasn't already surfaced as a toast.
  useEffect(() => {
    const dnd = dndActive(prefs);
    for (const n of notifications) {
      if (n.toastShown) continue;
      const seenKey = `${n.id}#${n.count ?? 1}`;
      if (seenRef.current.has(seenKey)) continue;
      seenRef.current.add(seenKey);
      // Persist so it won't re-fire on app restart.
      dispatch(markNotificationToastShown(n.id));
      // Caught up on silently, a quiet kind, or Do Not Disturb: the bell
      // lists it, nothing pops up. Feedback about the person's own action
      // exists only as a toast, so it goes.
      if (n.silent || n.quiet || dnd) {
        if (n.ephemeral) dispatch(removeNotification(n.id));
        continue;
      }
      setDisplaying((prev) => [...prev.filter((id) => id !== n.id), n.id]);
    }
  }, [notifications, prefs, dispatch]);

  const hideToast = useCallback((id: string) => {
    setDisplaying((prev) => prev.filter((d) => d !== id));
  }, []);

  // If a notification is removed from Redux (clear-all, dismiss on ephemeral),
  // drop the corresponding toast too.
  const visible = displaying
    .map((id) => notifications.find((n) => n.id === id))
    .filter((n): n is InAppNotification => !!n)
    .slice(-MAX_VISIBLE);

  if (visible.length === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 pointer-events-none">
      {visible.map((n) => (
        // Keyed by count too: a group's new event restarts its timer.
        <Toast key={`${n.id}#${n.count ?? 1}`} notification={n} onHideToast={hideToast} />
      ))}
    </div>
  );
}

function Toast({
  notification,
  onHideToast,
}: {
  notification: InAppNotification;
  onHideToast: (id: string) => void;
}) {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const Icon = NOTIFICATION_ICONS[notification.type] ?? MessageCircle;
  const iconColor = NOTIFICATION_COLORS[notification.type] ?? "text-soft";
  const actor = leadActor(notification);
  const { profile: actorProfile } = useProfile(actor ?? null);
  const text = describeNotification(
    notification,
    nameOrKey(actorProfile?.display_name || actorProfile?.name, actor),
  );
  const followList = useAppSelector((s) => s.identity.followList);
  const friendRequests = useAppSelector((s) => s.friendRequests.requests);

  const showFollowBack =
    notification.actionType === "follow_back" &&
    notification.actionTarget &&
    !followList.includes(notification.actionTarget);

  const showAcceptFriend =
    notification.actionType === "accept_friend" &&
    notification.actionTarget &&
    friendRequests.some(
      (r) =>
        r.pubkey === notification.actionTarget &&
        r.direction === "incoming" &&
        r.status === "pending",
    );

  // Notifications stay in Redux for the bell dropdown; the toast hides
  // itself locally. Feedback about the person's own action (ephemeral) and
  // a friend request's acceptance leave the list with their toast.
  const isPersistent =
    !notification.ephemeral &&
    // "Friend request accepted" is news for the moment, as before.
    !(notification.type === "friend_request" && !notification.actionType);

  // Actionable notifications (friend req, follow back) get an extended toast
  // so the user has time to act. DMs and others use the short timer.
  const isActionable =
    notification.actionType === "accept_friend" ||
    notification.actionType === "follow_back";

  useEffect(() => {
    const timeout = isActionable ? AUTO_DISMISS_MS * 3 : AUTO_DISMISS_MS;

    if (isPersistent) {
      // Hide toast visually but keep notification in Redux for the bell
      timerRef.current = setTimeout(() => {
        onHideToast(notification.id);
      }, timeout);
    } else {
      // Ephemeral — remove from Redux entirely
      timerRef.current = setTimeout(() => {
        dispatch(removeNotification(notification.id));
      }, timeout);
    }

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [dispatch, notification.id, isPersistent, isActionable, onHideToast]);

  const handleClick = () => {
    if (isPersistent) {
      // Hide toast, mark read in bell, but don't remove from Redux
      onHideToast(notification.id);
      dispatch(markNotificationRead(notification.id));
    } else {
      dispatch(removeNotification(notification.id));
    }
    navigateToNotification(notification, navigate, dispatch);
  };

  const handleDismiss = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isPersistent) {
      onHideToast(notification.id);
    } else {
      dispatch(removeNotification(notification.id));
    }
  };

  const handleFollowBack = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (notification.actionTarget) {
      followUser(notification.actionTarget).catch((err) => {
        console.error("[NotificationToast] Follow-back failed:", err);
      });
      // Acted on — safe to remove everywhere
      dispatch(removeNotification(notification.id));
    }
  };

  const handleAcceptFriend = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (notification.actionTarget) {
      acceptFriendRequestAction(notification.actionTarget);
      // Acted on — safe to remove everywhere
      dispatch(removeNotification(notification.id));
    }
  };

  return (
    <div
      onClick={handleClick}
      className="pointer-events-auto card-glass rounded-xl px-4 py-3 max-w-xs animate-slide-up cursor-pointer hover:bg-surface-hover transition-colors"
    >
      <div className="flex items-start gap-3">
        <Icon size={16} className={cn("mt-0.5 shrink-0", iconColor)} />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-heading">{text.title}</p>
          {text.body && <p className="mt-0.5 text-xs text-soft line-clamp-2">{text.body}</p>}
          {showFollowBack && (
            <button
              onClick={handleFollowBack}
              className="mt-1.5 rounded-md bg-primary/20 px-2 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/30 transition-colors"
            >
              Follow Back
            </button>
          )}
          {showAcceptFriend && (
            <button
              onClick={handleAcceptFriend}
              className="mt-1.5 rounded-md bg-primary/20 px-2 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/30 transition-colors"
            >
              Accept
            </button>
          )}
        </div>
        <button
          onClick={handleDismiss}
          aria-label="Dismiss notification"
          className="shrink-0 rounded-md p-0.5 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
