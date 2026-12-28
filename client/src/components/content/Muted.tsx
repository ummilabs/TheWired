import type { ReactNode } from "react";
import { BlockedMessage } from "@/components/ui/BlockedMessage";
import { useMutedBy } from "@/hooks/useMutedBy";
import { useUnblock } from "@/hooks/useUnblock";
import { MUTED_LABEL, type Written } from "@/lib/content/muted";

interface MutedProps {
  /** What somebody wrote. */
  event: Written;
  /** What is shown of it, where that is not its content (an edited message). */
  text?: string;
  /** Shape of the line that stands in for it. */
  variant?: "chat" | "note" | "reply";
  /** For that line only: the space the children keep around themselves. */
  className?: string;
  children: ReactNode;
}

/**
 * Puts a line in the place of what the person's mute list hides, with "Show".
 * Everything about the event goes inside: while it is hidden the children are
 * not mounted, so nothing of it is fetched.
 *
 * For conversations (chat, threads, quotes, a profile). A feed leaves the
 * event out instead: `withoutMuted` in the space selectors.
 */
export function Muted({ event, text, variant = "note", className, children }: MutedProps) {
  const by = useMutedBy(event, text);
  const unblock = useUnblock(event.pubkey);
  if (!by) return <>{children}</>;
  return (
    <BlockedMessage
      variant={variant}
      label={MUTED_LABEL[by]}
      stateKey={`muted:${event.id}`}
      className={className}
      onUnblock={by === "account" ? unblock : undefined}
    >
      {children}
    </BlockedMessage>
  );
}
