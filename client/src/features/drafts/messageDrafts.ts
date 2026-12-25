import { useEffect, useSyncExternalStore, type RefObject } from "react";
import { moveRetained, useActiveAccount, useRetainedState } from "@/hooks/useRetainedState";
import type { GifItem } from "@/types/emoji";

/**
 * Messages that were written and not sent, one per account and conversation,
 * so that a look at another channel, a restart or a failed send loses none.
 *
 * They are private text. They live in this module's memory and, through
 * `draftStorage.ts`, on this computer: never in Redux, a log or an event. The
 * draft for an encrypted space does not even go to the disk.
 */
export interface MessageDraft {
  text: string;
  /** Display name → pubkey of the people @-mentioned in it. */
  mentions: ReadonlyMap<string, string>;
  /** Shortcode → address of the custom emojis in it. */
  emojis: ReadonlyMap<string, string>;
  gif: GifItem | null;
  /** The messages that came back, as they were put at the start of the text. */
  back?: readonly { no: number; text: string }[];
}

const EMPTY: MessageDraft = { text: "", mentions: new Map(), emojis: new Map(), gif: null };

const drafts = new Map<string, MessageDraft>();
/** Handed over to be sent, in the order of `no`, and not known to be out yet. */
const leaving = new Set<{ key: string; no: number; draft: MessageDraft }>();
let handedOver = 0;
const forgotten = new Set<string>();
const moved = new Map<string, string>();
const listeners = new Set<(key: string) => void>();

/** Also the key of the draft's row in `user_state`, which a logout clears. */
export const draftKey = (account: string | null, conversation: string) => `${account}:draft:${conversation}`;

export const draftAt = (key: string): MessageDraft => drafts.get(key) ?? EMPTY;
export const isEmptyDraft = (draft: MessageDraft): boolean => !draft.text && !draft.gif;

const lines = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("\n");

/** `now` with an older message back in it: in front of what was typed since,
 *  but behind the ones written before it that are back already. */
function withBack(now: MessageDraft, { no, draft }: { no: number; draft: MessageDraft }): MessageDraft {
  const earlier = (now.back ?? []).filter((m) => m.no < no);
  const head = lines(...earlier.map((m) => m.text));
  // One of those was changed meanwhile: then it goes behind all there is.
  const at = !head || `${now.text}\n`.startsWith(`${head}\n`) ? head.length : now.text.length;
  // There is room for one GIF. Another one is sent by its address, as in any message.
  const text = lines(draft.text, now.gif && draft.gif?.url);
  return {
    text: lines(now.text.slice(0, at), text, now.text.slice(at && at + 1)),
    mentions: new Map([...draft.mentions, ...now.mentions]),
    emojis: new Map([...draft.emojis, ...now.emojis]),
    gif: now.gif ?? draft.gif,
    back: [...earlier, { no, text }, ...(now.back ?? []).filter((m) => m.no > no)],
  };
}

/** The draft with the messages still leaving back in it: what is lost if the
 *  app ends now, and so what the disk has to hold. */
export const unsentAt = (key: string): MessageDraft =>
  [...leaving].filter((m) => m.key === key).reduce(withBack, draftAt(key));

export function putDraft(key: string, draft: MessageDraft): void {
  // A text that was deleted can be brought back by undo, and then still names
  // the same people and emojis.
  if (isEmptyDraft(draft) && !draft.mentions.size && !draft.emojis.size) drafts.delete(key);
  else drafts.set(key, draft);
  for (const listener of listeners) listener(key);
}

/** Bring back an older draft, in front of whatever was typed in the meantime. */
export const putDraftInFront = (key: string, older: MessageDraft, no = 0) =>
  putDraft(key, withBack(draftAt(key), { no, draft: older }));

export function onDraftChange(listener: (key: string) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const draftKeys = (): string[] => [...drafts.keys()];

const isUnder = (key: string, under: string) => !under || key === under || key.startsWith(`${under}:`);

/** Forget the draft at `under` and those below it: of one conversation, of a
 *  space's channels, of an account or, without a key, all of them. */
export function forgetDrafts(under = ""): void {
  if (under) forgotten.add(under);
  for (const message of leaving) if (isUnder(message.key, under)) leaving.delete(message);
  for (const key of draftKeys()) if (isUnder(key, under)) putDraft(key, EMPTY);
}

/** A room goes on under another id. What is being written, attached, answered
 *  or edited there goes along. To be called before the store moves the room: a
 *  view that is open reads it all again under the new id. */
export function moveDrafts(account: string | null, from: string, to: string): void {
  if (from === to) return;
  const [old, key] = [draftKey(account, from), draftKey(account, to)];
  moved.set(old, key);
  for (const message of leaving) if (message.key === old) message.key = key;
  if (!isEmptyDraft(draftAt(old))) putDraftInFront(key, draftAt(old));
  putDraft(old, EMPTY);
  moveRetained(account, from, to);
}

/** Where a draft belongs that is read from the disk now. */
export const placeOfSaved = (key: string): string => moved.get(key) ?? key;

/** Whether what the disk still has at `key` was forgotten before it was read. */
export const isForgotten = (key: string): boolean => [...forgotten].some((under) => isUnder(key, under));

/**
 * The text a composer shows and changes: its conversation's draft or, while a
 * message is being edited, the edit. An edit is a text of its own, starting
 * from `editedText`; the draft waits under it. `editing` is one object per
 * edit, so starting again starts from the message again. Edits stay in memory.
 */
export function useComposer(
  conversation: string,
  editing: object | null | undefined,
  editedText: string | undefined,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
) {
  const key = draftKey(useActiveAccount(), conversation);
  const draft = useSyncExternalStore(onDraftChange, () => draftAt(key));
  const changeDraft = (change: Partial<MessageDraft>) => putDraft(key, { ...draftAt(key), ...change });

  const [edit, setEdit] = useRetainedState<{ of: object; text: string } | null>(`edit:${conversation}`, null);
  useEffect(() => {
    if (editing) requestAnimationFrame(() => textareaRef.current?.focus());
  }, [editing, textareaRef]);

  return {
    draft,
    changeDraft,
    value: !editing ? draft.text : edit?.of === editing ? edit.text : (editedText ?? ""),
    /** `used`: a mention or a custom emoji that came with the new text. */
    setValue: (text: string, used?: Partial<MessageDraft>) =>
      editing ? setEdit({ of: editing, text }) : changeDraft({ text, ...used }),
    /** The draft is on its way, so the composer starts over. It comes back if
     *  `sent` rejects, whether or not the composer is still there by then. */
    handOver(sent: Promise<unknown>) {
      const message = { key, draft, no: ++handedOver };
      leaving.add(message);
      putDraft(key, EMPTY);
      void sent.then(
        () => leaving.delete(message) && putDraft(message.key, draftAt(message.key)),
        () => leaving.delete(message) && putDraftInFront(message.key, draft, message.no),
      );
    },
  };
}
