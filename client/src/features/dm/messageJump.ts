import { useSyncExternalStore } from "react";

/**
 * "Open this conversation at this message", from a list beside the
 * conversation. The message is usually not in the DOM (the list is
 * virtualized), and its conversation may not be open yet, so the request waits
 * here until the conversation takes it.
 */
export interface MessageJump {
  conversation: string;
  wrapId: string;
}

let wanted: MessageJump | null = null;
const listeners = new Set<() => void>();

function set(next: MessageJump | null) {
  wanted = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Call it before the conversation is opened: its list reads it when it mounts. */
export function requestJump(conversation: string, wrapId: string): void {
  set({ conversation, wrapId });
}

/** The jump that waits for this conversation. */
export function useRequestedJump(conversation: string): MessageJump | null {
  const jump = useSyncExternalStore(subscribe, () => wanted);
  return jump?.conversation === conversation ? jump : null;
}

/** Take a jump, once. False when it was taken before, or another one replaced it. */
export function takeJump(jump: MessageJump): boolean {
  if (wanted !== jump) return false;
  set(null);
  return true;
}
