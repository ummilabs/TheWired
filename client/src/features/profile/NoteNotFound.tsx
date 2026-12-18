import { useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { usePlaybackBarSpacing } from "@/hooks/usePlaybackBarSpacing";

/**
 * The note page when there is no note to show: the relays don't have it, or
 * the link's id isn't one (`/note/<garbage>`). Small and separate so the note
 * route can draw it without loading the thread page.
 */
export function NoteNotFound() {
  const navigate = useNavigate();
  const { scrollPaddingClass } = usePlaybackBarSpacing();
  return (
    <div className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${scrollPaddingClass}`}>
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <button
          onClick={() => navigate(-1)}
          aria-label="Back"
          className="rounded-full p-1.5 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
        >
          <ArrowLeft size={18} />
        </button>
        <h2 className="text-lg font-semibold text-heading">Note</h2>
      </div>
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <p className="text-sm text-muted">This note could not be found.</p>
        <button
          onClick={() => navigate(-1)}
          className="rounded-lg bg-surface-hover px-4 py-2 text-sm text-heading hover:bg-surface-hover/80 transition-colors"
        >
          Go back
        </button>
      </div>
    </div>
  );
}
