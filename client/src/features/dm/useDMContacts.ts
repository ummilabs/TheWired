import { useMutedBy } from "@/hooks/useMutedBy";
import { MUTED_LABEL } from "@/lib/content/muted";
import { useAppSelector } from "@/store/hooks";
import type { DMContact, DMMessage } from "@/store/slices/dmSlice";
import { asWritten } from "./dmUtils";

/** Returns DM contacts sorted by most recent message */
export function useDMContacts(): DMContact[] {
  return useAppSelector((s) => s.dm.contacts);
}

/** The message a conversation's preview quotes: its newest that is not deleted. */
function previewed(messages: readonly DMMessage[] = []): DMMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) if (!messages[i].isDeleted) return messages[i];
  return undefined;
}

/** The line under a conversation's name: its last message, unless that is muted. */
export function useLastMessagePreview(contact: DMContact): string {
  const last = useAppSelector((s) => previewed(s.dm.messages[contact.pubkey]));
  const mutedBy = useMutedBy(last && asWritten(last));
  return mutedBy ? MUTED_LABEL[mutedBy] : contact.lastMessagePreview;
}

/** Returns total unread DM count */
export function useDMUnreadCount(): number {
  return useAppSelector((s) =>
    s.dm.contacts.reduce((sum, c) => sum + c.unreadCount, 0),
  );
}
