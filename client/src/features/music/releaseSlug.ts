const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

export function randomSlug(length = 16): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => ALPHABET[b % ALPHABET.length]).join("");
}

/** A title as a `d` tag; empty when nothing of it can be used ("???", "夜"). */
export function titleSlug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
