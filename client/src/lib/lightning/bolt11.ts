import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { BECH32_CHARS, bech32Bytes } from "./bech32";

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

/**
 * The value of a tagged field, in bech32 characters. The fields come after the timestamp
 * (7 characters) and before the signature with the checksum (110). Each is a type, a
 * length in two characters and the value. One of the wrong `length` does not count.
 */
function taggedField(bolt11: string, type: string, length?: number): string | undefined {
  const data = bolt11.slice(bolt11.lastIndexOf("1") + 1).toLowerCase();
  // Without this a character that has no value could send the loop backwards.
  if (/[^02-9ac-hj-np-z]/.test(data)) return;
  const fields = data.slice(7, -110);
  for (let at = 0; at + 3 <= fields.length; ) {
    const size = BECH32_CHARS.indexOf(fields[at + 1]) * 32 + BECH32_CHARS.indexOf(fields[at + 2]);
    const value = fields.slice(at + 3, at + 3 + size);
    if (fields[at] === type && size === (length ?? size)) return value;
    at += 3 + size;
  }
}

/** The longest that an invoice is taken to be good for. */
const YEAR_S = 365 * 24 * 60 * 60;

/** For how many seconds after it was made an invoice can be paid; an hour if it does not say. */
export function invoiceLifetime(bolt11: string): number {
  const value = taggedField(bolt11, "x");
  if (value === undefined) return 3600;
  return [...value].reduce((s, char) => Math.min(s * 32 + BECH32_CHARS.indexOf(char), YEAR_S), 0);
}

/**
 * Whether this is the preimage of the invoice. The recipient's node gives it out in
 * exchange for the money, so with it a payment is proven. Wallets fill the field with
 * zeros or nothing while a payment is under way, or after it failed.
 */
export function isPreimage(preimage: unknown, bolt11: string): boolean {
  if (typeof preimage !== "string" || !/^[0-9a-f]{64}$/i.test(preimage)) return false;
  const hash = taggedField(bolt11, "p", 52);
  return !!hash && bytesToHex(bech32Bytes(hash)) === bytesToHex(sha256(hexToBytes(preimage)));
}
