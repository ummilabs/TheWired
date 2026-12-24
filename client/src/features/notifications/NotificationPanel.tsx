import { useNavigate } from "react-router-dom";
import { Bell, X, CheckCheck, Trash2, MessageCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { TimeAgo } from "@/components/ui/TimeAgo";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import {
  removeNotification,
  markNotificationRead,
  markAllNotificationsRead,
  clearAllNotifications,
  type InAppNotification,
} from "@/store/slices/notificationSlice";
import { useInAppNotifications } from "./useNotifications";
import { navigateToNotification } from "./navigateToNotification";
import { followUser } from "@/lib/nostr/follow";
import { acceptFriendRequestAction } from "@/lib/nostr/friendRequest";
import { useProfile } from "@/features/profile/useProfile";
import { NOTIFICATION_ICONS, NOTIFICATION_COLORS } from "./notificationIcons";
import { describeNotification, leadActor, nameOrKey } from "./notificationText";

/**
 * What the bell opens: the header actions and the list. Its own chunk, loaded
 * by `NotificationBell` when the pointer or focus reaches the bell, so the
 * startup bundle carries only the button and its badge.
 */
export function NotificationPanel({ onClose }: { onClose: () => void }) {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const notifications = useInAppNotifications();

  const handleMarkAllRead = () => {
    dispatch(markAllNotificationsRead());
  };

  const handleClearAll = () => {
    dispatch(clearAllNotifications());
  };

  const handleClickNotification = (n: InAppNotification) => {
    if (!n.read) {
      dispatch(markNotificationRead(n.id));
    }
    navigateToNotification(n, navigate, dispatch, onClose);
  };

  const handleDismiss = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    dispatch(removeNotification(id));
  };

  // Show newest first; a zap-sent confirmation only lives in its toast.
  const sorted = notifications.filter((n) => !n.ephemeral).reverse();

  return (
    <>
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border px-4 py-2.5 bg-surface/80">
        <span className="text-xs font-semibold text-heading tracking-wide uppercase">Notifications</span>
        <div className="flex items-center gap-1">
          {notifications.length > 0 && (
            <>
              <button
                onClick={handleMarkAllRead}
                className="rounded-md p-1 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
                title="Mark all as read"
              >
                <CheckCheck size={13} />
              </button>
              <button
                onClick={handleClearAll}
                className="rounded-md p-1 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
                title="Clear all"
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* List */}
      <div className="flex-1 overflow-y-auto">
        {sorted.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-muted">
            <div className="rounded-full bg-surface p-3 mb-3">
              <Bell size={20} className="text-faint" />
            </div>
            <span className="text-xs font-medium text-soft">All clear</span>
            <span className="text-[11px] text-faint mt-0.5">No new notifications</span>
          </div>
        ) : (
          sorted.map((n) => (
            <NotificationRow
              key={n.id}
              notification={n}
              onClick={() => handleClickNotification(n)}
              onDismiss={(e) => handleDismiss(e, n.id)}
            />
          ))
        )}
      </div>
    </>
  );
}

function NotificationRow({
  notification,
  onClick,
  onDismiss,
}: {
  notification: InAppNotification;
  onClick: () => void;
  onDismiss: (e: React.MouseEvent) => void;
}) {
  const Icon = NOTIFICATION_ICONS[notification.type] ?? MessageCircle;
  const iconColor = NOTIFICATION_COLORS[notification.type] ?? "text-soft";
  const isRead = notification.read;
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

  const handleFollowBack = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (notification.actionTarget) {
      followUser(notification.actionTarget).catch((err) => {
        console.error("[NotificationBell] Follow-back failed:", err);
      });
    }
  };

  const handleAcceptFriend = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (notification.actionTarget) {
      acceptFriendRequestAction(notification.actionTarget);
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick(); } }}
      className={cn(
        "group flex w-full cursor-pointer items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-hover",
        !isRead && "bg-primary/[0.04]",
      )}
    >
      {/* Unread dot */}
      <div className="mt-1.5 flex shrink-0 items-center">
        <div
          className={cn(
            "h-1.5 w-1.5 rounded-full transition-opacity",
            isRead ? "opacity-0" : "bg-primary opacity-100",
          )}
        />
      </div>

      {/* Icon */}
      <Icon size={14} className={cn("mt-0.5 shrink-0", iconColor)} />

      {/* Content */}
      <div className="min-w-0 flex-1">
        <p className={cn("text-xs font-medium", isRead ? "text-soft" : "text-heading")}>
          {text.title}
        </p>
        {text.body && <p className="mt-0.5 text-[11px] text-muted line-clamp-2">{text.body}</p>}
        <div className="mt-1 flex items-center gap-2">
          <span className="text-[10px] text-faint"><TimeAgo at={notification.timestamp} format={formatTimeAgo} /></span>
          {showFollowBack && (
            <button
              onClick={handleFollowBack}
              className="rounded-md bg-primary/20 px-2 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/30 transition-colors"
            >
              Follow Back
            </button>
          )}
          {showAcceptFriend && (
            <button
              onClick={handleAcceptFriend}
              className="rounded-md bg-primary/20 px-2 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/30 transition-colors"
            >
              Accept
            </button>
          )}
        </div>
      </div>

      {/* Dismiss */}
      <button
        onClick={onDismiss}
        aria-label="Dismiss notification"
        className="shrink-0 rounded-md p-0.5 text-faint opacity-0 transition-all group-hover:opacity-100 hover:text-heading hover:bg-surface-hover"
      >
        <X size={12} />
      </button>
    </div>
  );
}

function formatTimeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
