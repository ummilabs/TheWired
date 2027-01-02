/**
 * What the rest of the app knows of a translator. Everything above this
 * interface is the same for any engine; `engine/bergamot.ts` is the one there
 * is (docs/TRANSLATION.md says why).
 */
export interface TranslationEngine {
  /** Settles before anything else here is asked. */
  info(): Promise<EngineInfo>;
  /** What a translation still has to download, in bytes, or null when the
   *  engine cannot do these two languages. */
  missing(from: string, to: string): number | null;
  /** Downloads what `missing` counts. Only after the person agreed to it. */
  download(from: string, to: string, onProgress: (received: number) => void, signal: AbortSignal): Promise<void>;
  /** One translation for each text, in the same order. */
  translate(texts: string[], from: string, to: string): Promise<string[]>;
  /** What is on this computer. */
  packs(): LanguagePack[];
  remove(pack: string): Promise<void>;
}

export interface EngineInfo {
  /** The person's languages in the system settings, the first one first. */
  locales: string[];
  /** The server that the downloads come from. */
  host: string;
}

export interface LanguagePack {
  id: string;
  from: string;
  to: string;
  bytes: number;
}

/** Why there is no translation. */
export type Problem =
  /** The engine does not run here. */
  | "unsupported"
  | "offline"
  /** The server could not be reached, or broke off. */
  | "download"
  /** What came is not the file that is pinned. */
  | "checksum"
  | "disk"
  | "cancelled"
  /** Anything else. */
  | "failed";

export class TranslationError extends Error {
  constructor(readonly problem: Problem) {
    super(`translation: ${problem}`);
    this.name = "TranslationError";
  }
}
