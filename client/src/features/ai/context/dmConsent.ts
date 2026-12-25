// Direct messages are end-to-end encrypted, between two people. A model that
// runs on another computer is a third party, and the other person has not agreed
// to it. So before their words go there for the first time, the app asks: once
// for each provider, for as long as the account is signed in.
//
// When to ask is decided at the sending (engine/sendCheck.ts). This module holds
// the open questions and the providers agreed to; <DMAIConsentDialog/> shows the
// oldest question.

import { useSyncExternalStore } from "react";

/** Who would get the messages. */
export interface DMRecipient {
  providerId: string;
  providerLabel: string;
  model: string;
}

export interface DMAIConsentRequest extends DMRecipient {
  resolve: (ok: boolean) => void;
}

const agreed = new Set<string>();
let open: DMAIConsentRequest[] = [];
const listeners = new Set<() => void>();

function setOpen(questions: DMAIConsentRequest[]): void {
  open = questions;
  for (const listener of listeners) listener();
}

/** Ask, unless this provider was agreed to. Aborting `signal` takes the question
 *  back, as a no. */
export function askBeforeDMs(to: DMRecipient, signal?: AbortSignal): Promise<boolean> {
  if (agreed.has(to.providerId)) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((answer) => {
    const question: DMAIConsentRequest = {
      ...to,
      resolve: (ok) => {
        if (!open.includes(question)) return;
        setOpen(open.filter((q) => q !== question));
        answer(ok);
        if (!ok) return;
        agreed.add(to.providerId);
        // Another chat may be waiting for the same answer.
        for (const q of open) if (q.providerId === to.providerId) q.resolve(true);
      },
    };
    signal?.addEventListener("abort", () => question.resolve(false), { once: true });
    setOpen([...open, question]);
  });
}

/** The account leaves, or the feature is turned off: what was agreed to is
 *  forgotten, and an open question ends as a no. */
export function forgetDMAIConsent(): void {
  agreed.clear();
  for (const question of open) question.resolve(false);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The question to show, if there is one. */
export function useDMAIConsentRequest(): DMAIConsentRequest | null {
  return useSyncExternalStore(subscribe, () => open[0] ?? null);
}
