import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { BECH32_CHARS } from "@/lib/lightning/bech32";

/** An invoice as a Lightning provider hands it out, with the preimage that paying it brings. */
export interface TestInvoice {
  bolt11: string;
  preimage: string;
}

/** The bech32 characters for the bits of `bytes`, filled up with zeros at the end. */
function toChars(bytes: Uint8Array): string {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((five) => BECH32_CHARS[parseInt(five.padEnd(5, "0"), 2)]).join("");
}

function numberToChars(n: number): string {
  return n < 32 ? BECH32_CHARS[n] : numberToChars(Math.floor(n / 32)) + BECH32_CHARS[n % 32];
}

const field = (type: string, value: string) =>
  type + BECH32_CHARS[value.length >> 5] + BECH32_CHARS[value.length & 31] + value;

let made = 0;

/**
 * An invoice nobody can pay: amount, payment hash and lifetime are where BOLT-11 puts
 * them, and the signature is made up. 10u are 1000 sats.
 */
export function makeInvoice({ amount = "10u", lifetime }: { amount?: string; lifetime?: number } = {}): TestInvoice {
  const preimage = sha256(utf8ToBytes(`preimage ${++made}`));
  const fields = [
    field("s", toChars(sha256(utf8ToBytes(`secret ${made}`)))),
    field("p", toChars(sha256(preimage))),
    field("d", toChars(utf8ToBytes("a zap"))),
    ...(lifetime === undefined ? [] : [field("x", numberToChars(lifetime))]),
  ];
  return {
    bolt11: `lnbc${amount}1${"q".repeat(7)}${fields.join("")}${"q".repeat(110)}`,
    preimage: bytesToHex(preimage),
  };
}
