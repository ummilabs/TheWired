import { engineCode, isNearReader } from "./languages";
import type { Guess } from "./eldDetector";

/** Fewer letters than this say too little. */
const ENOUGH = 20;
/** Where the reader's own language could be taken for the one that was found. */
const ENOUGH_NEAR_READER = 60;

/** Scripts that one language is written in, or nearly. A few letters do. */
const SCRIPTS: [language: string, letters: RegExp][] = [
  ["ja", /[\p{Script=Hiragana}\p{Script=Katakana}]/gu],
  ["ko", /\p{Script=Hangul}/gu],
  ["th", /\p{Script=Thai}/gu],
  ["he", /\p{Script=Hebrew}/gu],
  ["el", /\p{Script=Greek}/gu],
  ["ta", /\p{Script=Tamil}/gu],
  ["te", /\p{Script=Telugu}/gu],
  ["kn", /\p{Script=Kannada}/gu],
  ["ml", /\p{Script=Malayalam}/gu],
  ["gu", /\p{Script=Gujarati}/gu],
];
const ENOUGH_OF_A_SCRIPT = 5;
const HAN = /\p{Script=Han}/gu;

// Characters that are written one way in the mainland and another in Taiwan
// and Hong Kong, out of the most frequent ones.
const SIMPLIFIED = /[们这说国时来对会学为发经过还后进动现开关长问间话见觉让给从东车马鱼鸟电应该谁请谢爱听写读买卖钱银网头实体]/gu;
const TRADITIONAL = /[們這說國時來對會學為發經過還後進動現開關長問間話見覺讓給從東車馬魚鳥電應該誰請謝愛聽寫讀買賣錢銀網頭實體]/gu;

/** What is written in Malay and not in Indonesian. The two are one to the detector. */
const MALAY = /\b(?:awak|kerana|sahaja|ialah|kereta|bahawa|hendak|encik|boleh tak|nak|korang)\b/i;

const count = (text: string, letters: RegExp) => text.match(letters)?.length ?? 0;

/**
 * The language of `words`, when it is certain enough to offer a translation to
 * somebody who reads `readers`. To offer none is the small mistake, and an
 * offer under a post they can read is the large one.
 */
export function detectLanguage(words: string, readers: readonly string[], guess: Guess): string | null {
  const letters = count(words, /\p{L}/gu);

  // One such character says as much as two letters.
  const han = count(words, HAN);
  for (const [language, script] of SCRIPTS) {
    const own = count(words, script);
    const withHan = language === "ja" && own > 1 ? own + han : own;
    if (withHan >= ENOUGH_OF_A_SCRIPT && withHan * 3 > letters) return language;
  }
  if (han >= ENOUGH_OF_A_SCRIPT && han * 3 > letters) {
    // A short Japanese line can be all in Chinese characters.
    if (readers.includes("ja") && han < ENOUGH) return null;
    return count(words, TRADITIONAL) > count(words, SIMPLIFIED) ? "zh-Hant" : "zh-Hans";
  }

  if (letters < ENOUGH) return null;
  const found = guess(words);
  if (found === null) return null;
  const language = found === "ms" && !MALAY.test(words) ? "id" : engineCode(found);
  return isNearReader(readers, language) && letters < ENOUGH_NEAR_READER ? null : language;
}
