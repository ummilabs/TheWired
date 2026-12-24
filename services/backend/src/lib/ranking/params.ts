/**
 * Every number the rankings are made of: what trends
 * (workers/trendingComputer.ts) and the order of listed spaces
 * (services/discoveryService.ts). They live here and nowhere else.
 *
 * Two rules stand behind them:
 *  - People count, not events. A key costs nothing and an event even less, so a
 *    thousand reactions, plays or one-sat zaps by one person are one person.
 *  - Nobody fills a list alone, however busy or popular they are.
 */

/**
 * A person counts once our relay has known them this long. A crowd of keys made
 * for the occasion then moves nothing, and one prepared in advance has to be
 * kept for days first.
 */
export const ESTABLISHED_AFTER_HOURS = 72;

export const TRENDING = {
  /** What people did in this window decides; what they did before it is over. */
  windowHours: 24,
  /** Posts in a list. There is one per kind. */
  listSize: 100,
  /**
   * Points for what one person did. n people give √n times as much: the tenth
   * reaction says less than the first, and a post that was zapped, discussed
   * and played beats one that is loud in a single way.
   */
  points: { zap: 10, comment: 5, repost: 4, reaction: 3, play: 2 },
  /**
   * The amount adds log2(1 + sats / unit) points, and what one person paid
   * counts up to a limit: a receipt can be forged, a crowd of established
   * payers is harder.
   */
  sats: { unit: 21, perPerson: 10_000 },
  /** Age takes points away: 1 / (1 + age / scale)^power. */
  age: { scaleHours: 24, power: 1.5 },
  /**
   * An author's second post in a list keeps `(1 - floor) * decay + floor` of its
   * points, the third less again, never under `floor`; no more than `maxPosts`
   * get in at all.
   */
  author: { maxPosts: 5, decay: 0.5, floor: 0.25 },
} as const;

/**
 * The order of listed spaces. As above, n people give √n times the points of
 * one. The numbers are set so that a space of the usual size (25 members, 9 of
 * them active, 25 messages, 4 zappers) scores what it did when each of them
 * counted in full; only a crowd is worth less.
 */
export const SPACE_SCORE = {
  points: { member: 10, activeMember: 15, message: 5, zapper: 20 },
  /** Messages that count per active member: one person writing all day, or a
   *  bot, does not make a busy space. */
  messagesPerActiveMember: 10,
  /** Times log2(1 + sats / TRENDING.sats.unit). */
  sats: 2,
  /** What a space gets on its first day, and how that fades (the curve above). */
  newness: { points: 50, scaleHours: 7 * 24, power: 1.5 },
} as const;

/** On a rail that is ordered by date: how many by one person keep their place.
 *  What they have beyond that goes to the end. */
export const RAIL_PER_PERSON = 3;
