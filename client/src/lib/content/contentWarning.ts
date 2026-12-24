/**
 * NIP-36: an event tagged `["content-warning", reason?]` stays covered until
 * the reader chooses to see it. Views use `<ContentWarning>`; anything that
 * shows the event's words as one line of plain text uses `coveredText`.
 */
type Tagged = { tags: readonly string[][] };

/** The reason is the author's free text, shown on the cover. */
const MAX_REASON = 140;

/** One line, bounded: what goes into the tag and what is read from it. */
export function cleanReason(reason: unknown): string {
  return typeof reason === "string" ? reason.replace(/\s+/g, " ").trim().slice(0, MAX_REASON) : "";
}

/** The warning's reason ("" when the author gave none), or null for no warning. */
export function contentWarningOf(event: Tagged): string | null {
  const tag = event.tags.find((t) => t[0] === "content-warning");
  return tag ? cleanReason(tag[1]) : null;
}

/** "Content warning: reason", to stand in for the event's own words. */
export function warningLabel(reason: string): string {
  return reason ? `Content warning: ${reason}` : "Content warning";
}

/** The line to show instead of a covered event's text, or null to show the text. */
export function coveredText(event: Tagged, alwaysShow: boolean): string | null {
  const reason = alwaysShow ? null : contentWarningOf(event);
  return reason === null ? null : warningLabel(reason);
}
