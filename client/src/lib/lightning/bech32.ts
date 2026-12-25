/** The characters of bech32, which LNURL codes and invoices are written in: five bits each. */
export const BECH32_CHARS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** The bytes that bech32 characters stand for. Bits left over at the end are padding. */
export function bech32Bytes(chars: string): Uint8Array {
  const bytes: number[] = [];
  let held = 0;
  let bits = 0;
  for (const char of chars) {
    held = ((held << 5) | BECH32_CHARS.indexOf(char)) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((held >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}
