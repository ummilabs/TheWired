/**
 * When a track or project was released: its first publication
 * (`published_at`, kept across edits), else the time of the version held, all
 * a release from before the tag carries. Use it to order and date releases, so
 * an edit does not look new; comparing versions of one address stays on
 * `createdAt`.
 */
export function releasedAt(item: { publishedAt?: number; createdAt: number }): number {
  return item.publishedAt ?? item.createdAt;
}
