import { useEffect, type Ref, type RefObject } from "react";
import { Bookmark, Loader2 } from "lucide-react";
import { PopoverMenuItem } from "@/components/ui/PopoverMenu";
import { cn } from "@/lib/utils";
import { useAppSelector } from "@/store/hooks";
import { eventsSelectors } from "@/store/slices/eventsSlice";
import type { NostrEvent } from "@/types/nostr";
import { savableKey, type SavedKey } from "./savedList";
import { peekSaved } from "./savedStore";
import { useSaveToggle, type SaveToggle } from "./useSaveToggle";

/**
 * The controls that save a note or an article, for the menus and toolbars that
 * have one. Reached only through LazySaveControls.tsx: this file brings the
 * list and everything that reads and writes it.
 */

export function SaveIcon({ saved, change, size }: Pick<SaveToggle, "saved" | "change"> & { size: number }) {
  return change === undefined ? (
    <Bookmark size={size} className={cn("shrink-0", saved && "fill-current")} />
  ) : (
    <Loader2 size={size} className="shrink-0 animate-spin" />
  );
}

interface MenuItemProps {
  /** What it says while the note is not saved. */
  label: string;
  /** The menu is open. */
  open: boolean;
  /** Clicked already, while this file was loading. */
  clicked: RefObject<boolean>;
  /** Takes over the keyboard focus from what held its place. */
  inPlace?: Ref<HTMLButtonElement>;
}

/** "Save note" in a menu. */
export function SaveMenuItem({ event, ...rest }: MenuItemProps & { event: NostrEvent }) {
  const key = savableKey(event);
  return key && <MenuToggle key={key} savedKey={key} {...rest} />;
}

function MenuToggle({ savedKey, label, open, clicked, inPlace }: MenuItemProps & { savedKey: SavedKey }) {
  const { saved, isPublic, change, reason, toggle } = useSaveToggle(savedKey, open);
  useEffect(() => {
    if (open) peekSaved();
  }, [open]);
  useEffect(() => {
    // It said "Save note" then, so it never takes the note off.
    if (clicked.current && !saved) void toggle();
    clicked.current = false;
  }, []);

  const action = saved ? "Remove from saved" : label;
  const hint = isPublic
    ? "Saved publicly by another app"
    : saved
      ? "On your profile, under Saved"
      : "Only you can see it";
  return (
    <PopoverMenuItem
      ref={inPlace}
      icon={<SaveIcon saved={saved} change={change} size={14} />}
      label={
        <span className="text-left">
          {change === undefined ? action : change ? "Saving…" : "Removing…"}
          <span
            role={reason ? "alert" : undefined}
            className={cn("block max-w-52 text-xs", reason ? "text-red-400" : "text-muted")}
          >
            {reason ?? hint}
          </span>
        </span>
      }
      onClick={toggle}
    />
  );
}

/** "Save" in an article's toolbar. */
export function SaveButton({ eventId }: { eventId: string }) {
  const event = useAppSelector((s) => eventsSelectors.selectById(s.events, eventId));
  const isSignedIn = useAppSelector((s) => !!s.identity.pubkey);
  const key = event && isSignedIn ? savableKey(event) : null;
  return key && <ArticleToggle key={key} savedKey={key} />;
}

function ArticleToggle({ savedKey }: { savedKey: SavedKey }) {
  const { saved, change, reason, toggle } = useSaveToggle(savedKey, true);
  useEffect(peekSaved, []);

  return (
    <div className="ml-auto flex items-center gap-2">
      {reason && (
        <p role="alert" className="max-w-xs text-right text-xs text-red-400">
          {reason}
        </p>
      )}
      <button
        type="button"
        onClick={toggle}
        title={saved ? "Remove from saved" : "Save this article to read later. Only you can see it."}
        className="flex items-center gap-1.5 rounded-lg bg-surface-hover px-3 py-1.5 text-xs font-medium text-heading transition-colors hover:bg-surface-hover/80"
      >
        <SaveIcon saved={saved} change={change} size={13} />
        {change === undefined ? (saved ? "Saved" : "Save") : change ? "Saving…" : "Removing…"}
      </button>
    </div>
  );
}
