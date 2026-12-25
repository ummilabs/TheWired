import { useMemo } from "react";
import { createSelector } from "@reduxjs/toolkit";
import { selectMuteRules } from "@/lib/content/muted";
import type { RootState } from "@/store";
import { useAppSelector } from "@/store/hooks";
import { attentionOf, type Attention, type NotificationPreferences, type SpaceMute, type ChannelNotifMode, type SpaceNotifSettings } from "@/store/slices/notificationSlice";

/** Unread count for a specific space (aggregated across all channels) */
export function useSpaceUnread(spaceId: string | undefined): number {
  return useAppSelector((s) =>
    spaceId ? s.notifications.spaceUnread[spaceId] ?? 0 : 0,
  );
}

/** @mention count for a specific space */
export function useSpaceMentions(spaceId: string | undefined): number {
  return useAppSelector((s) =>
    spaceId ? s.notifications.spaceMentions[spaceId] ?? 0 : 0,
  );
}

/** Unread count for a specific channel (key = "spaceId:channelId") */
export function useChannelUnread(contextId: string | undefined): number {
  return useAppSelector((s) =>
    contextId ? s.notifications.channelUnread[contextId] ?? 0 : 0,
  );
}

/** @mention count for a specific channel */
export function useChannelMentions(contextId: string | undefined): number {
  return useAppSelector((s) =>
    contextId ? s.notifications.channelMentions[contextId] ?? 0 : 0,
  );
}

/** Whether a space is currently muted (checking expiry) */
export function useSpaceMuted(spaceId: string | undefined): boolean {
  const mute = useAppSelector((s) =>
    spaceId ? s.notifications.spaceMutes[spaceId] : undefined,
  );
  if (!mute?.muted) return false;
  if (mute.muteUntil && mute.muteUntil < Date.now()) return false;
  return true;
}

/** Full mute info for a space */
export function useSpaceMuteInfo(spaceId: string | undefined): SpaceMute | undefined {
  return useAppSelector((s) =>
    spaceId ? s.notifications.spaceMutes[spaceId] : undefined,
  );
}

/** Total unread count across all spaces */
export function useTotalUnread(): number {
  const spaceUnread = useAppSelector((s) => s.notifications.spaceUnread);
  return useMemo(
    () => Object.values(spaceUnread).reduce((sum, n) => sum + n, 0),
    [spaceUnread],
  );
}

/** Current notification preferences */
export function useNotificationPreferences(): NotificationPreferences {
  return useAppSelector((s) => s.notifications.preferences);
}

/** What the bell lists and counts. An account muted after its entries came in
 *  takes them along: a new one is not raised in the first place. An entry that
 *  has others in it stays. Its words and the note it opens are those of the
 *  newest: when that is the muted account, it shows no words and opens the note
 *  that all of them answered. */
const selectBell = createSelector(
  [(s: RootState) => s.notifications.notifications, (s: RootState) => selectMuteRules(s).accounts],
  (entries, muted) =>
    entries.flatMap((n) => {
      if (!muted.has(n.actorPubkey ?? "")) return n;
      const others = n.actors?.filter((a) => !muted.has(a)) ?? [];
      if (others.length === 0) return [];
      return { ...n, actorPubkey: others[0], actors: others, body: "", noteId: n.noteId && n.groupKey?.split(":")[1] };
    }),
);

/** In-app notification list */
export function useInAppNotifications() {
  return useAppSelector(selectBell);
}

/** Count of unread in-app notifications */
export function useUnreadNotificationCount(): number {
  const notifications = useAppSelector(selectBell);
  return useMemo(
    () => notifications.filter((n) => !n.read).length,
    [notifications],
  );
}

/** What wants attention: the count of loud unread notifications (DMs,
 *  mentions, replies…) and whether quiet ones (reactions, subscriptions) wait
 *  too. The bell and the app icon show the same thing. */
export function useAttention(): Attention {
  const notifications = useAppSelector(selectBell);
  return useMemo(() => attentionOf(notifications), [notifications]);
}

/** Per-channel notification mode (returns "default" if no override set) */
export function useChannelNotifMode(channelId: string | undefined): ChannelNotifMode {
  return useAppSelector((s) =>
    channelId ? s.notifications.channelNotifSettings[channelId] ?? "default" : "default",
  );
}

/** Per-space notification settings */
export function useSpaceNotifSettings(spaceId: string | undefined): SpaceNotifSettings | undefined {
  return useAppSelector((s) =>
    spaceId ? s.notifications.spaceNotifSettings[spaceId] : undefined,
  );
}

/** Whether a channel is effectively muted (channel muted OR space muted) */
export function useChannelMuted(channelId: string | undefined): boolean {
  const channelMode = useAppSelector((s) =>
    channelId ? s.notifications.channelNotifSettings[channelId] : undefined,
  );
  const spaceId = channelId?.split(":")[0];
  const spaceMuted = useSpaceMuted(spaceId);

  if (channelMode === "muted") return true;
  if (channelMode && channelMode !== "default") return false;
  return spaceMuted;
}
