import { RAIL_PER_PERSON } from "./params.js";

/** The same items, with what one person has too many of moved to the end. So
 *  somebody busy fills a rail only when nobody else has anything for it. */
export function roomForOthers<T>(items: T[], personOf: (item: T) => string): T[] {
  const seen = new Map<string, number>();
  const first: T[] = [];
  const surplus: T[] = [];
  for (const item of items) {
    const person = personOf(item);
    const nth = (seen.get(person) ?? 0) + 1;
    seen.set(person, nth);
    (nth <= RAIL_PER_PERSON ? first : surplus).push(item);
  }
  return [...first, ...surplus];
}
