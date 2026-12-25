/**
 * `s` without any run of the characters in `chars` at its end. Linear:
 * `s.replace(/\/+$/, "")` restarts the scan at every character of a long run,
 * which costs time quadratic in the run's length (seconds for a 128 KB string).
 */
export function trimTrailing(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1])) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}
