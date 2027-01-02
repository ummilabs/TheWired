import { useState, useCallback, useRef, useEffect, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { SmilePlus } from "lucide-react";
import { useAppSelector } from "@/store/hooks";
import { BUILTIN_GROUP, useOfferedEmoji } from "@/hooks/useCustomEmojis";
import { BUILTIN_EMOJI, emojiSrc, emojiTag } from "@/features/emoji/customEmoji";
import { toggleReaction } from "@/features/reactions/reactionToggle";
import type { CustomEmoji } from "@/types/emoji";
import { EmojiMart } from "./EmojiMart";

const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🔥", "🎉", "👀"];

/** From the built-in pack, next to them. */
const QUICK_CATS = ["soot_lurk", "soot_headphones"].flatMap((c) => BUILTIN_EMOJI.filter((e) => e.shortcode === c));

/** Approximate heights for positioning before first paint */
const COMPACT_HEIGHT = 48;
const FULL_HEIGHT = 490;
const PICKER_WIDTH = 360;

interface ReactionPickerProps {
  targetEventId: string;
  targetPubkey: string;
  targetKind: number;
  /** Ref to the button that triggered this picker — used for positioning */
  anchorRef: React.RefObject<HTMLButtonElement | HTMLDivElement | null>;
  onClose: () => void;
  /**
   * Select-only mode: instead of publishing a kind:7 the picker hands the chosen
   * emoji to the caller (DM reactions travel as NIP-17 rumors, not kind:7). A DM
   * keeps a reaction's name and no address, so of the custom emoji only the
   * built-in ones are offered.
   */
  onSelect?: (emoji: string) => void;
  /** The reaction didn't go through, and why. */
  onError?: (reason: string) => void;
}

/** A DM reaction can carry only these. */
const DM_GROUPS = [BUILTIN_GROUP];

const LAYOUT = { perLine: 9, emojiSize: 28, emojiButtonSize: 36, maxFrequentRows: 2, navPosition: "bottom" };

export function ReactionPicker({
  targetEventId,
  targetPubkey,
  targetKind,
  anchorRef,
  onClose,
  onSelect,
  onError,
}: ReactionPickerProps) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const spaceId = useAppSelector((s) => s.spaces.activeSpaceId);
  // Chat reactions are h-tagged with the active space and published to its
  // relay set; note reactions follow the space's read/write mode. Selected as
  // one object so the picker re-renders only when the active space changes.
  const activeSpace = useAppSelector((s) =>
    s.spaces.activeSpaceId ? s.spaces.list.find((sp) => sp.id === s.spaces.activeSpaceId) : undefined,
  );
  const offered = useOfferedEmoji(spaceId);
  const groups = onSelect ? DM_GROUPS : offered;

  const [showFull, setShowFull] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<React.CSSProperties>({ opacity: 0 });

  // ── Positioning: fixed via portal, smart above/below ──

  const reposition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;

    const rect = anchor.getBoundingClientRect();
    const picker = pickerRef.current;
    const ph = picker?.offsetHeight ?? (showFull ? FULL_HEIGHT : COMPACT_HEIGHT);
    const pw = picker?.offsetWidth ?? PICKER_WIDTH;
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const gap = 6;

    // Horizontal: right-align with anchor, clamp to viewport
    let left = rect.right - pw;
    if (left < 8) left = 8;
    if (left + pw > vw - 8) left = vw - pw - 8;

    // Vertical: prefer above the trigger, fall back to below
    let top: number;
    if (rect.top >= ph + gap) {
      // Enough space above
      top = rect.top - ph - gap;
    } else if (vh - rect.bottom >= ph + gap) {
      // Enough space below
      top = rect.bottom + gap;
    } else {
      // Not enough either way — anchor to whichever side has more room,
      // and constrain height via max-height on the picker
      if (rect.top > vh - rect.bottom) {
        top = Math.max(8, rect.top - ph - gap);
      } else {
        top = rect.bottom + gap;
      }
    }
    if (top < 8) top = 8;

    setPos({ top, left, opacity: 1 });
  }, [anchorRef, showFull]);

  // Position before paint (after render / size changes)
  useLayoutEffect(() => {
    reposition();
  }, [reposition]);

  // ── Close on click outside ──
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleClick);
    }, 50);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handleClick);
    };
  }, [onClose]);

  // ── Close on Escape ──
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  // ── Close on scroll OUTSIDE the picker (chat scroll, page scroll, etc.)
  //    but NOT when scrolling the emoji grid inside the picker ──
  useEffect(() => {
    const handleScroll = (e: Event) => {
      if (pickerRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    window.addEventListener("scroll", handleScroll, true);
    return () => window.removeEventListener("scroll", handleScroll, true);
  }, [onClose]);

  // ── Reaction handlers ──

  const react = useCallback(
    async (content: string, emojiTag?: string[]) => {
      if (onSelect) {
        onSelect(content);
        onClose();
        return;
      }
      if (!pubkey) return;
      onClose();
      try {
        // Same emoji you already set → un-react (kind:5); otherwise kind:7.
        await toggleReaction({
          myPubkey: pubkey,
          target: { eventId: targetEventId, pubkey: targetPubkey, kind: targetKind },
          content,
          emojiTag,
          space: activeSpace,
        });
      } catch (err) {
        console.error("[reactions] toggle failed", err);
        onError?.(err instanceof Error ? err.message : "Couldn't add that reaction.");
      }
    },
    [pubkey, targetEventId, targetPubkey, targetKind, onClose, onSelect, onError, activeSpace],
  );

  const handleUnicodeReaction = useCallback(
    (emoji: string) => react(emoji),
    [react],
  );

  const handleCustomReaction = useCallback(
    (emoji: CustomEmoji) => react(`:${emoji.shortcode}:`, emojiTag(emoji)),
    [react],
  );

  // Two of the space's own (or else the person's) behind the built-in cats.
  const quickCustom = [...QUICK_CATS, ...(groups.find((g) => g.id !== BUILTIN_GROUP.id)?.emojis.slice(0, 2) ?? [])];

  // ── Render via portal to escape scroll container clipping ──

  return createPortal(
    <div
      ref={pickerRef}
      className="fixed z-[9999] rounded-xl border border-border bg-panel shadow-2xl shadow-black/50"
      style={pos}
    >
      {/* Full emoji-mart picker */}
      {showFull && (
        <div className="rounded-t-xl overflow-hidden">
          <EmojiMart groups={groups} onNative={handleUnicodeReaction} onCustom={handleCustomReaction} options={LAYOUT} />
        </div>
      )}

      {/* Quick reactions bar */}
      <div className={`flex items-center gap-0.5 p-1.5 ${showFull ? "border-t border-border" : ""}`}>
        {QUICK_REACTIONS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            onClick={() => handleUnicodeReaction(emoji)}
            className="rounded-md p-1.5 text-base hover:bg-surface-hover transition-colors hover:scale-110 active:scale-95"
            title={emoji}
          >
            {emoji}
          </button>
        ))}

        {!showFull && quickCustom.map((emoji) => (
          <button
            key={emoji.url}
            type="button"
            onClick={() => handleCustomReaction(emoji)}
            className="rounded-md p-1 hover:bg-surface-hover transition-colors hover:scale-110 active:scale-95"
            title={emoji.label ?? `:${emoji.shortcode}:`}
          >
            <img
              src={emojiSrc(emoji.shortcode, emoji.url)}
              alt={`:${emoji.shortcode}:`}
              className="h-5 w-5 object-contain"
            />
          </button>
        ))}

        <button
          type="button"
          onClick={() => setShowFull((prev) => !prev)}
          className={`rounded-md p-1.5 transition-colors ${
            showFull
              ? "bg-primary/15 text-primary"
              : "text-muted hover:bg-surface-hover hover:text-heading"
          }`}
          title={showFull ? "Hide emoji picker" : "Browse all emojis"}
        >
          <SmilePlus size={16} />
        </button>
      </div>
    </div>,
    document.body,
  );
}
