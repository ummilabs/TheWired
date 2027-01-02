import { eld } from "eld/extrasmall";

/** The language of a text, or null when it can't be told for sure. */
export type Guess = (text: string) => string | null;

/**
 * Counts letter groups against a table of 60 languages (about 1 MB, so this
 * module is only ever imported on demand). Nothing leaves the computer.
 */
export const guess: Guess = (text) => {
  const result = eld.detect(text);
  return result.isReliable() ? result.language : null;
};
