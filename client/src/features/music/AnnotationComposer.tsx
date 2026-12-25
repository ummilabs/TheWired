import { useState } from "react";
import { X, Feather } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { useAppSelector } from "@/store/hooks";
import { postNote } from "./annotationActions";
import { useNoteAudience } from "./useNoteAudience";
import type { AnnotationLabel } from "@/types/music";

const LABELS: { value: AnnotationLabel; display: string }[] = [
  { value: "story", display: "Story" },
  { value: "credits", display: "Credits" },
  { value: "thanks", display: "Thanks" },
  { value: "process", display: "Process" },
  { value: "lyrics", display: "Lyrics" },
];

interface AnnotationComposerProps {
  /** Addressable ID of the target track or album */
  targetRef: string;
  /** Display name of the target (track title or album title) */
  targetName: string;
  onClose: () => void;
}

function AnnotationComposerInner({
  targetRef,
  targetName,
  onClose,
}: AnnotationComposerProps) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const audience = useNoteAudience(targetRef);

  const [content, setContent] = useState("");
  const [label, setLabel] = useState<AnnotationLabel | null>(null);
  const [customLabel, setCustomLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    if (!pubkey || !content.trim()) return;
    setError(null);
    setSubmitting(true);

    try {
      await postNote(pubkey, {
        targetRef,
        content: content.trim(),
        label: label ?? undefined,
        customLabel: label === "custom" ? customLabel.trim() || undefined : undefined,
        audience: audience.audience,
        spaceId: audience.spaceId,
      });
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save annotation",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const toggleLabel = (l: AnnotationLabel) => {
    setLabel((prev) => (prev === l ? null : l));
  };

  return (
    <Modal open={true} onClose={onClose}>
      <div className="w-full max-w-md rounded-2xl border border-border/60 card-glass p-5 shadow-2xl">
        {/* Header */}
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/10">
            <Feather size={14} className="text-primary" />
          </div>
          <div className="flex-1 min-w-0">
            <ModalTitle as="p" className="text-sm font-medium text-heading">Add Note</ModalTitle>
            <p className="truncate text-xs text-muted">{targetName}</p>
          </div>
          <button onClick={onClose} className="rounded-lg p-1 text-muted hover:text-heading hover:bg-surface transition-colors">
            <X size={16} />
          </button>
        </div>

        {/* Content */}
        <textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          rows={5}
          autoFocus
          className="w-full rounded-xl border border-border/50 bg-transparent px-4 py-3 text-sm text-heading placeholder-muted/50 light:placeholder-muted outline-none transition-colors focus:border-primary/30 resize-y leading-relaxed"
          placeholder="Write something..."
        />

        {/* Labels */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {LABELS.map((l) => (
            <button
              key={l.value}
              onClick={() => toggleLabel(l.value)}
              className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-all ${
                label === l.value
                  ? "bg-primary/15 text-primary ring-1 ring-primary/30"
                  : "bg-surface/60 text-muted hover:text-soft hover:bg-surface"
              }`}
            >
              {l.display}
            </button>
          ))}
          <button
            onClick={() => toggleLabel("custom")}
            className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-all ${
              label === "custom"
                ? "bg-primary/15 text-primary ring-1 ring-primary/30"
                : "bg-surface/60 text-muted hover:text-soft hover:bg-surface"
            }`}
          >
            +
          </button>
        </div>

        {/* Custom label input */}
        {label === "custom" && (
          <input
            type="text"
            value={customLabel}
            onChange={(e) => setCustomLabel(e.target.value)}
            placeholder="Label name..."
            autoFocus
            className="mt-2 w-full rounded-lg border border-border/50 bg-transparent px-3 py-1.5 text-xs text-heading placeholder-muted/50 light:placeholder-muted outline-none focus:border-primary/30"
          />
        )}

        {/* Space picker when space visibility is selected */}
        {audience.audience === "space" && (
          <select
            value={audience.spaceId ?? ""}
            onChange={(e) => audience.setSpaceId(e.target.value || null)}
            className="mt-2 w-full rounded-lg border border-border/50 bg-transparent px-3 py-1.5 text-xs text-heading outline-none focus:border-primary/30"
          >
            <option value="">Select space...</option>
            {audience.spaces.map((s) => (
              <option key={s.id} value={s.id}>{s.name || s.id}</option>
            ))}
          </select>
        )}

        {/* Footer */}
        <div className="mt-4 flex items-center justify-between">
          {/* Visibility toggle */}
          <button
            onClick={audience.next}
            className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-all ${audience.style}`}
          >
            <audience.Icon size={11} />
            {audience.label}
          </button>

          {/* Submit */}
          <button
            onClick={handleSave}
            disabled={submitting || !content.trim() || !audience.ready}
            className="rounded-full bg-primary px-5 py-1.5 text-xs font-medium text-white transition-all hover:opacity-90 press-effect disabled:opacity-40"
          >
            {submitting ? "Saving..." : "Post"}
          </button>
        </div>

        {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
      </div>
    </Modal>
  );
}

export const AnnotationComposer = withModalBoundary(AnnotationComposerInner, "annotation-composer");
