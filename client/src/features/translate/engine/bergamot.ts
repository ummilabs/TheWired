import script from "./vendor/bergamot-translator.js?url&no-inline";
import { Channel, invoke } from "@tauri-apps/api/core";
import { TranslationError, type EngineInfo, type LanguagePack, type Problem, type TranslationEngine } from "../types";
import type { Answer, Ask, ModelFiles } from "./protocol";

/**
 * Bergamot, the engine that Firefox translates pages with, in a worker. Its
 * files are downloaded, checked and kept by the native side
 * (`src-tauri/src/translate.rs`). There is a model into English and one out of
 * it for each language; two other languages go through English.
 */

interface PairStatus {
  id: string;
  precision: string;
  files: string[];
  download_bytes: number;
  installed: boolean;
}

interface Status {
  locales: string[];
  host: string;
  engine_bytes: number;
  engine_installed: boolean;
  pairs: PairStatus[];
}

const ENGINE = "engine";
/** The engine gives no memory back (about 200 MB with one model), so it does
 *  not stay longer than it is used. */
const IDLE_MS = 60_000;
const ANSWER_MS = 60_000;

export function pairsFor(from: string, to: string): string[] {
  return from === "en" || to === "en" ? [`${from}>${to}`] : [`${from}>en`, `en>${to}`];
}

const PROBLEMS: Record<string, Problem> = {
  network: "download",
  unexpected_response: "download",
  hash_mismatch: "checksum",
  insufficient_disk: "disk",
  cancelled: "cancelled",
};

function problemOf(error: unknown): TranslationError {
  if (error instanceof TranslationError) return error;
  const code = (error as { code?: string } | null)?.code ?? "";
  return new TranslationError(PROBLEMS[code] ?? "failed");
}

export function createBergamot(makeWorker: () => Worker): TranslationEngine {
  let status: Promise<Status> | undefined;
  let known: Status | undefined;
  let running: { ask: (ask: Ask, transfer?: Transferable[]) => Promise<string[]>; stop: () => void; loaded: Set<string> } | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  /** One thing at a time: a translation must not find the engine replaced. */
  let turn: Promise<unknown> = Promise.resolve();

  const readStatus = () => {
    status = invoke<Status>("translate_status").then((answer) => (known = answer));
    status.catch(() => (status = undefined));
    return status;
  };

  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const result = turn.then(task).finally(() => {
      clearTimeout(idle);
      idle = setTimeout(stop, IDLE_MS);
    });
    turn = result.catch(() => {});
    return result;
  };

  const stop = () => {
    clearTimeout(idle);
    running?.stop();
    running = undefined;
  };

  /** A worker with the engine in it. Throws `unsupported` if it does not run. */
  const start = async () => {
    if (running) return running;
    const engine = await invoke<ArrayBuffer>("translate_file", { id: ENGINE, kind: ENGINE });
    const worker = makeWorker();
    const waiting = new Map<number, (answer: Answer) => void>();
    let asked = 0;
    const ask = (message: Ask, transfer: Transferable[] = []) =>
      new Promise<string[]>((resolve, reject) => {
        const id = ++asked;
        const settle = (answer: Answer) => {
          clearTimeout(timer);
          waiting.delete(id);
          if (answer.error === undefined) return resolve(answer.texts ?? []);
          // Whatever went wrong in there, its memory can't be relied on.
          stop();
          reject(new Error(answer.error));
        };
        const timer = setTimeout(() => settle({ id, error: "no answer" }), ANSWER_MS);
        waiting.set(id, settle);
        worker.postMessage({ id, ...message }, transfer);
      });
    worker.onmessage = ({ data }: MessageEvent<Answer>) => waiting.get(data.id)?.(data);
    worker.onerror = (event) => {
      event.preventDefault?.();
      for (const [id, settle] of [...waiting]) settle({ id, error: "the worker failed" });
    };
    running = { ask, stop: () => worker.terminate(), loaded: new Set() };
    try {
      await ask({ kind: "start", script: new URL(script, location.href).href, engine }, [engine]);
    } catch {
      throw new TranslationError("unsupported");
    }
    return running;
  };

  const pairStatus = (id: string) => known?.pairs.find((pair) => pair.id === id);

  const readModel = async (id: string): Promise<ModelFiles> => {
    const [from, to] = id.split(">");
    const { files, precision } = pairStatus(id)!;
    const bytes = await Promise.all(files.map((kind) => invoke<ArrayBuffer>("translate_file", { id, kind })));
    return { from, to, precision, files: files.map((kind, i) => ({ kind, bytes: bytes[i] })) };
  };

  const fetchOne = async (id: string, onProgress: (received: number) => void, signal: AbortSignal) => {
    signal.throwIfAborted();
    const cancel = () => void invoke("translate_download_cancel", { id });
    signal.addEventListener("abort", cancel);
    const onEvent = new Channel<{ event: string; downloaded?: number }>();
    onEvent.onmessage = (event) => event.downloaded !== undefined && onProgress(event.downloaded);
    try {
      await invoke("translate_download", { id, onEvent });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };

  return {
    async info(): Promise<EngineInfo> {
      const { locales, host } = await (status ?? readStatus());
      return { locales, host };
    },

    missing(from, to) {
      const pairs = pairsFor(from, to).map(pairStatus);
      if (!known || from === to || pairs.includes(undefined)) return null;
      const models = pairs.reduce((sum, pair) => sum + (pair!.installed ? 0 : pair!.download_bytes), 0);
      return models + (known.engine_installed ? 0 : known.engine_bytes);
    },

    async download(from, to, onProgress, signal) {
      try {
        const { engine_installed, engine_bytes } = await readStatus();
        let before = 0;
        if (!engine_installed) {
          // The small part first, and a try of it: where the engine does not
          // run, the models would be downloaded for nothing.
          await fetchOne(ENGINE, onProgress, signal);
          await inTurn(start);
          before = engine_bytes;
        }
        for (const id of pairsFor(from, to)) {
          const pair = pairStatus(id);
          if (!pair || pair.installed) continue;
          await fetchOne(id, (received) => onProgress(before + received), signal);
          before += pair.download_bytes;
        }
      } catch (error) {
        throw signal.aborted ? new TranslationError("cancelled") : problemOf(error);
      } finally {
        await readStatus().catch(() => {});
      }
    },

    translate(texts, from, to) {
      const pairs = pairsFor(from, to);
      return inTurn(async () => {
        try {
          if (running && new Set([...running.loaded, ...pairs]).size > 2) stop();
          const engine = await start();
          for (const pair of pairs) {
            if (engine.loaded.has(pair)) continue;
            const model = await readModel(pair);
            await engine.ask({ kind: "load", pair, model }, model.files.map((file) => file.bytes));
            engine.loaded.add(pair);
          }
          return await engine.ask({ kind: "translate", pairs, texts });
        } catch (error) {
          // A file that is gone or was changed: what is installed is asked anew.
          await readStatus().catch(() => {});
          throw problemOf(error);
        }
      });
    },

    packs(): LanguagePack[] {
      return (known?.pairs ?? [])
        .filter((pair) => pair.installed)
        .map(({ id, download_bytes }) => {
          const [from, to] = id.split(">");
          return { id, from, to, bytes: download_bytes };
        });
    },

    async remove(pack) {
      await inTurn(async () => {
        stop();
        await invoke("translate_delete", { id: pack });
      });
      await readStatus();
    },
  };
}

export const bergamot = createBergamot(
  // Not a module: see the worker.
  () => new Worker(new URL("./translate.worker.ts", import.meta.url)),
);
