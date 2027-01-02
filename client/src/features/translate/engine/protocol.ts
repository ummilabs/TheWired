/** What goes between `bergamot.ts` and its worker. */

/** A language pair's files, in the order the engine takes them. */
export interface ModelFiles {
  from: string;
  to: string;
  precision: string;
  files: { kind: string; bytes: ArrayBuffer }[];
}

export type Ask =
  | { kind: "start"; script: string; engine: ArrayBuffer }
  | { kind: "load"; pair: string; model: ModelFiles }
  /** One pair, or two: the first into English and the second out of it. */
  | { kind: "translate"; pairs: string[]; texts: string[] };

export type Asked = Ask & { id: number };
export type Answer = { id: number; texts?: string[]; error?: string };
