/**
 * Getting the notice document: one question to the relay, and a mirror when
 * the relay does not answer.
 *
 * This does not go through `relayManager` or the event pipeline, on purpose:
 *  - It has to work before anyone has signed in, when no relay is connected.
 *  - It must not take one of the subscription slots the app's own traffic
 *    is short of.
 *  - The pipeline files events under accounts, indices and IndexedDB; a
 *    notice is none of that. It is checked against the pinned key instead.
 *
 * Nothing returned here is trusted. Every candidate goes through
 * `chooseNoticeDocument`, which checks the signature against the pin.
 */
import { PROJECT_NOTICE_D_TAG, PROJECT_NOTICE_KIND } from "@ishtarservices/shared-types/notices";

/** One relay message; a notice document is a quarter of this at most. */
const MAX_MESSAGE_CHARS = 64_000;
/** Events kept from one answer: one per pinned key, with room to spare. */
const MAX_EVENTS = 16;
/** A mirror file: a handful of signed events. */
const MAX_MIRROR_CHARS = 200_000;

export const NOTICE_FETCH_TIMEOUT_MS = 6_000;

export type RelayAnswer =
  /** The relay answered the question to the end (EOSE). `events` may be empty. */
  | { answered: true; events: unknown[] }
  /** No connection, a refusal, or no end of answer in time. */
  | { answered: false };

/**
 * Ask a relay for the document of each pinned key: one connection, one REQ,
 * closed at the end of the stored events. Never rejects.
 */
export function askRelay(
  url: string,
  authors: readonly string[],
  timeoutMs: number = NOTICE_FETCH_TIMEOUT_MS,
): Promise<RelayAnswer> {
  return new Promise((resolve) => {
    const events: unknown[] = [];
    const sub = `notices-${Math.random().toString(36).slice(2, 10)}`;
    let socket: WebSocket | null = null;
    let settled = false;

    const finish = (answer: RelayAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(["CLOSE", sub]));
        socket?.close();
      } catch {
        // Closing a socket that is already gone.
      }
      resolve(answer);
    };
    const timer = setTimeout(() => finish({ answered: false }), timeoutMs);

    try {
      socket = new WebSocket(url);
    } catch {
      finish({ answered: false });
      return;
    }

    socket.onopen = () => {
      try {
        socket?.send(
          JSON.stringify([
            "REQ",
            sub,
            { kinds: [PROJECT_NOTICE_KIND], authors, "#d": [PROJECT_NOTICE_D_TAG], limit: MAX_EVENTS },
          ]),
        );
      } catch {
        finish({ answered: false });
      }
    };
    socket.onmessage = (message: MessageEvent) => {
      const data: unknown = message.data;
      if (typeof data !== "string" || data.length > MAX_MESSAGE_CHARS) return;
      let frame: unknown;
      try {
        frame = JSON.parse(data);
      } catch {
        return;
      }
      if (!Array.isArray(frame) || frame[1] !== sub) return;
      if (frame[0] === "EVENT") {
        if (events.length < MAX_EVENTS) events.push(frame[2]);
      } else if (frame[0] === "EOSE") {
        finish({ answered: true, events });
      } else if (frame[0] === "CLOSED") {
        // The relay refused the question. That is not "there are none".
        finish({ answered: false });
      }
    };
    socket.onerror = () => finish({ answered: false });
    socket.onclose = () => finish({ answered: false });
  });
}

/**
 * Read a mirror: a file holding the signed event, or an array of them. Null
 * when it could not be read. The host is not trusted, the signatures are.
 */
export async function askMirror(
  url: string,
  timeoutMs: number = NOTICE_FETCH_TIMEOUT_MS,
): Promise<unknown[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const text = await response.text();
    if (text.length > MAX_MIRROR_CHARS) return null;
    const body: unknown = JSON.parse(text);
    if (Array.isArray(body)) return body.slice(0, MAX_EVENTS);
    return typeof body === "object" && body !== null ? [body] : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
