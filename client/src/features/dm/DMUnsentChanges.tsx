import { AlertCircle } from "lucide-react";
import type { DMMessage, DMUnsentChange } from "@/store/slices/dmSlice";

const TEXT: Record<DMUnsentChange["type"], { label: string; title: string }> = {
  edit: { label: "Edit not sent", title: "No relay accepted it: the other side still sees the old text" },
  delete: { label: "Delete not sent", title: "No relay accepted it: the other side still has this message" },
  react: { label: "Reaction not sent", title: "No relay accepted it: the other side does not see it" },
  unreact: { label: "Reaction not removed", title: "No relay accepted it: the other side still sees the reaction" },
};

export type RetryChange = (message: DMMessage, change: DMUnsentChange) => void;

/** Under a message: each change we made to it that did not go out, with a way
 *  to send it again. Nothing while a relay may still answer. */
export function DMUnsentChanges({
  message,
  onRetry,
  className = "",
}: {
  message: DMMessage;
  onRetry?: RetryChange;
  className?: string;
}) {
  return message.unsent
    ?.filter((c) => c.failed)
    .map((change) => {
      const { label, title } = TEXT[change.type];
      return (
        <div
          key={change.type + (change.emoji ?? "")}
          className={`mt-0.5 flex items-center gap-1 text-[10px] ${className}`}
          data-testid="dm-unsent-change"
        >
          <span title={title} className="inline-flex items-center gap-0.5 text-red-400">
            <AlertCircle size={10} />
            {label}
          </span>
          {onRetry && (
            <button
              type="button"
              onClick={() => onRetry(message, change)}
              aria-label={`Try again: ${label}`}
              className="text-muted underline hover:text-heading"
            >
              Try again
            </button>
          )}
        </div>
      );
    });
}
