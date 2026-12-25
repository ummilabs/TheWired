import { useId, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { useAppSelector } from "@/store/hooks";
import { MAX_STATUS_LENGTH, statusText } from "./status";
import { useStatuses, writeStatus } from "./statusStore";

const FIELD =
  "w-full rounded-xl border border-border bg-field px-3 py-2 text-sm text-heading focus:border-primary focus:outline-none transition-colors";

const after = (minutes: number) => () => Math.floor(Date.now() / 1000) + minutes * 60;
const TODAY = "At the end of today";
const NEVER = "Never";

/** When a status goes away, in seconds. */
const ENDS: Record<string, () => number | undefined> = {
  "In 30 minutes": after(30),
  "In 1 hour": after(60),
  "In 4 hours": after(4 * 60),
  [TODAY]: () => new Date().setHours(24, 0, 0, 0) / 1000,
  "In a week": after(7 * 24 * 60),
  [NEVER]: () => undefined,
};

interface StatusModalProps {
  open?: boolean;
  onClose: () => void;
}

function StatusForm({ onClose }: { onClose: () => void }) {
  const id = useId();
  const { general: now } = useStatuses(useAppSelector((s) => s.identity.pubkey));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The form shows the status there is, which may still be on its way, until
  // the person changes something: from then on nothing moves by itself.
  const [form, setForm] = useState<{ text: string; end: string }>();
  let ends = ENDS;
  let end = now ? NEVER : TODAY;
  if (now?.expires) {
    const { expires } = now;
    end = new Date(expires * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    ends = { [end]: () => expires, ...ENDS };
  }
  const text = form?.text ?? now?.text ?? "";
  if (form) end = form.end in ends ? form.end : TODAY;

  const save = async (next: string) => {
    setSaving(true);
    setError(null);
    try {
      await writeStatus(next, ends[end]());
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Your status could not be saved.");
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void save(text);
      }}
      className="w-full max-w-sm rounded-2xl card-glass p-6"
    >
      <div className="mb-4 flex items-center justify-between">
        <ModalTitle className="text-lg font-bold text-heading">Your status</ModalTitle>
        <Button type="button" variant="ghost" size="sm" aria-label="Close" onClick={onClose}>
          <X size={18} />
        </Button>
      </div>

      <label htmlFor={`${id}-text`} className="mb-1 block text-xs text-soft">
        What are you up to?
      </label>
      <input
        id={`${id}-text`}
        type="text"
        autoFocus
        autoComplete="off"
        maxLength={MAX_STATUS_LENGTH}
        value={text}
        onChange={(e) => setForm({ text: e.target.value, end })}
        className={FIELD}
      />

      <label htmlFor={`${id}-end`} className="mb-1 mt-3 block text-xs text-soft">
        Goes away
      </label>
      <select id={`${id}-end`} value={end} onChange={(e) => setForm({ text, end: e.target.value })} className={FIELD}>
        {Object.keys(ends).map((label) => (
          <option key={label}>{label}</option>
        ))}
      </select>

      <p className="mt-3 text-xs text-muted">Everybody can see it, on your profile and in member lists.</p>
      {error && (
        <p role="alert" className="mt-3 text-xs text-red-400">
          {error}
        </p>
      )}

      <div className="mt-4 flex items-center justify-end gap-2">
        {now && (
          <Button type="button" variant="ghost" className="mr-auto" disabled={saving} onClick={() => void save("")}>
            Clear status
          </Button>
        )}
        <Button type="button" variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving || !(statusText(text) || now)}>
          {saving ? <Spinner size="sm" /> : "Save"}
        </Button>
      </div>
    </form>
  );
}

function StatusDialog({ open = true, onClose }: StatusModalProps) {
  return (
    <Modal open={open} onClose={onClose}>
      <StatusForm onClose={onClose} />
    </Modal>
  );
}

export const StatusModal = withModalBoundary(StatusDialog, "status");
