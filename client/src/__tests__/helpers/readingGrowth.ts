/** Tests run in Node; the client's own code has no types for it. */
declare const process: { cpuUsage(since?: { user: number; system: number }): { user: number; system: number } };

const SMALL = 10_000;
const LARGE = 80_000;

/**
 * How many times more work a message of 80,000 characters is to read than one
 * of 10,000: about 8 when the work grows with the message, about 64 when the
 * text is searched again from every mark in it. (A message on the app's relay
 * can hold 100,000.)
 *
 * Counted in processor time: a limit in milliseconds, or a clock, would fail
 * on a busy machine and let a slow reading through on a fast one.
 */
export function readingGrowth(message: (size: number) => string, read: (text: string) => unknown): number {
  const work = (text: string) => {
    let least = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = process.cpuUsage();
      read(text);
      const { user, system } = process.cpuUsage(start);
      least = Math.min(least, (user + system) / 1000);
    }
    return least;
  };
  const small = work(message(SMALL));
  const large = work(message(LARGE));
  // Too short to notice, whatever it grows like. The NIP-27 parser takes about
  // 100 ms for a message of nothing but "#".
  return large < 120 ? 0 : large / small;
}

/**
 * Above this, the reading is quadratic. On an overloaded machine a steady one
 * was measured at up to 31, and the quadratic ones this was written for at 53
 * and more.
 */
export const STEADY = 40;

/** For a test that uses it: room for a slow machine, and for one odd reading. */
export const GROWTH_TEST = { timeout: 30_000, retry: 2 };
