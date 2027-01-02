/**
 * Language codes as the engine names them: a plain code (`es`), and for
 * Chinese the script with it (`zh-Hans`, `zh-Hant`).
 */

const OTHER_NAMES = new Map([["no", "nb"], ["nn", "nb"], ["iw", "he"], ["in", "id"], ["fil", "tl"], ["sh", "sr"]]);

/** `es-MX` → `es`, `zh-TW` → `zh-Hant`, `no` → `nb`. */
export function engineCode(locale: string): string {
  const [language, ...rest] = locale.toLowerCase().split(/[-_.@]/);
  if (language === "zh") {
    // A script that is named counts for more than the region.
    const hant = !rest.includes("hans") && rest.some((part) => ["hant", "tw", "hk", "mo"].includes(part));
    return hant ? "zh-Hant" : "zh-Hans";
  }
  return OTHER_NAMES.get(language) ?? language;
}

/** Who reads one of these reads the others. */
const TWINS = [
  ["da", "nb"],
  ["id", "ms"],
  ["bs", "hr", "sr"],
  ["zh-Hans", "zh-Hant"],
];

/** These are easily taken for one another in a short text. */
const NEIGHBOURS = [
  ["da", "nb", "sv"],
  ["cs", "sk", "sl"],
  ["bs", "hr", "sr", "sl"],
  ["es", "pt", "ca", "gl", "it"],
  ["ru", "uk", "be", "bg", "sr"],
  ["ar", "fa", "ur", "ug"],
  ["az", "tr"],
  ["et", "fi"],
];

const together = (groups: string[][], a: string, b: string) =>
  groups.some((group) => group.includes(a) && group.includes(b));

export function reads(readers: readonly string[], language: string): boolean {
  return readers.some((reader) => reader === language || together(TWINS, reader, language));
}

/** Whether `language` could be one that the reader reads, mistaken for it. */
export function isNearReader(readers: readonly string[], language: string): boolean {
  return readers.some((reader) => together(NEIGHBOURS, reader, language));
}

const names = new Intl.DisplayNames(["en"], { type: "language", fallback: "code" });

/** The name in the app's own language, like every other word in it. */
export function languageName(code: string): string {
  return names.of(code) ?? code;
}
