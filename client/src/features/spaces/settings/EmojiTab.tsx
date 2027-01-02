import { useEffect, useId, useRef, useState } from "react";
import { Trash2, Upload } from "lucide-react";
import { Button } from "../../../components/ui/Button";
import { ConfirmDialog } from "../../../components/ui/ConfirmDialog";
import { Spinner } from "../../../components/ui/Spinner";
import { isInputMethodKey } from "../../../components/content/useListKeys";
import { toWebImage } from "../../../components/ui/ImageUpload";
import { uploadWithContext } from "../../../lib/media/uploadPlan";
import { addSpaceEmoji, removeSpaceEmoji } from "../../../lib/api/spaceEmoji";
import { useAppDispatch, useAppSelector } from "../../../store/hooks";
import { loadSpaceEmoji } from "../../../store/thunks/spaceEmoji";

/** The server's limits (spaceEmojiService). */
const MAX_BYTES = 256 * 1024;
const MAX_EMOJI = 100;
const NAME_RE = /^[A-Za-z0-9_]{2,32}$/;

/** "Party Cat.png" → "party_cat" */
const nameFromFile = (file: string) =>
  file
    .replace(/\.[^.]*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);

function nameProblem(name: string, taken: boolean): string | null {
  if (!name) return null;
  if (!NAME_RE.test(name)) return "2 to 32 letters, numbers or underscores.";
  if (name.toLowerCase().startsWith("soot_")) return "Names that start with soot_ belong to the built-in pack.";
  return taken ? "This space already has an emoji with that name." : null;
}

/** The space's own emoji: everybody in it can use them in messages and as reactions. */
export function EmojiTab({ spaceId }: { spaceId: string }) {
  const dispatch = useAppDispatch();
  const emojis = useAppSelector((s) => s.emoji.bySpace[spaceId]) ?? [];
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const problemId = useId();

  useEffect(() => {
    void dispatch(loadSpaceEmoji(spaceId));
  }, [dispatch, spaceId]);

  useEffect(() => {
    if (!file) return setPreview(null);
    const src = URL.createObjectURL(file);
    setPreview(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);

  const problem = nameProblem(name, emojis.some((e) => e.shortcode.toLowerCase() === name.toLowerCase()));
  const full = emojis.length >= MAX_EMOJI;
  const ready = !!file && !!name && !problem && !saving && !full;

  async function choose(picked: File | undefined) {
    if (!picked) return;
    setError(null);
    try {
      const image = await toWebImage(picked);
      if (image.size > MAX_BYTES) throw new Error("That image is over 256 KB. 128 × 128 pixels is plenty for an emoji.");
      setFile(image);
      setName((current) => current || nameFromFile(picked.name));
    } catch (err) {
      setError(err instanceof Error ? err.message : "That image can't be used.");
    }
  }

  async function add() {
    if (!file) return;
    setSaving(true);
    setError(null);
    try {
      const { sha256 } = await uploadWithContext(file, { kind: "spaceAsset" });
      await addSpaceEmoji(spaceId, { shortcode: name, sha256 });
      setFile(null);
      setName("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't add the emoji.");
    } finally {
      setSaving(false);
    }
    await dispatch(loadSpaceEmoji(spaceId));
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-soft">
        Everybody in this space can use these in messages and as reactions. PNG, GIF, WebP or JPEG, up to 256 KB.
      </p>

      <div className="space-y-2">
        <div className="flex items-end gap-3">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={saving || full}
            aria-label={file ? "Choose another image" : "Choose an image"}
            className="flex h-14 w-14 flex-none items-center justify-center rounded-xl border border-dashed border-border bg-field text-muted transition-colors hover:text-heading disabled:opacity-50"
          >
            {preview ? <img src={preview} alt="" className="h-10 w-10 object-contain" /> : <Upload size={18} aria-hidden="true" />}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            data-testid="emoji-file"
            onChange={(e) => {
              void choose(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <div className="min-w-0 flex-1">
            <label htmlFor={nameId} className="mb-1.5 block text-xs font-medium text-soft">
              Name
            </label>
            <input
              id={nameId}
              value={name}
              onChange={(e) => setName(e.target.value.replaceAll(":", "").trim())}
              onKeyDown={(e) => {
                if (e.key === "Enter" && ready && !isInputMethodKey(e.nativeEvent)) void add();
              }}
              maxLength={32}
              placeholder="party_cat"
              aria-invalid={!!problem}
              aria-describedby={problem ? problemId : undefined}
              className="w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading placeholder-muted transition-colors focus:border-primary focus:outline-none"
            />
          </div>
          <Button onClick={() => void add()} disabled={!ready}>
            {saving ? <Spinner size="sm" /> : "Add"}
          </Button>
        </div>
        {problem && (
          <p id={problemId} className="text-xs text-muted">
            {problem}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-red-400">
            {error}
          </p>
        )}
        {full && <p className="text-xs text-muted">This space has {MAX_EMOJI} emoji, the most it can have. Remove one first.</p>}
      </div>

      {emojis.length === 0 ? (
        <p className="text-sm text-muted">No emoji yet.</p>
      ) : (
        <ul className="grid grid-cols-2 gap-2" aria-label="Emoji of this space">
          {emojis.map(({ shortcode, url }) => (
            <li key={shortcode} className="flex items-center gap-2 rounded-xl border border-border bg-surface px-2.5 py-1.5">
              <img src={url} alt="" className="h-7 w-7 flex-none object-contain" loading="lazy" />
              <span className="min-w-0 flex-1 truncate text-sm text-heading">:{shortcode}:</span>
              <button
                type="button"
                onClick={() => setRemoving(shortcode)}
                aria-label={`Remove :${shortcode}:`}
                className="flex-none rounded-lg p-1 text-muted transition-colors hover:bg-surface-hover hover:text-heading"
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={removing !== null}
        title="Remove emoji"
        body={`:${removing}: can no longer be picked. Messages and reactions that already have it keep it.`}
        confirmLabel="Remove"
        danger
        onConfirm={async () => {
          await removeSpaceEmoji(spaceId, removing!);
          await dispatch(loadSpaceEmoji(spaceId));
        }}
        onClose={() => setRemoving(null)}
      />
    </div>
  );
}
