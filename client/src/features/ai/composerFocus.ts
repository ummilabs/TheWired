/** The message box of the chat, for actions elsewhere in the chat that end there. */
export const COMPOSER_ID = "ai-composer";

export function focusComposer(): void {
  document.getElementById(COMPOSER_ID)?.focus();
}
