import { gifAttachment, type AttachmentMeta } from "../../lib/nostr/eventBuilder";
import type { NostrEvent } from "../../types/nostr";
import { MessageComposer, withLinks, type ComposerBoxProps } from "../drafts/MessageComposer";

interface ChatInputProps extends ComposerBoxProps {
  /** Rejects when the message did not go out: it then comes back here. */
  onSend: (content: string, mentionPubkeys: string[], attachments?: AttachmentMeta[], emojiTags?: string[][]) => Promise<void>;
  /** Space member pubkeys — used to scope @-mention autocomplete */
  memberPubkeys?: string[];
  /** Edit mode: the message being edited + its current display content */
  editingMessage?: { event: NostrEvent; displayContent: string } | null;
  onEditSubmit: (originalEvent: NostrEvent, newContent: string) => void;
}

/** The composer of a space channel: files and GIFs go as links with an imeta. */
export function ChatInput({ onSend, memberPubkeys, editingMessage, onEditSubmit, ...box }: ChatInputProps) {
  return (
    <MessageComposer
      {...box}
      scopedPubkeys={memberPubkeys}
      editing={editingMessage}
      editedText={editingMessage?.displayContent}
      onEditSubmit={(text) => onEditSubmit(editingMessage!.event, text)}
      onSend={({ text, mentionPubkeys, emojiTags, files, gif }) => {
        const metas: AttachmentMeta[] = files.map(({ result, dim }) => ({
          url: result!.url,
          mimeType: result!.mimeType,
          sha256: result!.sha256,
          size: result!.size,
          ...(dim ? { dim } : {}),
        }));
        const content = withLinks(text, gif ? [...metas, gif] : metas);
        // An imeta makes the GIF a file: without the right to attach one it goes
        // as the link it is.
        if (gif && box.canAttachFiles !== false) metas.push(gifAttachment(gif));
        return onSend(content, mentionPubkeys, metas.length > 0 ? metas : undefined, emojiTags);
      }}
    />
  );
}
