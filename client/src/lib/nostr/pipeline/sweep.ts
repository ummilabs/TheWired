/** Pure: pick the ids to evict. Returns the oldest ids (by `createdAt`, oldest
 *  first) NOT referenced by any secondary index (or the editedMessages map),
 *  capped at the amount needed to reach `target`. `ids` may be in any order: the
 *  entity store keeps arrival order, and only the unreferenced ids are sorted.
 *  Exported for tests. Returns [] when at/under `softCap`. */
export function computeSweep(
  ids: readonly string[],
  indices: ReadonlyArray<Record<string, string[]>>,
  editedMessages: Record<string, string>,
  softCap: number,
  target: number,
  createdAt: (id: string) => number,
): string[] {
  if (ids.length <= softCap) return [];
  const referenced = new Set<string>();
  for (const index of indices) {
    for (const key in index) {
      const list = index[key];
      for (let i = 0; i < list.length; i++) referenced.add(list[i]);
    }
  }
  // Edit events are referenced via editedMessages, not a string[] index.
  for (const originalId in editedMessages) {
    referenced.add(originalId);
    referenced.add(editedMessages[originalId]);
  }
  const need = ids.length - target;
  return ids
    .filter((id) => !referenced.has(id))
    .sort((a, b) => createdAt(a) - createdAt(b))
    .slice(0, need);
}
