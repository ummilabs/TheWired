import { useEffect, useMemo, useReducer } from "react";
import { useAppSelector } from "../../store/hooks";
import type { ChatMessageView } from "./chatSelectors";

/**
 * When this channel takes my next message (unix ms), or null when it does now.
 *
 * Slow mode counts from the last message the space's relay took from me. That
 * is the last one of mine on screen (also one from another device), or a later
 * moment the relay told us itself: it has the last word, and it remembers a
 * message I have deleted since.
 */
export function useSlowModeEnd(
  channelKey: string | null,
  /** Seconds between two messages; 0 when slow mode doesn't hold for me. */
  interval: number,
  messages: readonly ChatMessageView[],
  myPubkey: string | null,
): number | null {
  const told = useAppSelector((s) => (channelKey ? s.spacePosts.lastPostAt[channelKey] : undefined) ?? 0);

  let mine: ChatMessageView["event"] | undefined;
  for (let i = messages.length - 1; interval > 0 && !mine && i >= 0; i--) {
    if (messages[i].event.pubkey === myPubkey) mine = messages[i].event;
  }
  const sentAt = mine?.created_at;
  const mineId = mine?.id;
  const shown = useMemo(
    // Signed with whole seconds, so up to one before it was sent; and another
    // device's clock may be ahead of ours, so no later than we first saw it.
    () => (mineId && sentAt ? Math.min(sentAt + 1, Date.now() / 1000) : 0),
    [mineId, sentAt],
  );

  // What the relay said is exact; a newer message than that one isn't.
  const last = told >= (sentAt ?? 0) ? told : shown;
  const end = interval > 0 && last > 0 ? (last + interval) * 1000 : 0;
  const waiting = end > Date.now();

  // Look at the clock rather than set one long timer: that one is late after
  // the computer has slept.
  const [, look] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => {
      if (Date.now() >= end) look();
    }, 500);
    return () => clearInterval(t);
  }, [waiting, end]);

  return waiting ? end : null;
}
