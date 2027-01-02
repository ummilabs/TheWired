import type { AlignedMemory, Bergamot, BlockingService, LoadBergamot, TranslationModel } from "./vendor/bergamot-translator";
import type { Answer, Ask, Asked, ModelFiles } from "./protocol";

/**
 * Runs the engine, off the main thread. It is handed every byte it uses and
 * asks the network for nothing.
 *
 * A classic worker, so nothing but types may be imported here. The engine's
 * script has to run in sloppy mode: in a module WebKit turns its calls from
 * WASM through JavaScript to WASM into tail calls, which spoils their
 * arguments, and the translations come out empty or as one word over and over.
 */
declare function importScripts(url: string): void;
declare const loadBergamot: LoadBergamot;

/** Where each kind of file has to start in memory. */
const ALIGNMENT: Record<string, number> = { model: 256 };

// How Firefox runs the same models: one beam, and no stored history of texts.
const CONFIG = {
  "beam-size": 1,
  normalize: "1.0",
  "word-penalty": 0,
  "max-length-break": 128,
  "mini-batch-words": 1024,
  workspace: 128,
  "max-length-factor": "2.0",
  "skip-cost": true,
  "cpu-threads": 0,
  quiet: true,
  "quiet-translation": true,
  alignment: "soft",
};

let engine: Bergamot;
let service: BlockingService;
const models = new Map<string, TranslationModel>();

function start(script: string, wasmBinary: ArrayBuffer): Promise<void> {
  importScripts(script);
  return new Promise((resolve, reject) => {
    // The engine starts in promises of its own and tells nobody when one fails.
    self.addEventListener("unhandledrejection", (event) => reject(event.reason));
    const loading = loadBergamot({
      wasmBinary,
      INITIAL_MEMORY: 41_943_040,
      print: () => {},
      printErr: () => {},
      onAbort: reject,
      // Called before `loadBergamot` has returned.
      onRuntimeInitialized: () =>
        setTimeout(() => {
          engine = loading;
          service = new engine.BlockingService({ cacheSize: 0 });
          resolve();
        }),
    });
  });
}

function load(pair: string, { from, to, precision, files }: ModelFiles): void {
  const vocabs = new engine.AlignedMemoryList();
  const memory: Record<string, AlignedMemory> = {};
  for (const { kind, bytes } of files) {
    const held = new engine.AlignedMemory(bytes.byteLength, ALIGNMENT[kind] ?? 64);
    held.getByteArrayView().set(new Uint8Array(bytes));
    if (kind.endsWith("vocab")) vocabs.push_back(held);
    else memory[kind] = held;
  }
  const config = Object.entries({ ...CONFIG, "gemm-precision": precision })
    .map(([name, value]) => `${name}: ${value}\n`)
    .join("");
  models.set(pair, new engine.TranslationModel(from, to, config, memory.model, memory.lex ?? null, vocabs, null));
}

function translate(pairs: string[], texts: string[]): string[] {
  const messages = new engine.VectorString();
  const options = new engine.VectorResponseOptions();
  for (const text of texts) {
    messages.push_back(text);
    options.push_back({ qualityScores: false, alignment: false, html: false });
  }
  const [first, second] = pairs.map((pair) => models.get(pair)!);
  const answers = second
    ? service.translateViaPivoting(first, second, messages, options)
    : service.translate(first, messages, options);
  const translated = texts.map((_, i) => answers.get(i).getTranslatedText());
  for (const held of [messages, options, answers]) held.delete();
  return translated;
}

async function answer(ask: Ask): Promise<string[] | undefined> {
  if (ask.kind === "start") await start(ask.script, ask.engine);
  else if (ask.kind === "load") load(ask.pair, ask.model);
  else return translate(ask.pairs, ask.texts);
}

self.onmessage = async ({ data }: MessageEvent<Asked>) => {
  const reply = (message: Omit<Answer, "id">) => self.postMessage({ id: data.id, ...message });
  try {
    reply({ texts: await answer(data) });
  } catch (error) {
    reply({ error: String(error) });
  }
};
