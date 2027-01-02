import { useEffect, type MouseEvent, type ReactNode } from "react";
import { EyeOff } from "lucide-react";
import { useAppSelector } from "@/store/hooks";
import { useAppSetting } from "@/features/settings/useAppSetting";
import { useRetainedState } from "@/hooks/useRetainedState";
import { contentWarningOf, warningLabel } from "@/lib/content/contentWarning";

interface ContentWarningProps {
  /** The event whose words and media are inside. */
  event: { id: string; tags: readonly string[][] };
  /** Shape of the cover: a line in a card (default), or a tile of a grid. */
  shape?: "line" | "square" | "tall";
  /**
   * Shown under the cover, not once revealed: who posted this, where the
   * children are what says it. Nothing else of the event.
   */
  whileCovered?: ReactNode;
  children: ReactNode;
}

/**
 * Covers an event tagged with a content warning (NIP-36), or found to need one
 * by the server (feedSlice), until the reader reveals it. Everything that shows
 * the event's text or media goes inside: while covered the children are not
 * mounted, so nothing in them is fetched, decoded or played. Work a parent does on the event's media (a preload)
 * belongs inside too.
 *
 * The choice is kept while the row is scrolled out of a virtual list.
 */
export function ContentWarning({ event, shape = "line", whileCovered, children }: ContentWarningProps) {
  const found = useAppSelector((s) => !!s.feed.sensitive[event.id]);
  const reason = contentWarningOf(event) ?? (found ? "" : null);
  if (reason === null) return <>{children}</>;
  return (
    <Cover id={event.id} reason={reason} shape={shape} whileCovered={whileCovered}>
      {children}
    </Cover>
  );
}

const COVERED = {
  line: "flex-wrap rounded-lg border border-border bg-surface px-3 py-2.5 text-xs",
  square: "aspect-square flex-col justify-center rounded-lg border border-border bg-surface p-3 text-center text-xs",
  tall: "aspect-[9/16] flex-col justify-center rounded-xl border border-border bg-surface p-3 text-center text-xs",
};

/** Covers on screen, so one event shown in several places opens as one. */
const mounted = new Set<(id: string, revealed: boolean) => void>();

function Cover({
  id,
  reason,
  shape,
  whileCovered,
  children,
}: {
  id: string;
  reason: string;
  shape: keyof typeof COVERED;
  whileCovered?: ReactNode;
  children: ReactNode;
}) {
  const alwaysShow = useAppSetting("alwaysShowSensitive");
  const [revealed, setRevealed] = useRetainedState(`content-warning:${id}`, false);
  useEffect(() => {
    const follow = (changed: string, value: boolean) => {
      if (changed === id) setRevealed(value);
    };
    mounted.add(follow);
    return () => void mounted.delete(follow);
  }, [id, setRevealed]);
  if (alwaysShow) return <>{children}</>;

  // The card around it may open something on click.
  const toggle = (e: MouseEvent) => {
    e.stopPropagation();
    mounted.forEach((follow) => follow(id, !revealed));
  };
  const bar = !revealed
    ? COVERED[shape]
    : shape === "line"
      ? "mb-1 text-[11px]"
      : "absolute inset-x-0 top-0 z-10 rounded-t-lg bg-background/80 px-2 py-1 text-[11px]";

  return (
    <div className="relative w-full">
      <div className={`flex items-center gap-2 text-soft ${bar}`}>
        <EyeOff size={revealed ? 12 : 16} className="shrink-0 text-muted" />
        <span dir="auto" className={revealed ? "min-w-0 truncate" : "min-w-0 wrap-anywhere"}>
          {warningLabel(reason)}
        </span>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={revealed}
          className={
            revealed
              ? "shrink-0 text-muted hover:text-heading hover:underline"
              : "shrink-0 rounded-md bg-surface-hover px-2.5 py-1 font-medium text-heading transition-colors hover:bg-border-light"
          }
        >
          {revealed ? "Hide" : "Show"}
        </button>
      </div>
      {revealed ? children : whileCovered}
    </div>
  );
}
