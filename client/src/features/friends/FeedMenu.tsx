import { useCallback, useRef, useState } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";
import { PopoverMenu, PopoverMenuRadioItem } from "@/components/ui/PopoverMenu";

interface Choice<T extends string> {
  id: T;
  label: string;
  description?: string;
}

interface FeedMenuProps<T extends string> {
  /** What is chosen here: the name of the button and of its menu. */
  title: string;
  choices: readonly Choice<T>[];
  icons: Record<T, LucideIcon>;
  value: T;
  onChoose: (id: T) => void;
  hint?: string;
}

/** A button in the Feed's toolbar that says what is chosen, and a menu to
 *  choose something else. */
export function FeedMenu<T extends string>({ title, choices, icons, value, onChoose, hint }: FeedMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const Icon: LucideIcon = icons[value];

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
        title={title}
        className={`flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-semibold text-heading transition-colors duration-150 hover:bg-card ${
          open ? "bg-card" : ""
        }`}
      >
        <Icon size={14} className="text-soft" />
        {choices.find((c) => c.id === value)?.label}
        <ChevronDown size={14} className={`text-muted transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
      </button>
      <PopoverMenu open={open} onClose={close} position="below" align="start" anchorRef={buttonRef} label={title} hint={hint}>
        {choices.map(({ id, label, description }) => {
          const ItemIcon: LucideIcon = icons[id];
          return (
            <PopoverMenuRadioItem
              key={id}
              icon={<ItemIcon size={16} />}
              label={label}
              description={description}
              checked={id === value}
              onClick={() => {
                close();
                onChoose(id);
              }}
            />
          );
        })}
      </PopoverMenu>
    </>
  );
}
