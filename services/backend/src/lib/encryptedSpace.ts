/**
 * An encrypted space, told by its id (docs/E2EE_SPACES.md §5.4). What its
 * members post is sealed: the server sees which space a post is in, not which
 * channel.
 */
export function isEncryptedSpaceId(spaceId: string): boolean {
  return spaceId.startsWith("e2e1-");
}
