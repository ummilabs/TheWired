import { api } from "./client";

/** What the server keeps to decide which push notifications to send. */
export interface ServerNotificationPreferences {
  enabled: boolean;
  mentions: boolean;
  dms: boolean;
  newFollowers: boolean;
  chatMessages: boolean;
  mutedSpaces: string[];
  replies: boolean;
  reactions: boolean;
  zaps: boolean;
  releases: boolean;
  friendRequests: boolean;
  musicUpdates: boolean;
  spaceModes: Record<string, "all" | "mentions" | "nothing">;
  /** People whose posts and releases are pushed (at most 500). */
  watchedPubkeys: string[];
}

/** Fetch the user's notification preferences from the backend. */
export async function getNotificationPreferences(): Promise<ServerNotificationPreferences> {
  const res = await api<ServerNotificationPreferences>("/notifications/preferences");
  return res.data;
}

/** Update some of the user's notification preferences on the backend; the
 *  fields left out keep their value. */
export async function updateNotificationPreferences(
  prefs: Partial<ServerNotificationPreferences>,
): Promise<void> {
  await api<{ success: boolean }>("/notifications/preferences", {
    method: "PUT",
    body: prefs,
  });
}
