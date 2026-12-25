import { MessageComposer, withLinks, type ComposerBoxProps } from "@/features/drafts/MessageComposer";
import type { UploadedAttachment } from "@/hooks/useFileUpload";
import type { DMMessage } from "@/store/slices/dmSlice";

interface DMInputProps extends ComposerBoxProps {
  /** `encrypted` = attachments uploaded as kind-15 ciphertext (their URLs are
   *  NOT appended to the text). Rejects when the text did not go out: it then
   *  comes back here. */
  onSend: (content: string, emojiTags?: string[][], encrypted?: UploadedAttachment[]) => Promise<void>;
  editingMessage?: DMMessage | null;
  onEditSubmit: (message: DMMessage, newContent: string) => void;
}

/** The composer of a DM: files go as messages of their own (kind 15). */
export function DMInput({ onSend, editingMessage, onEditSubmit, ...box }: DMInputProps) {
  return (
    <MessageComposer
      {...box}
      editing={editingMessage}
      editedText={editingMessage?.editedContent ?? editingMessage?.content}
      onEditSubmit={(text) => onEditSubmit(editingMessage!, text)}
      onSend={({ text, emojiTags, files, gif }) => {
        const encrypted = files.filter((f) => f.dmFile);
        const links = files.filter((f) => !f.dmFile).map((f) => f.result!);
        return onSend(withLinks(text, gif ? [...links, gif] : links), emojiTags, encrypted.length > 0 ? encrypted : undefined);
      }}
    />
  );
}
