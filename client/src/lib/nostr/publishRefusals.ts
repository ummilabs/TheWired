/**
 * A relay's `OK false`, with its reason, on the way from the relay manager to
 * the publish outbox. A file of its own because the outbox imports the relay
 * manager, which therefore can't import it back.
 */
type RefusalListener = (eventId: string, reason: string, relayUrl: string) => void;

const listeners = new Set<RefusalListener>();

export function onRefusal(listener: RefusalListener): void {
  listeners.add(listener);
}

export const noteRefusal: RefusalListener = (eventId, reason, relayUrl) => {
  for (const listener of listeners) listener(eventId, reason, relayUrl);
};
