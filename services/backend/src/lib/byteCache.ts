/**
 * A cache bounded by the bytes it holds. A limit on the number of entries says
 * little when one of them can be a thousand times the size of another.
 *
 * The entry used longest ago goes first. Each is handed out until its own time
 * is up, however often it is used.
 */
export interface ByteCache<V> {
  /** The value, or undefined when there is none or its time is up. */
  get(key: string): V | undefined;
  /** Keep `value`, which takes `bytes`, for `ttlMs`. One larger than the whole
   *  cache isn't kept. */
  set(key: string, value: V, bytes: number, ttlMs: number): void;
  clear(): void;
  /** Bytes held now, keys and bookkeeping included. */
  readonly bytes: number;
}

/** About what an entry takes besides its key and value. */
const ENTRY_BYTES = 200;

export function createByteCache<V>(maxBytes: number): ByteCache<V> {
  // In order of use: the one used longest ago comes first.
  const entries = new Map<string, { value: V; cost: number; until: number }>();
  let held = 0;

  const drop = (key: string): void => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    held -= entry.cost;
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (Date.now() >= entry.until) {
        drop(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, bytes, ttlMs) {
      drop(key);
      const cost = bytes + key.length * 2 + ENTRY_BYTES;
      if (cost > maxBytes) return;
      entries.set(key, { value, cost, until: Date.now() + ttlMs });
      held += cost;
      for (const oldest of entries.keys()) {
        if (held <= maxBytes) break;
        drop(oldest);
      }
    },
    clear() {
      entries.clear();
      held = 0;
    },
    get bytes() {
      return held;
    },
  };
}
