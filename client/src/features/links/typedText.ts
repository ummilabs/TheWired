/**
 * Whether going to another page now could throw away something the person has
 * typed. A link clicked in another program arrives at any moment, in the middle
 * of a sentence too, and most forms keep their text only while they are shown.
 *
 * It watches the fields themselves, so a new form is covered without doing
 * anything for it. In doubt the answer is yes: a question too many costs a
 * click, a missing one costs the text.
 */

type Field = HTMLInputElement | HTMLTextAreaElement;

const DIALOG = '[aria-modal="true"]';

/** Fields somebody has typed into, and the dialogs those are in. */
const typedInto = new WeakSet<Element>();

/** Whether what the field holds is worth a question: not a tick, not a search. */
function holdsText(field: Field): boolean {
  return (
    !/^(checkbox|radio|range|color|file|search)$/.test(field.type) &&
    !/^(search|filter)/i.test(field.placeholder)
  );
}

function noteTyping({ target }: Event): void {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
  if (!holdsText(target)) return;
  const dialog = target.closest(DIALOG);
  // A form outside a dialog is the composer of a chat or a conversation, which
  // looks after its own draft.
  if (!dialog && target.form) return;
  typedInto.add(target);
  // The next step of a dialog takes the field away, but not what was typed.
  if (dialog) typedInto.add(dialog);
}

/** Starts watching. Returns a function that stops. */
export function watchTyping(): () => void {
  document.addEventListener("input", noteTyping, true);
  return () => document.removeEventListener("input", noteTyping, true);
}

export function isArticleEditor(path: string): boolean {
  return /^\/write(\/|$)/.test(path);
}

export function couldLoseText(path: string): boolean {
  // While the editor shows its preview, its fields are not on the page.
  if (isArticleEditor(path)) return true;
  for (const dialog of document.querySelectorAll(DIALOG)) {
    // One that takes files counts untouched: a dropped file is not typed.
    if (typedInto.has(dialog) || dialog.querySelector('input[type="file"]')) return true;
  }
  return [...document.querySelectorAll<Field>("input, textarea")].some(
    (field) => typedInto.has(field) && field.value.trim() !== "",
  );
}
