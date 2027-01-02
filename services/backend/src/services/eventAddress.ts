/** `kind:pubkey:d` of an addressable event, null for any other. */
export function addressOf(row: { kind: number; pubkey: string; tags: string[][] }): string | null {
  if (row.kind < 30000 || row.kind >= 40000) return null;
  return `${row.kind}:${row.pubkey}:${row.tags.find((t) => t[0] === "d")?.[1] ?? ""}`;
}
