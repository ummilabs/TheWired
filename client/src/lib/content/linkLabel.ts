/**
 * What the label of a `[label](url)` link may say. The label is the sender's
 * word for where the link leads, so one that reads as a site's address must
 * not cover a link to another site. The host printed after the label is what
 * the reader can rely on; this keeps the label from contradicting it.
 *
 * Used by the message block parser (`messageBlocks.ts`) and, for articles and
 * AI answers, by `remarkRealHost.ts`; all of them load on demand. Pure.
 */

/** Nothing is drawn for these, or as good as nothing. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\u0000-\u0008\u000E-\u001F\u007F-\u009F]/gu;
/** Spaces too narrow to be seen as a gap. */
const THIN_SPACE = /[\u2005-\u200A\u202F\u205F]/g;
/** Inline marks, which are not drawn (or a backslash in front of one). */
const MARKS = /[*_~`|\\]/g;
/** Characters of other scripts that look like a full stop between letters. */
const DOT_LOOKALIKE = /(?<=[a-z0-9])[\u0660\u06F0\u0701\u0702\u3002\uA4F8\uA60E](?=[a-z0-9])/gi;

/** A label with nothing in it that moves other characters: no direction
 *  controls, no run of spaces that pushes the host away. */
export function labelText(label: string): string {
  return label.replace(/\p{Bidi_Control}/gu, "").replace(/\s+/g, " ").trim();
}

/** Text as a reader sees it, for looking for an address in it. Pass the text
 *  as it was written: `labelText` turns a thin space into a full one. */
export function seenText(value: string): string {
  return value
    .replace(THIN_SPACE, "")
    .replace(INVISIBLE, "")
    .normalize("NFKC")
    .replace(MARKS, "")
    .replace(DOT_LOOKALIKE, ".")
    .replace(/\.\p{M}+/gu, ".");
}

/** The end of what has been written so far: the characters a label would
 *  continue, or nothing after white space or closing punctuation. */
export function lastWord(seen: string): string {
  const word = seen.slice(-512).split(/\s/).pop() ?? "";
  return /[\p{Pe}\p{Pf},;!"']$/u.test(word) ? "" : word;
}

/** Endings of file names that are no top-level domain: "Node.js" and
 *  "setup.exe" cannot be the address of a site. ("README.md" can.) */
const FILE_ENDINGS = new Set(
  (
    "js jsx mjs cjs ts tsx json txt pdf exe dmg msi deb rpm apk ipa appimage css scss html htm xml yml yaml toml " +
    "ini conf log csv doc docx xls xlsx ppt pptx png jpg jpeg gif svg webp mp3 mp4 wav flac ogg webm gz iso"
  ).split(" "),
);

/** Every site name in a text: "see github.com/login" has "github.com". */
function siteNames(seen: string): string[] {
  return seen
    .split(/[^\p{L}\p{M}\p{N}.-]+|\.{2,}/u)
    .map((part) => part.replace(/^[.-]+/, "").replace(/[.-]+$/, ""))
    .filter((part) => {
      const ending = /[^.]\.(\p{L}[\p{L}\p{M}\p{N}-]+)$/u.exec(part)?.[1];
      return !!ending && !FILE_ENDINGS.has(ending.toLowerCase());
    });
}

/** A site's name as the browser reads it, without "www.". */
function siteOf(name: string): string | null {
  try {
    return new URL(`https://${name}`).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** Whether a text (`seenText`) reads as the address of a site other than `host`. */
export function namesAnotherSite(seen: string, host: string): boolean {
  const names = siteNames(seen);
  if (names.length === 0) return seen.includes("://");
  const own = siteOf(host);
  return names.some((name) => siteOf(name) !== own);
}

/** Someone's profile name as part of a label, or null when it reads as the
 *  address of another site: the name is not the sender's text, but it can be
 *  the sender's doing. */
export function nameInLabel(name: string, host: string): string | null {
  const seen = seenText(name);
  return seen.trim() && !namesAnotherSite(seen, host) ? labelText(name) : null;
}
