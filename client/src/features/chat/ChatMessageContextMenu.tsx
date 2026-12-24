import { useRef } from "react";
import { Copy, Trash2, EyeOff, Pencil, Shield, BrainCircuit } from "lucide-react";
import { PopoverMenu, PopoverMenuItem, PopoverMenuSeparator } from "../../components/ui/PopoverMenu";
import { useAskAI, useCanAskAI } from "../ai/context/useAskAI";
import { buildChatMessageContext } from "../ai/context/aiContext";
import type { NostrEvent } from "../../types/nostr";

interface ChatMessageContextMenuProps {
  open: boolean;
  onClose: () => void;
  position: { x: number; y: number };
  event: NostrEvent;
  content: string;
  isOwnMessage: boolean;
  canModDelete: boolean;
  canEdit: boolean;
  onDeleteForMe: () => void;
  onDeleteForEveryone: () => void;
  onModDelete: () => void;
  onEdit: () => void;
}

export function ChatMessageContextMenu({
  open,
  onClose,
  position,
  event,
  content,
  isOwnMessage,
  canModDelete,
  canEdit,
  onDeleteForMe,
  onDeleteForEveryone,
  onModDelete,
  onEdit,
}: ChatMessageContextMenuProps) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const askAI = useAskAI();
  const canAskAI = useCanAskAI(event);

  function handleCopy() {
    navigator.clipboard.writeText(content).catch(() => {});
    onClose();
  }

  return (
    <>
      <div
        ref={anchorRef}
        style={{
          position: "fixed",
          left: position.x,
          top: position.y,
          width: 1,
          height: 1,
          pointerEvents: "none",
        }}
      />
      <PopoverMenu open={open} onClose={onClose} anchorRef={anchorRef} position="below">
        <PopoverMenuItem
          icon={<Copy size={14} />}
          label="Copy text"
          onClick={handleCopy}
        />
        {canAskAI && (
          <PopoverMenuItem
            icon={<BrainCircuit size={14} />}
            label="Ask AI"
            onClick={() => {
              askAI(buildChatMessageContext(event, content));
              onClose();
            }}
          />
        )}
        {isOwnMessage && canEdit && (
          <PopoverMenuItem
            icon={<Pencil size={14} />}
            label="Edit message"
            onClick={() => { onEdit(); onClose(); }}
          />
        )}
        <PopoverMenuSeparator />
        <PopoverMenuItem
          icon={<EyeOff size={14} />}
          label="Delete for me"
          onClick={() => { onDeleteForMe(); onClose(); }}
        />
        {isOwnMessage && (
          <PopoverMenuItem
            icon={<Trash2 size={14} />}
            label="Delete for everyone"
            onClick={() => { onDeleteForEveryone(); onClose(); }}
            variant="danger"
          />
        )}
        {!isOwnMessage && canModDelete && (
          <PopoverMenuItem
            icon={<Shield size={14} />}
            label="Delete message"
            onClick={() => { onModDelete(); onClose(); }}
            variant="danger"
          />
        )}
      </PopoverMenu>
    </>
  );
}
