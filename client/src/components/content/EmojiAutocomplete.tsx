import { emojiSrc } from "@/features/emoji/customEmoji";
import { useOfferedEmoji } from "@/hooks/useCustomEmojis";
import { useAppSelector } from "@/store/hooks";
import type { CustomEmoji } from "@/types/emoji";
import { useListKeys } from "./useListKeys";

interface EmojiAutocompleteProps {
  query: string;
  onSelect: (shortcode: string, url: string) => void;
  onClose: () => void;
}

/** Autocomplete dropdown for :shortcode: custom emojis */
export function EmojiAutocomplete({ query, onSelect, onClose }: EmojiAutocompleteProps) {
  const groups = useOfferedEmoji(useAppSelector((s) => s.spaces.activeSpaceId));

  // Filter matching emojis
  const matches: CustomEmoji[] = [];
  const lowerQuery = query.toLowerCase();
  const seen = new Set<string>();
  for (const emoji of groups.flatMap((g) => g.emojis)) {
    if (matches.length >= 8) break;
    // A message has one picture per name: the first group's, the space's own.
    if (!emoji.shortcode.toLowerCase().includes(lowerQuery) || seen.has(emoji.shortcode)) continue;
    seen.add(emoji.shortcode);
    matches.push(emoji);
  }

  const pick = (emoji: CustomEmoji) => onSelect(emoji.shortcode, emoji.url);
  const { active, listRef } = useListKeys(query, matches.length, (i) => matches[i] && pick(matches[i]), onClose);

  if (matches.length === 0) return null;

  return (
    // Position-agnostic panel — the caller (AnchoredPopover) places it and may
    // cap its height via --popover-max-h; the list scrolls within that.
    <div
      ref={listRef}
      className="w-64 max-w-[var(--popover-max-w,16rem)] max-h-[var(--popover-max-h,12rem)] overflow-y-auto rounded-lg border border-border bg-panel shadow-lg"
    >
      {matches.map((emoji, i) => (
        <button
          key={emoji.shortcode}
          type="button"
          onClick={() => pick(emoji)}
          className={`flex w-full items-center gap-2.5 px-3 py-1.5 text-sm transition-colors ${
            i === active
              ? "bg-primary/10 text-heading"
              : "text-body hover:bg-surface-hover"
          }`}
        >
          <img
            src={emojiSrc(emoji.shortcode, emoji.url)}
            alt={`:${emoji.shortcode}:`}
            className="h-5 w-5 object-contain"
          />
          <span className="truncate">:{emoji.shortcode}:</span>
        </button>
      ))}
    </div>
  );
}
