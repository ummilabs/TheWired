/**
 * Answers given for want of a better one.
 *
 * When a lookup can't be made (the database fails, or too many relay lookups
 * are running), a share page says what it says for something that isn't there,
 * so nobody can tell the two apart. That answer holds for the moment only, and
 * no cache may keep it: the routes compare the count before and after.
 *
 * Counted for the whole process, not per request. A page built beside a
 * stopgap isn't kept either, which costs little and gives away nothing about
 * whose lookup failed.
 */
let given = 0;

/** A lookup couldn't be made, and is answered as if it had found nothing. */
export function noteStopgap(): void {
  given += 1;
}

/** For a `catch`: `value` in place of what couldn't be read. */
export function stopgap<T>(value: T): () => T {
  return () => {
    noteStopgap();
    return value;
  };
}

/** How many there have been since the process started. */
export function stopgapsGiven(): number {
  return given;
}
