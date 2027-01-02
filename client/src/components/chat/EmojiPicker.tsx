import { useEffect, useRef } from "react";
import { useOfferedEmoji } from "@/hooks/useCustomEmojis";
import { EmojiMart } from "./EmojiMart";

interface EmojiPickerProps {
  /** Current space ID for space-scoped custom emojis */
  spaceId?: string | null;
  onEmojiSelect: (emoji: EmojiSelectResult) => void;
  onClose: () => void;
}

export interface EmojiSelectResult {
  /** The native Unicode character (for standard emojis) */
  native?: string;
  /** Custom emoji shortcode (for NIP-30 emojis) */
  shortcode?: string;
  /** Custom emoji image URL */
  src?: string;
  /** Whether this is a custom emoji */
  isCustom: boolean;
}

const LAYOUT = { perLine: 8, emojiSize: 22, maxFrequentRows: 3 };

export function EmojiPicker({ spaceId, onEmojiSelect, onClose }: EmojiPickerProps) {
  const pickerRef = useRef<HTMLDivElement>(null);
  const groups = useOfferedEmoji(spaceId);

  // Close on Escape
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  // Close on click outside
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleClick);
    }, 100);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handleClick);
    };
  }, [onClose]);

  return (
    // Pure panel: positioning is the caller's job (AnchoredPopover or an
    // explicit wrapper). emoji-mart's panel is rigid (352x435), so when the
    // popover offers less room this root caps to it (CSS vars, full-size
    // fallback when standalone) and scrolls rather than getting clipped.
    <div
      ref={pickerRef}
      className="max-w-[var(--popover-max-w,352px)] max-h-[var(--popover-max-h,435px)] overflow-auto rounded-xl shadow-xl border border-border"
    >
      <EmojiMart
        groups={groups}
        onNative={(native) => onEmojiSelect({ native, isCustom: false })}
        onCustom={({ shortcode, url }) => onEmojiSelect({ shortcode, src: url, isCustom: true })}
        options={LAYOUT}
      />
    </div>
  );
}
