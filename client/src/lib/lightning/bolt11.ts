/** Millisats per unit of the amount in a BOLT-11 invoice; "p" is a tenth of one. */
const MSAT: Record<string, number> = { "": 1e11, m: 1e8, u: 1e5, n: 100 };

/**
 * What a BOLT-11 invoice asks for, in millisats. 0 when it names no amount or is not a
 * mainnet invoice. The wallet pays what the invoice says, so this must never read another
 * amount than the wallet does: the last "1" ends the amount, as in every bech32 string.
 */
export function invoiceMsat(bolt11: string): number {
  const [, digits, unit] = /^lnbc(\d+)([munp]?)1[^1]+$/.exec(bolt11.toLowerCase()) ?? [];
  const msat = unit === "p" ? Number(digits) / 10 : Number(digits) * MSAT[unit];
  return Number.isSafeInteger(msat) ? msat : 0;
}
