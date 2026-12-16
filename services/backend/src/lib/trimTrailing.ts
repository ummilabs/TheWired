/**
 * `s` without any run of `ch` at its end. Linear: `s.replace(/\/+$/, "")`
 * restarts the scan at every character of a long run, which costs time
 * quadratic in the run's length (seconds for a 128 KB string).
 */
export function trimTrailing(s: string, ch: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ch) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}
