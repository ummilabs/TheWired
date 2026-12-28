import type { UnsignedEvent } from "@/types/nostr";

// What our relay takes in one event (services/relay: `MAX_CONTENT_LENGTH`,
// `MAX_EVENT_TAGS`, `MAX_MESSAGE_SIZE`). Past the last one it does not answer
// at all: it closes the socket, and the unacknowledged article would be sent
// again, and close it again, on every reconnect.
const MAX_CHARACTERS = 102_400;
const MAX_TAGS = 2_500;
const MAX_FRAME_BYTES = 128 * 1024;

const count = (n: number) => n.toLocaleString("en-US");

/**
 * Throw, in words for the person who wrote it, when this article is too big to
 * publish. Call it before signing: a signature costs a bunker prompt.
 */
export function assertArticleFits(event: UnsignedEvent): void {
  const tooBig = (what: string, fix: string) =>
    new Error(`This article is too ${what}. Shorten it by ${fix}, or split it into parts.`);
  // Characters as the relay counts them: an emoji is not two UTF-16 units.
  const over = [...event.content].length - MAX_CHARACTERS;
  if (over > 0) {
    throw tooBig(`long: ${count(MAX_CHARACTERS + over)} characters, and the limit is ${count(MAX_CHARACTERS)}`, count(over));
  }
  if (event.tags.length > MAX_TAGS) {
    throw tooBig(`big: it has ${count(event.tags.length)} tags and links, and the limit is ${count(MAX_TAGS)}`, "some of them");
  }
  // The finished event also carries an id and a signature.
  const frame = JSON.stringify(["EVENT", { ...event, id: "0".repeat(64), sig: "0".repeat(128) }]);
  const bytes = new TextEncoder().encode(frame).length;
  if (bytes > MAX_FRAME_BYTES) {
    const share = Math.ceil((1 - MAX_FRAME_BYTES / bytes) * 100);
    throw tooBig(`big: ${Math.ceil(bytes / 1024)} KB, and the limit is ${MAX_FRAME_BYTES / 1024} KB`, `about ${share}%`);
  }
}
