import { useEffect } from "react";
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

/** "Save note" in a menu. `label` is what it says while the note is not saved. */
export function SaveMenuItem({ event, label, open }: { event: NostrEvent; label: string; open: boolean }) {
  const key = savableKey(event);
  return key && <MenuToggle key={key} savedKey={key} label={label} open={open} />;
}

function MenuToggle({ savedKey, label, open }: { savedKey: SavedKey; label: string; open: boolean }) {
  const { saved, isPublic, change, reason, toggle } = useSaveToggle(savedKey, open);
  useEffect(() => {
    if (open) peekSaved();
  }, [open]);

  const action = saved ? "Remove from saved" : label;
  const hint = isPublic
    ? "Saved publicly by another app"
    : saved
      ? "On your profile, under Saved"
      : "Only you can see it";
  return (
    <PopoverMenuItem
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
