import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { languageName } from "./languages";
import { megabytes } from "./TranslateLine";
import { translator as shared, useTranslator, type Translator } from "./translator";

/** Settings → App: the languages that were downloaded for translation. */
export function TranslationSection({ translator = shared }: { translator?: Translator }) {
  const { packs } = useTranslator(translator);
  const [failed, setFailed] = useState(false);
  useEffect(() => void translator.prepare(), [translator]);
  if (packs.length === 0) return null;

  const remove = (id: string) => {
    setFailed(false);
    translator.remove(id).catch(() => setFailed(true));
  };
  return (
    <div className="rounded-lg border border-border bg-panel p-4">
      <h3 className="mb-1 text-sm font-semibold text-heading">Translation languages</h3>
      <p className="mb-3 text-xs text-muted">Downloaded to translate posts on this computer.</p>
      <ul className="divide-y divide-border">
        {packs.map(({ id, from, to, bytes }) => {
          const name = `${languageName(from)} to ${languageName(to)}`;
          return (
            <li key={id} className="flex items-center justify-between py-2">
              <div>
                <div className="text-sm font-medium text-heading">{name}</div>
                <div className="text-xs text-muted">{megabytes(bytes)}</div>
              </div>
              <button
                type="button"
                onClick={() => remove(id)}
                aria-label={`Remove ${name}`}
                className="rounded-md p-1.5 text-soft transition-colors hover:bg-surface-hover hover:text-heading"
              >
                <Trash2 size={14} />
              </button>
            </li>
          );
        })}
      </ul>
      {failed && <p className="mt-2 text-xs text-red-400">It could not be removed. Try again.</p>}
    </div>
  );
}
