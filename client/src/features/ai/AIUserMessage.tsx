import { useEffect, useRef } from "react";
import { Pencil } from "lucide-react";
import { useAutoResize } from "@/hooks/useAutoResize";
import { useRetainedState } from "@/hooks/useRetainedState";
import { cn } from "@/lib/utils";
import type { AIMessage } from "@/types/ai";
import { partsToText } from "./engine/buildEngineMessages";
import { AIContextChip } from "./context/AIContextChip";
import { resendUserMessage } from "./conversationActions";

const SMALL_BUTTON = "rounded-lg px-3 py-1.5 text-xs transition-[filter,color] disabled:opacity-50";

/** A message the person wrote. They can change it and send it again, which
 *  replaces it and everything after it. */
export function AIUserMessage({ message, turnInFlight }: { message: AIMessage; turnInFlight: boolean }) {
  const text = partsToText(message.parts);
  // Null unless it is being edited. Kept while the row is scrolled out of the list.
  const [draft, setDraft] = useRetainedState<string | null>(`ai:${message.id}:edit`, null);
  const editing = draft !== null;
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  useAutoResize(boxRef, draft ?? "", 320);

  // The focus follows the click on Edit and on Cancel. A row that scrolls back
  // into view with its box still open must not take it.
  const moveFocus = useRef(false);
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    const box = boxRef.current;
    box?.setSelectionRange(box.value.length, box.value.length);
    (box ?? editRef.current)?.focus();
  }, [editing]);
  const change = (to: string | null) => {
    moveFocus.current = true;
    setDraft(to);
  };

  const canSend = !turnInFlight && !!draft?.trim();
  const send = () => {
    if (!canSend || draft === null) return;
    setDraft(null);
    void resendUserMessage(message, draft);
  };

  return (
    <div className="group flex flex-row-reverse px-4 py-3">
      <div className={cn("flex min-w-0 max-w-[80%] flex-col items-end", editing && "w-full")}>
        {message.context && (
          <div className="mb-1.5 flex max-w-full justify-end">
            <AIContextChip
              kind={message.context.kind}
              label={message.context.label}
              preview={message.context.preview}
            />
          </div>
        )}
        <div className={cn("rounded-2xl bg-primary/15 px-4 py-2.5 text-sm text-heading", editing && "w-full")}>
          {editing ? (
            <>
              <textarea
                ref={boxRef}
                aria-label="Edit your message"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    change(null);
                  }
                }}
                rows={1}
                className="block w-full resize-none bg-transparent text-body outline-none"
              />
              <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                <span className="mr-auto text-[11px] text-muted">Everything after this message is replaced.</span>
                <button onClick={() => change(null)} className={cn(SMALL_BUTTON, "text-soft hover:text-heading")}>
                  Cancel
                </button>
                <button
                  onClick={send}
                  disabled={!canSend}
                  className={cn(SMALL_BUTTON, "bg-primary font-semibold text-primary-fg hover:brightness-110")}
                >
                  Send
                </button>
              </div>
            </>
          ) : (
            <p className="whitespace-pre-wrap break-words text-body">{text}</p>
          )}
        </div>
        {!editing && !turnInFlight && (
          <div className="mt-1 px-1 text-muted opacity-60 transition-opacity group-hover:opacity-100">
            <button
              ref={editRef}
              onClick={() => change(text)}
              className="block rounded p-0.5 transition-colors hover:text-heading"
              title="Edit and send again"
            >
              <Pencil size={12} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
