/** What the app uses of the engine's interface. Everything it makes lives in
 *  the engine's memory until `delete()`. */
interface Owned {
  delete(): void;
}
export interface AlignedMemory extends Owned {
  getByteArrayView(): Uint8Array;
}
export interface Vector<T> extends Owned {
  push_back(item: T): void;
  get(index: number): T;
  size(): number;
}
export type TranslationModel = Owned;
export interface BlockingService extends Owned {
  translate(model: TranslationModel, texts: Vector<string>, options: Vector<object>): Vector<TranslatedText>;
  translateViaPivoting(
    first: TranslationModel,
    second: TranslationModel,
    texts: Vector<string>,
    options: Vector<object>,
  ): Vector<TranslatedText>;
}
export interface TranslatedText extends Owned {
  getTranslatedText(): string;
}
export interface Bergamot {
  AlignedMemory: new (bytes: number, alignment: number) => AlignedMemory;
  AlignedMemoryList: new () => Vector<AlignedMemory>;
  TranslationModel: new (
    from: string,
    to: string,
    config: string,
    model: AlignedMemory,
    lex: AlignedMemory | null,
    vocabs: Vector<AlignedMemory>,
    quality: null,
  ) => TranslationModel;
  BlockingService: new (options: { cacheSize: number }) => BlockingService;
  VectorString: new () => Vector<string>;
  VectorResponseOptions: new () => Vector<object>;
}
/** What the script puts in the worker's global scope. */
export type LoadBergamot = (options: {
  wasmBinary: ArrayBuffer;
  INITIAL_MEMORY: number;
  print: (line: string) => void;
  printErr: (line: string) => void;
  onAbort: (reason: unknown) => void;
  onRuntimeInitialized: () => void;
}) => Bergamot;
