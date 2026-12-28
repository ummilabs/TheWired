/** What puts a listed space where it is. Pure; the numbers are in params.ts. */
import { SPACE_SCORE, TRENDING } from "./params.js";
import { ageDecay, satsPoints } from "./trending.js";

export interface SpaceStats {
  memberCount: number;
  /** The last day, without people who are banned from the space. */
  activeMembers24h: number;
  messagesLast24h: number;
  /** People who zapped something in the space, and what they paid. */
  zapCount24h: number;
  zapSats24h: number;
  /** Milliseconds. */
  createdAt: number;
}

/** A whole number, `now` in milliseconds. */
export function spaceScore(space: SpaceStats, now: number): number {
  const { points, messagesPerActiveMember, sats, newness } = SPACE_SCORE;
  const messages = Math.min(space.messagesLast24h, space.activeMembers24h * messagesPerActiveMember);
  const paid = Math.min(space.zapSats24h, space.zapCount24h * TRENDING.sats.perPerson);
  return Math.round(
    points.member * Math.sqrt(space.memberCount) +
      points.activeMember * Math.sqrt(space.activeMembers24h) +
      points.message * Math.sqrt(messages) +
      points.zapper * Math.sqrt(space.zapCount24h) +
      sats * satsPoints(paid) +
      newness.points * ageDecay(space.createdAt / 1000, now / 1000, newness),
  );
}
