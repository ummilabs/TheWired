import { parseInlineMarkdown } from "@/lib/content/parseInlineMarkdown";
import { keep, mark, MARK, references } from "./keep";
import { TranslationError } from "./types";

type Translate = (texts: string[]) => Promise<string[]>;

/**
 * Translates the words of a post and leaves the rest as it is: line breaks,
 * list marks, and everything that `keep` takes out.
 *
 * What is kept stands in the sentence as `@user0`, `@user1`, …, so that the
 * engine can put it where it belongs in the other language. Its models know
 * such a name as something to copy; other marks that were tried got lost in
 * one language or another. Whether each came through once is checked. Where it
 * did not, the words around them are translated piece by piece, which costs a
 * little of the sense and nothing of the links.
 */
export async function translateText(content: string, translate: Translate): Promise<string> {
  const { text, kept } = keep(content);
  const spoilers: string[] = [];
  const withSpoilersOut = text.replace(SPOILER, (_, inner: string) => {
    spoilers.push(inner);
    return mark(kept.length + spoilers.length - 1);
  });

  const lines = [...withSpoilersOut.split("\n"), ...spoilers].map(readLine);
  for (const careful of [false, true]) {
    await translateLines(lines, translate, careful);
    const texts = lines.map((line) => line.before + line.translated + line.after);
    const hidden = texts.splice(texts.length - spoilers.length, spoilers.length);
    const result = fill(texts.join("\n"), [...kept, ...hidden.map((inner) => `||${fill(inner, kept)}||`)]);
    // The app reads the result the way it reads a post. It must find the same
    // links, mentions and tags in it, and no others.
    if (references(result).join("\n") === references(content).join("\n")) return result;
  }
  throw new TranslationError("failed");
}

const SPOILER = /\|\|(.+?)\|\|/g;
const EMPHASIS = /\*{1,3}|~~|(?<!\w)_{1,3}|_{1,3}(?!\w)/g;
const LETTER = /\p{L}/u;

interface Line {
  before: string;
  core: string;
  after: string;
  translated: string;
}

/** What stands at either end of a line needs no place in the sentence. */
function readLine(line: string): Line {
  const before = /^(?:\s|\uE000\d+\uE001|#{1,6} |[-*•>] |\d{1,3}[.)] )*/.exec(line)![0];
  const rest = line.slice(before.length);
  // Read from the end: a search for it would start at every space.
  const ending = /^(?:\s|\uE001\d+\uE000)*/.exec(rest.split("").reverse().join(""))![0].length;
  const core = rest.slice(0, rest.length - ending);
  const after = rest.slice(core.length);
  return { before, core, after, translated: core };
}

const plain = (line: Line) => line.core.replace(EMPHASIS, "");

async function translateLines(lines: Line[], translate: Translate, careful: boolean): Promise<void> {
  const open = new Set(lines.filter((line) => LETTER.test(line.core)));
  const attempt = async (cores: [Line, string][]) => {
    const tries = cores.map(([, core]) => toNames(core));
    const answers = await ask(translate, tries.map((name) => name.text));
    cores.forEach(([line], i) => {
      const result = fromNames(answers[i], tries[i]);
      if (result === null) return;
      line.translated = result;
      open.delete(line);
    });
  };
  if (!careful) {
    await attempt([...open].map((line) => [line, line.core]));
    // Bold and italic marks can get lost on the way. Then it goes without them.
    await attempt([...open].map((line): [Line, string] => [line, plain(line)]).filter(([line, core]) => core !== line.core));
  }

  const rest = [...open];
  const pieces = rest.map((line) => plain(line).split(/(\uE000\d+\uE001)/));
  const words = pieces.flat().filter((piece) => LETTER.test(piece));
  const answers = await ask(translate, words.map((word) => word.trim()));
  const answer = new Map(words.map((word, i) => [word, answers[i]]));
  rest.forEach((line, i) => {
    line.translated = pieces[i]
      .map((piece) => {
        const translated = answer.get(piece);
        if (translated === undefined) return piece;
        // Words that come back as a link, or as nothing, stay as they were.
        const usable = LETTER.test(translated) && isPlain(translated, piece);
        return usable ? /^\s*/.exec(piece)![0] + translated.trim() + /\s*$/.exec(piece)![0] : piece;
      })
      .join("");
  });
}

async function ask(translate: Translate, texts: string[]): Promise<string[]> {
  if (texts.length === 0) return [];
  const answers = await translate(texts);
  if (answers.length !== texts.length) throw new TranslationError("failed");
  return answers;
}

interface Named {
  text: string;
  /** The mark that each name stands for. */
  marks: string[];
}

function toNames(core: string): Named {
  const marks: string[] = [];
  const text = core.replace(MARK, (found) => `@user${marks.push(found) - 1}`);
  return { text, marks };
}

/** The translation with its marks back in place, or null when it can't be used. */
function fromNames(answer: string, { text, marks }: Named): string | null {
  const seen = new Set<number>();
  let sound = LETTER.test(answer.replace(NAME, "")) && answer.length < text.length * 12 + 100;
  const result = answer.replace(NAME, (_, digits: string) => {
    const index = Number(digits);
    // A digit that stood right behind a name has become part of it.
    if (index >= marks.length || seen.has(index) || digits !== String(index)) sound = false;
    seen.add(index);
    return marks[index] ?? "";
  });
  if (!sound || seen.size !== marks.length || emphasisOf(result) !== emphasisOf(text)) return null;
  return isPlain(result, text) ? result.trim() : null;
}

const NAME = /@user(\d+)/g;

/** What is bold, italic and so on, as the app will draw it. Marks that came
 *  through with a space inside them, or without the other one, count as lost. */
function emphasisOf(text: string): string {
  const tokens = parseInlineMarkdown(text);
  const stray = tokens.some((token) => token.type === "plain" && /\*\*|~~/.test(token.text));
  const styled = tokens.filter((token) => token.type !== "plain");
  return stray || styled.some(({ text: inner }) => inner !== inner.trim()) ? "broken" : styled.map(({ type }) => type).join(" ");
}

/** A model must not write a link, a tag, code or a spoiler of its own. */
function isPlain(translated: string, original: string): boolean {
  const marksOf = (from: string) => from.match(/`|\|\||@(?!user\d)|\]\(/g)?.length ?? 0;
  return references(translated).length === 0 && marksOf(translated) <= marksOf(original);
}

/** Puts what was kept back, with room around it where it would run into a word. */
function fill(text: string, kept: string[]): string {
  return text.replace(MARK, (found, digits: string, at: number) => {
    const value = kept[Number(digits)];
    if (value === undefined) return "";
    const before = text[at - 1] ?? " ";
    const rest = text.slice(at + found.length);
    // The app ends a link at the next space, less one sign at the end of it.
    const runsOn = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
      ? !/^[.,]*[^\w/]?[.,]*(?:\s|$)/.test(rest)
      : /^[\p{L}\p{N}_]/u.test(rest);
    return `${/\w/.test(before) && /^[\w#@:]/.test(value) ? " " : ""}${value}${runsOn ? " " : ""}`;
  });
}
