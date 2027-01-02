import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { useAppSetting } from "@/features/settings/useAppSetting";
import { useRetainedState } from "@/hooks/useRetainedState";
import { languageName } from "./languages";
import { translator as shared, useTranslator, type Translator } from "./translator";
import type { Problem } from "./types";

interface TranslateLineProps {
  /** The post's id: what the reader did to it is there when it scrolls back. */
  id: string;
  content: string;
  /** What to show in place of the content, or null for the content itself. */
  onShow: (shown: { text: string; lang?: string } | null) => void;
  translator?: Translator;
}

/** The quiet line under a post in another language. Nothing under the others. */
export function TranslateLine({ translator = shared, ...props }: TranslateLineProps) {
  const offered = useAppSetting("offerTranslation");
  const { reader } = useTranslator(translator);
  useEffect(() => {
    if (offered) void translator.prepare();
  }, [offered, translator]);

  const { content } = props;
  // `reader` is set once the translator can answer.
  const from = useMemo(
    () => (offered && reader ? translator.offer(content) : null),
    [offered, reader, translator, content],
  );
  return from && <Offer key={`${from}>${content}`} {...props} translator={translator} from={from} />;
}

export function megabytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

const PROBLEMS: Record<Problem, string> = {
  unsupported: "Translation doesn't run on this computer.",
  offline: "You're offline. This language has to be downloaded first.",
  download: "The download didn't finish.",
  checksum: "The download was damaged and has been removed.",
  disk: "There isn't enough free space for this language.",
  cancelled: "The download was cancelled.",
  failed: "This post couldn't be translated.",
};

function Offer({
  id,
  content,
  from,
  onShow,
  translator,
}: Required<TranslateLineProps> & { from: string }) {
  const state = useTranslator(translator);
  const [wanted, setWanted] = useRetainedState(`translate:${id}`, false);
  const [failed, setFailed] = useState<Problem | null>(null);
  const [, finished] = useState(0);

  const language = languageName(from);
  const text = wanted ? translator.translated(content, from) : undefined;
  const download = state.downloads[from];
  const problem = failed ?? state.problems[from] ?? null;
  const missing = translator.missing(from) ?? 0;
  const translating = wanted && text === undefined && !download && !problem && missing === 0;

  useEffect(() => {
    if (!translating) return;
    let left = false;
    translator.translate(content, from).then(
      () => !left && finished((n) => n + 1),
      (error: { problem?: Problem }) => !left && setFailed(error.problem ?? "failed"),
    );
    return () => {
      left = true;
    };
  }, [translating, translator, content, from]);

  // Before the paint, so a post that was translated earlier comes back that way.
  useLayoutEffect(() => {
    onShow(text === undefined ? null : { text, lang: translator.target() });
    return () => onShow(null);
  }, [text, onShow, translator]);

  const close = () => {
    setFailed(null);
    translator.dismiss(from);
    setWanted(false);
  };

  if (!wanted) {
    if (state.unsupported) return null;
    return (
      <Line>
        <Action onClick={() => setWanted(true)}>Translate from {language}</Action>
      </Line>
    );
  }
  if (text !== undefined) {
    return (
      <Line>
        Translated from {language}
        <Action onClick={close}>Show original</Action>
      </Line>
    );
  }
  if (download) {
    const percent = download.total > 0 ? Math.min(100, Math.floor((download.received / download.total) * 100)) : 0;
    return (
      <Line>
        <span role="progressbar" aria-label={`Downloading ${language}`} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
          Downloading {language}… {percent}%
        </span>
        <Action
          onClick={() => {
            translator.cancel(from);
            close();
          }}
        >
          Cancel
        </Action>
      </Line>
    );
  }
  if (problem) {
    return (
      <Line>
        {PROBLEMS[problem]}
        {problem !== "unsupported" && (
          <Action
            onClick={() => {
              setFailed(null);
              if (missing > 0) void translator.download(from);
            }}
          >
            Try again
          </Action>
        )}
        <Action onClick={close}>Close</Action>
      </Line>
    );
  }
  if (missing > 0) {
    return (
      <Line>
        <span className="basis-full">
          {language} has to be downloaded once, from {state.reader?.host}. Posts are then translated on this computer and
          are not sent anywhere.
        </span>
        <Action onClick={() => void translator.download(from)}>Download {megabytes(missing)}</Action>
        <Action onClick={close}>Not now</Action>
      </Line>
    );
  }
  return <Line>Translating…</Line>;
}

/** Keeps its element through every state, so each change is read out. */
function Line({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
      {children}
    </div>
  );
}

function Action({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="text-soft hover:text-heading hover:underline">
      {children}
    </button>
  );
}
