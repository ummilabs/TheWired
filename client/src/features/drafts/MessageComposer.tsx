import {
  lazy,
  Suspense,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { Send, Paperclip, Check, Smile, BarChart3 } from "lucide-react";
import { npubEncode } from "nostr-tools/nip19";
import { Button } from "@/components/ui/Button";
import { MentionAutocomplete } from "@/components/content/MentionAutocomplete";
import { EmojiAutocomplete } from "@/components/content/EmojiAutocomplete";
import { AnchoredPopover } from "@/components/ui/AnchoredPopover";
import { FormattingToolbar } from "@/components/content/FormattingToolbar";
import { AttachmentPreview } from "@/components/chat/AttachmentPreview";
import { GifPreview } from "@/components/chat/GifPreview";
import { useAutoResize } from "@/hooks/useAutoResize";
import { useMarkdownShortcuts } from "@/hooks/useMarkdownShortcuts";
import { usePlaybackBarSpacing } from "@/hooks/usePlaybackBarSpacing";
import { registerGifShare } from "@/lib/api/gif";
import type { UploadedAttachment } from "@/hooks/useFileUpload";
import type { GifItem } from "@/types/emoji";
import { useComposer, type MessageDraft } from "./messageDrafts";

const LazyGifPicker = lazy(() =>
  import("@/components/chat/GifPicker").then((m) => ({ default: m.GifPicker })),
);
const LazyEmojiPicker = lazy(() =>
  import("@/components/chat/EmojiPicker").then((m) => ({ default: m.EmojiPicker })),
);
const LazyPollComposer = lazy(() =>
  import("@/features/polls/PollComposer").then((m) => ({ default: m.PollComposer })),
);

/** What space chat and DMs pass on as they get it. */
export interface ComposerBoxProps {
  /** Where the message goes: what is typed here is kept under it. */
  conversation: string;
  disabled?: boolean;
  /** File upload state/handlers from parent */
  attachments: UploadedAttachment[];
  onRemoveAttachment: (id: string) => void;
  /** Retry a failed attachment upload. */
  onRetryAttachment?: (id: string) => void;
  onClearAttachments: () => void;
  onOpenFilePicker: () => void;
  onAddFiles: (files: FileList | File[]) => void;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onFileInputChange: (e: ChangeEvent<HTMLInputElement>) => void;
  isUploading: boolean;
  hasAttachments: boolean;
  onEditCancel?: () => void;
  /** Fired while the user types (throttled upstream): typing indicator. */
  onTyping?: () => void;
  /** When provided, shows the poll button (NIP-88) next to the GIF/emoji pickers */
  onCreatePoll?: (draft: import("../polls/PollComposer").PollDraft) => void;
  /** Current space ID for space-scoped custom emojis */
  spaceId?: string | null;
  /** Permission flags: when false, the corresponding UI element is hidden */
  canAttachFiles?: boolean;
  canEmbedLinks?: boolean;
}

export interface OutgoingMessage {
  /** People mentioned in it are written as `nostr:npub…`. */
  text: string;
  mentionPubkeys: string[];
  /** NIP-30 tags of the custom emojis in the text. */
  emojiTags?: string[][];
  files: UploadedAttachment[];
  gif: GifItem | null;
}

/** One text with the addresses that go below it, each on its own line. */
export const withLinks = (text: string, links: { url: string }[]) =>
  [text, ...links.map((l) => l.url)].filter(Boolean).join("\n");

interface MessageComposerProps extends ComposerBoxProps {
  /** Rejects when the message did not go out: it then comes back here. */
  onSend: (message: OutgoingMessage) => Promise<void>;
  /** Whom `@` offers first */
  scopedPubkeys?: string[];
  /** The message being edited (one object per edit), and what the edit starts from */
  editing?: object | null;
  editedText?: string;
  onEditSubmit: (text: string) => void;
}

/** `@name` and `:shortcode` (2+ characters) right before the cursor, at the
 *  start of the text or after a space. */
const MENTION = /(^|\s)@(\w*)$/;
const EMOJI = /(^|\s):([a-zA-Z0-9_]{2,})$/;

/** The box a message is written in, for space chat (`ChatInput`) and DMs
 *  (`DMInput`), which say how it is sent. */
export function MessageComposer({
  conversation,
  onSend,
  onTyping,
  onCreatePoll,
  disabled,
  scopedPubkeys,
  spaceId,
  attachments,
  onRemoveAttachment,
  onRetryAttachment,
  onClearAttachments,
  onOpenFilePicker,
  onAddFiles,
  fileInputRef,
  onFileInputChange,
  isUploading,
  hasAttachments,
  editing,
  editedText,
  onEditSubmit,
  onEditCancel,
  canAttachFiles = true,
  canEmbedLinks = true,
}: MessageComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { draft, changeDraft, value, setValue, handOver } = useComposer(conversation, editing, editedText, textareaRef);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [emojiQuery, setEmojiQuery] = useState<string | null>(null);
  const [picker, setPicker] = useState<"gif" | "poll" | "emoji" | null>(null);
  const gifBtnRef = useRef<HTMLButtonElement>(null);
  const pollBtnRef = useRef<HTMLButtonElement>(null);
  const emojiBtnRef = useRef<HTMLButtonElement>(null);
  useAutoResize(textareaRef, value, 150);
  useMarkdownShortcuts({ textareaRef, value, setValue });
  const { inputMarginClass } = usePlaybackBarSpacing();

  const updateAutocompleteState = (text: string, cursor: number) => {
    const before = text.slice(0, cursor);
    setMentionQuery(before.match(MENTION)?.[2] ?? null);
    setEmojiQuery(before.match(EMOJI)?.[2] ?? null);
  };

  /** Put `token` at the cursor, in place of what is being completed there. */
  const insert = (token: string, used: Partial<MessageDraft>, completes?: RegExp) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const cursor = textarea.selectionStart;
    let before = value.slice(0, cursor);
    if (completes) {
      const match = before.match(completes);
      if (!match) return;
      before = before.slice(0, match.index! + match[1].length);
    }
    before += token;
    setValue(before + value.slice(cursor), used);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(before.length, before.length);
    });
  };

  const usedEmoji = (shortcode: string, url: string) => ({ emojis: new Map(draft.emojis).set(shortcode, url) });

  const handleGifSelect = (gif: GifItem) => {
    changeDraft({ gif });
    setPicker(null);

    // Register share for API TOS compliance
    registerGifShare(gif.id).catch(() => {});

    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    let text = value.trim();

    if (editing) {
      if (text) onEditSubmit(text);
      return;
    }

    const files = attachments.filter((a) => a.status === "done" && a.result);
    if ((!text && files.length === 0 && !draft.gif) || disabled || isUploading) return;

    const mentionPubkeys: string[] = [];
    for (const [displayName, pubkey] of draft.mentions) {
      const token = `@${displayName}`;
      if (!text.includes(token)) continue;
      text = text.replaceAll(token, `nostr:${npubEncode(pubkey)}`);
      mentionPubkeys.push(pubkey);
    }

    const emojiTags: string[][] = [];
    for (const [, shortcode] of text.matchAll(/:([a-zA-Z0-9_]+):/g)) {
      const url = draft.emojis.get(shortcode);
      if (url) emojiTags.push(["emoji", shortcode, url]);
    }

    handOver(
      onSend({ text, mentionPubkeys, emojiTags: emojiTags.length > 0 ? emojiTags : undefined, files, gif: draft.gif }),
    );
    setMentionQuery(null);
    setEmojiQuery(null);
    onClearAttachments();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Let autocompletes handle navigation keys when open
    if (mentionQuery !== null || emojiQuery !== null) {
      if (["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) {
        return;
      }
    }

    if (e.key === "Escape" && editing) {
      e.preventDefault();
      onEditCancel?.();
      return;
    }

    if (e.key === "Escape" && picker) {
      e.preventDefault();
      setPicker(null);
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  const handlePaste = (e: ClipboardEvent) => {
    const files = Array.from(e.clipboardData.items, (item) => (item.kind === "file" ? item.getAsFile() : null));
    const pasted = files.filter((file) => file !== null);
    if (pasted.length === 0) return;
    e.preventDefault();
    onAddFiles(pasted);
  };

  return (
    <form
      onSubmit={handleSubmit}
      className={`relative px-4 pb-4 pt-1 ${inputMarginClass}`}
    >
      <AnchoredPopover
        anchorEl={textareaRef.current}
        open={mentionQuery !== null}
        onClose={() => setMentionQuery(null)}
        preferredSide="above"
      >
        {mentionQuery !== null && (
          <MentionAutocomplete
            query={mentionQuery}
            onSelect={(pubkey, displayName) => {
              insert(`@${displayName} `, { mentions: new Map(draft.mentions).set(displayName, pubkey) }, MENTION);
              setMentionQuery(null);
            }}
            onClose={() => setMentionQuery(null)}
            scopedPubkeys={scopedPubkeys}
          />
        )}
      </AnchoredPopover>

      <AnchoredPopover
        anchorEl={textareaRef.current}
        open={emojiQuery !== null}
        onClose={() => setEmojiQuery(null)}
        preferredSide="above"
      >
        {emojiQuery !== null && (
          <EmojiAutocomplete
            query={emojiQuery}
            onSelect={(shortcode, url) => {
              insert(`:${shortcode}: `, usedEmoji(shortcode, url), EMOJI);
              setEmojiQuery(null);
            }}
            onClose={() => setEmojiQuery(null)}
          />
        )}
      </AnchoredPopover>

      {/* GIF Picker — anchored above the GIF button (input sits at the bottom) */}
      <AnchoredPopover
        anchorEl={gifBtnRef.current}
        open={picker === "gif"}
        onClose={() => setPicker(null)}
        preferredSide="above"
      >
        <Suspense fallback={<div className="w-[360px] h-[420px] max-h-(--popover-max-h,420px) rounded-xl border border-border bg-panel flex items-center justify-center"><div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" /></div>}>
          <LazyGifPicker
            onSelect={handleGifSelect}
            onClose={() => setPicker(null)}
          />
        </Suspense>
      </AnchoredPopover>

      {/* Poll Composer */}
      <AnchoredPopover
        anchorEl={pollBtnRef.current}
        open={picker === "poll" && !!onCreatePoll}
        onClose={() => setPicker(null)}
        preferredSide="above"
      >
        <Suspense fallback={<div className="w-[min(460px,calc(100vw-24px))] h-[320px] max-h-(--popover-max-h,90vh) rounded-xl border border-border bg-panel flex items-center justify-center"><div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" /></div>}>
          <LazyPollComposer
            onSubmit={(poll) => {
              onCreatePoll?.(poll);
              setPicker(null);
            }}
            onClose={() => setPicker(null)}
          />
        </Suspense>
      </AnchoredPopover>

      {/* Emoji Picker */}
      <AnchoredPopover
        anchorEl={emojiBtnRef.current}
        open={picker === "emoji"}
        onClose={() => setPicker(null)}
        preferredSide="above"
      >
        <Suspense fallback={<div className="w-[352px] h-[435px] max-h-(--popover-max-h,435px) rounded-xl border border-border bg-panel flex items-center justify-center"><div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" /></div>}>
          <LazyEmojiPicker
            spaceId={spaceId}
            onEmojiSelect={({ isCustom, shortcode, src, native }) => {
              if (isCustom && shortcode && src) insert(`:${shortcode}: `, usedEmoji(shortcode, src));
              else if (native) insert(`${native} `, {});
              else return;
              setPicker(null);
            }}
            onClose={() => setPicker(null)}
          />
        </Suspense>
      </AnchoredPopover>

      {/* Attachment previews */}
      <AttachmentPreview attachments={attachments} onRemove={onRemoveAttachment} onRetry={onRetryAttachment} />

      {/* GIF preview */}
      {draft.gif && (
        <GifPreview gif={draft.gif} onRemove={() => changeDraft({ gif: null })} />
      )}

      <div className="rounded-xl bg-field ring-1 ring-border transition-shadow duration-150 focus-within:ring-primary/45">
        <FormattingToolbar textareaRef={textareaRef} value={value} setValue={setValue} />
        <div className="flex items-end gap-2 px-3 py-2">
          {canAttachFiles && (
            <button
              type="button"
              onClick={onOpenFilePicker}
              disabled={disabled}
              className="shrink-0 rounded-lg p-1 text-muted hover:text-heading hover:bg-surface-hover transition-colors disabled:opacity-50"
              title="Attach file"
            >
              <Paperclip size={18} />
            </button>
          )}

          {canEmbedLinks && (
            <button
              ref={gifBtnRef}
              type="button"
              onClick={() => setPicker(picker === "gif" ? null : "gif")}
              disabled={disabled}
              className={`shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-bold transition-colors disabled:opacity-50 ${
                picker === "gif"
                  ? "bg-primary/20 text-primary"
                  : "text-muted hover:text-heading hover:bg-surface-hover"
              }`}
              title="Search GIFs"
            >
              GIF
            </button>
          )}

          {onCreatePoll && (
            <button
              ref={pollBtnRef}
              type="button"
              onClick={() => setPicker(picker === "poll" ? null : "poll")}
              disabled={disabled}
              className={`shrink-0 rounded-lg p-1 transition-colors disabled:opacity-50 ${
                picker === "poll"
                  ? "bg-primary/20 text-primary"
                  : "text-muted hover:text-heading hover:bg-surface-hover"
              }`}
              title="Create a poll"
            >
              <BarChart3 size={18} />
            </button>
          )}

          <button
            ref={emojiBtnRef}
            type="button"
            onClick={() => setPicker(picker === "emoji" ? null : "emoji")}
            disabled={disabled}
            className={`shrink-0 rounded-lg p-1 transition-colors disabled:opacity-50 ${
              picker === "emoji"
                ? "bg-primary/20 text-primary"
                : "text-muted hover:text-heading hover:bg-surface-hover"
            }`}
            title="Emoji"
          >
            <Smile size={18} />
          </button>

          <textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (e.target.value) onTyping?.();
              updateAutocompleteState(e.target.value, e.target.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onKeyUp={(e) => {
              updateAutocompleteState(value, e.currentTarget.selectionStart);
            }}
            onClick={(e) => {
              updateAutocompleteState(value, e.currentTarget.selectionStart);
            }}
            onPaste={handlePaste}
            placeholder={editing ? "Edit message..." : "Send a message..."}
            disabled={disabled}
            rows={1}
            spellCheck
            autoCorrect="on"
            autoCapitalize="sentences"
            className="flex-1 resize-none overflow-hidden bg-transparent text-sm text-heading placeholder:text-muted focus:outline-none"
          />
          <Button
            type="submit"
            variant="ghost"
            size="sm"
            disabled={(!value.trim() && !hasAttachments && !draft.gif) || disabled || isUploading}
          >
            {editing ? <Check size={16} /> : <Send size={16} />}
          </Button>
        </div>
      </div>

      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,video/*,audio/*,application/pdf"
        className="hidden"
        onChange={onFileInputChange}
      />
    </form>
  );
}
