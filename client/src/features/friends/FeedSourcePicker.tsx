import { useCallback, useRef, useState } from "react";
import { ChevronDown, Globe, Radio, Users } from "lucide-react";
import { useAppSelector } from "@/store/hooks";
import { selectFeedSource } from "@/store/slices/feedPrefsSlice";
import { PopoverMenu, PopoverMenuRadioItem } from "@/components/ui/PopoverMenu";
import { FEED_SOURCES, feedSource, type FeedSourceId } from "./feedSources";
import { switchFeedSource } from "./switchFeedSource";

const ICONS: Record<FeedSourceId, typeof Users> = {
  following: Users,
  wired: Radio,
  everything: Globe,
};

/** Says which feed this is, and switches to another one. */
export function FeedSourcePicker() {
  const source = useAppSelector(selectFeedSource);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const Icon = ICONS[source];

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        // The menu closes on a press outside it. Without this, one on the button
        // would close it and the click would open it again.
        onMouseDown={(e) => open && e.nativeEvent.stopPropagation()}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Choose a feed"
        className={`flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-semibold text-heading transition-colors duration-150 hover:bg-card ${
          open ? "bg-card" : ""
        }`}
      >
        <Icon size={14} className="text-soft" />
        {feedSource(source).label}
        <ChevronDown size={14} className={`text-muted transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
      </button>
      <PopoverMenu open={open} onClose={close} position="below" align="start" anchorRef={buttonRef} label="Choose a feed">
        {FEED_SOURCES.map(({ id, label, description }) => {
          const ItemIcon = ICONS[id];
          return (
            <PopoverMenuRadioItem
              key={id}
              icon={<ItemIcon size={16} />}
              label={label}
              description={description}
              checked={id === source}
              onClick={() => {
                close();
                switchFeedSource(id);
              }}
            />
          );
        })}
      </PopoverMenu>
    </>
  );
}
