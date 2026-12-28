import { RotateCw } from "lucide-react";

/** Covers a player whose source could not be played, with a way to try again. */
export function VideoError({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      data-controls
      className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/80 p-4 text-center"
    >
      <p className="text-sm text-white/80">This video could not be played.</p>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRetry();
        }}
        className="flex items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/20"
      >
        <RotateCw size={13} />
        Try again
      </button>
    </div>
  );
}
