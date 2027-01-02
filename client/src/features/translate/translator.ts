import { useSyncExternalStore } from "react";
import { LRUCache } from "lru-cache";
import { detectLanguage } from "./detect";
import type { Guess } from "./eldDetector";
import { bergamot } from "./engine/bergamot";
import { wordsOf } from "./keep";
import { engineCode, reads } from "./languages";
import { translateText } from "./translateText";
import { TranslationError, type LanguagePack, type Problem, type TranslationEngine } from "./types";

/**
 * What every "Translate" line on screen shares: the reader's languages, the
 * downloads, and what has been translated. A translation is for the screen
 * only. It stays in this memory, and nothing that publishes or stores an event
 * ever sees it.
 */

export interface Download {
  received: number;
  total: number;
}

export interface TranslatorState {
  /** Null until the engine and the detector can be asked. */
  reader: { languages: string[]; host: string } | null;
  /** By the language that they are for. */
  downloads: Readonly<Record<string, Download>>;
  problems: Readonly<Record<string, Problem>>;
  /** The engine was tried and does not run here. */
  unsupported: boolean;
  packs: LanguagePack[];
}

const EMPTY: TranslatorState = { reader: null, downloads: {}, problems: {}, unsupported: false, packs: [] };

/** A long article pasted into a note: what is shown stays quick to work out. */
const MAX_LENGTH = 10_000;
/** Enough to tell a language by. */
const SAMPLE = 1_500;

// A function that returns a 128-bit number: valid only where SIMD is.
const SIMD = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11];
const hasSimd = () => typeof WebAssembly === "object" && WebAssembly.validate(new Uint8Array(SIMD));

export function createTranslator(
  engine: TranslationEngine,
  loadGuess: () => Promise<{ guess: Guess }>,
  runsHere: () => boolean = hasSimd,
) {
  let state = EMPTY;
  let guess: Guess | undefined;
  let preparing: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const stops = new Map<string, AbortController>();
  const translations = new LRUCache<string, string>({ max: 300 });

  const change = (next: Partial<TranslatorState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const without = <T,>(record: Readonly<Record<string, T>>, key: string) =>
    Object.fromEntries(Object.entries(record).filter(([other]) => other !== key));
  const target = () => state.reader!.languages[0];

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getState: () => state,

    /** Reads the reader's languages and loads the detector, once. */
    prepare(): Promise<void> {
      if (!runsHere()) return Promise.resolve();
      preparing ??= Promise.all([engine.info(), loadGuess()]).then(
        ([info, detector]) => {
          guess = detector.guess;
          const languages = [...new Set(info.locales.map(engineCode))];
          change({ reader: languages.length > 0 ? { languages, host: info.host } : null, packs: engine.packs() });
        },
        () => {
          // Without it posts are simply shown as they are. The next one tries again.
          preparing = undefined;
        },
      );
      return preparing;
    },

    /** The language that `content` can be translated from, or null for no offer. */
    offer(content: string): string | null {
      if (!state.reader || !guess || content.length > MAX_LENGTH) return null;
      const language = detectLanguage(wordsOf(content.slice(0, SAMPLE)), state.reader.languages, guess);
      if (language === null || reads(state.reader.languages, language)) return null;
      return engine.missing(language, target()) === null ? null : language;
    },

    missing: (from: string) => (state.reader ? engine.missing(from, target()) : null),

    /** What the content is shown in once it is translated. */
    target: () => (state.reader ? target() : undefined),

    translated: (content: string, from: string) => translations.get(`${from}>${content}`),

    async translate(content: string, from: string): Promise<void> {
      if (translations.has(`${from}>${content}`)) return;
      const result = await translateText(content, (texts) => engine.translate(texts, from, target()));
      translations.set(`${from}>${content}`, result);
    },

    /** The reader agreed to the download. A second click joins the first. */
    async download(from: string): Promise<void> {
      if (stops.has(from)) return;
      change({ problems: without(state.problems, from) });
      if (!navigator.onLine) return change({ problems: { ...state.problems, [from]: "offline" } });
      const total = engine.missing(from, target()) ?? 0;
      const stop = new AbortController();
      stops.set(from, stop);
      const progress = (received: number) => change({ downloads: { ...state.downloads, [from]: { received, total } } });
      progress(0);
      let problem: Problem | null = null;
      try {
        await engine.download(from, target(), progress, stop.signal);
      } catch (error) {
        problem = error instanceof TranslationError ? error.problem : "failed";
      }
      stops.delete(from);
      change({
        downloads: without(state.downloads, from),
        problems: problem && problem !== "cancelled" ? { ...state.problems, [from]: problem } : state.problems,
        unsupported: state.unsupported || problem === "unsupported",
        packs: engine.packs(),
      });
    },

    cancel(from: string): void {
      stops.get(from)?.abort();
    },

    dismiss(from: string): void {
      change({ problems: without(state.problems, from) });
    },

    async remove(pack: string): Promise<void> {
      try {
        await engine.remove(pack);
      } finally {
        change({ packs: engine.packs() });
      }
    },
  };
}

export type Translator = ReturnType<typeof createTranslator>;

export const translator = createTranslator(bergamot, () => import("./eldDetector"));

export function useTranslator(from: Translator = translator): TranslatorState {
  return useSyncExternalStore(from.subscribe, from.getState);
}
