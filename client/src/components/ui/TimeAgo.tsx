import { useTimeText } from "@/hooks/useRelativeTime";

/**
 * A time label that stays right while nothing else on screen changes. Only this
 * text re-renders, and only when it reads differently, so a long list of rows
 * can each have one. Never format an age while rendering: the row may not
 * render again. `format` reads the clock; define it outside the component.
 */
export function TimeAgo({ at, format }: { at: number; format: (at: number) => string }) {
  return <>{useTimeText(at, format)}</>;
}
