/**
 * Who counts. A key costs nothing, so a like by anybody says nothing. Follow
 * lists say who is a person to other people, and that is hard to fake:
 *
 *  - only lists of the seeds, and of accounts that two seeds follow, are read at
 *    all. A thousand new keys that follow each other are never looked at, and
 *    one seed that is taken over brings nobody in;
 *  - each of these lists gives a vote to everybody on it, in parts when it is a
 *    long one. An account needs several votes to count, and many to count in
 *    full. So whoever buys five accounts has five votes at most for any key of
 *    theirs, which is a third of a person, and for a few hundred keys.
 *
 * Pure. Accounts are numbers while this runs: a million follows as strings
 * would take a hundred megabytes.
 */
import { createHash } from "node:crypto";
import { TRUST } from "./params.js";

export interface Person {
  pubkey: string;
  weight: number;
  followers: number;
}

export class FollowGraph {
  private readonly indexOf = new Map<string, number>();
  private readonly names: string[] = [];
  private readonly lists = new Map<number, Uint32Array>();

  private index(pubkey: string): number {
    let i = this.indexOf.get(pubkey);
    if (i === undefined) {
      i = this.names.length;
      this.indexOf.set(pubkey, i);
      this.names.push(pubkey);
    }
    return i;
  }

  /** Somebody's whole list. Following oneself, or somebody twice, counts for
   *  nothing, and so does a list that is too long to mean anything. */
  add(pubkey: string, follows: Iterable<string>): void {
    const self = this.index(pubkey);
    const unique = new Set<number>();
    for (const followed of follows) {
      const i = this.index(followed);
      if (i !== self) unique.add(i);
      if (unique.size > TRUST.maxFollows) {
        this.lists.delete(self);
        return;
      }
    }
    this.lists.set(self, Uint32Array.from(unique));
  }

  get listCount(): number {
    return this.lists.size;
  }

  /** Everybody who counts, those with the most votes first. */
  people(seeds: readonly string[]): Person[] {
    if (seeds.length === 0) return [];
    const start = new Set(seeds.map((s) => this.index(s)));
    const size = this.names.length;
    const bySeeds = new Uint16Array(size);
    for (const seed of start) for (const i of this.lists.get(seed) ?? []) bySeeds[i] += 1;
    const inRing = (i: number) => start.has(i) || bySeeds[i] >= ringSeeds(seeds.length);

    const followers = new Uint32Array(size);
    const votes = new Float64Array(size);
    for (const [from, list] of this.lists) {
      if (!inRing(from)) continue;
      const vote = Math.min(1, TRUST.votesPerList / list.length);
      for (const to of list) {
        followers[to] += 1;
        votes[to] += vote;
      }
    }
    // Somebody the seeds chose is somebody, however few others know them.
    for (let i = 0; i < size; i++) if (inRing(i)) votes[i] = Math.max(votes[i], TRUST.minVotes);

    const counts: number[] = [];
    // A hair less: a third three times is not quite one.
    for (let i = 0; i < size; i++) if (votes[i] >= TRUST.minVotes - 1e-9) counts.push(i);
    return counts
      .sort((a, b) => Number(start.has(b)) - Number(start.has(a)) || votes[b] - votes[a])
      .slice(0, TRUST.maxPeople)
      .map((i) => ({
        pubkey: this.names[i],
        weight: start.has(i) ? 1 : Math.min(1, votes[i] / TRUST.fullVotes) ** TRUST.power,
        followers: followers[i],
      }));
  }
}

const ringSeeds = (seeds: number) => (seeds < TRUST.bigCircle ? 1 : TRUST.ringSeeds);

/** Whose lists to read, given the seeds' own: those most seeds follow first. */
export function secondRing(seeds: readonly string[], seedLists: ReadonlyMap<string, readonly string[]>): string[] {
  const counts = new Map<string, number>();
  for (const follows of seedLists.values()) {
    for (const pubkey of new Set(follows)) counts.set(pubkey, (counts.get(pubkey) ?? 0) + 1);
  }
  const known = new Set(seeds);
  return [...counts]
    .filter(([pubkey, n]) => !known.has(pubkey) && n >= ringSeeds(seeds.length))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([pubkey]) => pubkey)
    .slice(0, TRUST.maxLists - seeds.length);
}

/** A name for these start accounts under these rules. */
export const circleOf = (seeds: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify([[...seeds].sort(), TRUST])).digest("hex").slice(0, 16);

/** Is a new result plausible next to the one in use? One from other start
 *  accounts or other rules has nothing to be compared with. */
export function isPlausible(next: number, inUse: number, sameCircle = true): boolean {
  return next >= TRUST.minPeople && (!sameCircle || next >= inUse * TRUST.maxShrink);
}

/** Follow lists as stored: 32 bytes an account. */
export const packKeys = (keys: readonly string[]): Buffer => Buffer.from(keys.join(""), "hex");
export function unpackKeys(packed: Uint8Array): string[] {
  const bytes = Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
  // Each from its own bytes: a piece cut out of one long string would keep the
  // whole of it in memory.
  return Array.from({ length: Math.floor(bytes.length / 32) }, (_, i) => bytes.toString("hex", i * 32, (i + 1) * 32));
}
