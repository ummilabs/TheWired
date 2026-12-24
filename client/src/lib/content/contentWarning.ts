/**
 * NIP-36: an event tagged `["content-warning", reason?]`, or labelled so, stays
 * covered until the reader chooses to see it. Views use `<ContentWarning>`; anything that
 * shows the event's words as one line of plain text uses `coveredText`.
 */
type Tagged = { tags: readonly string[][] };

/** The reason is the author's free text, shown on the cover. */
const MAX_REASON = 140;

/** One line, bounded: what goes into the tag and what is read from it. */
export function cleanReason(reason: unknown): string {
  return typeof reason === "string" ? reason.replace(/\s+/g, " ").trim().slice(0, MAX_REASON) : "";
}

const NAMESPACE = "content-warning";

/**
 * The warning's reason ("" when the author gave none), or null for no warning.
 * Read from the tag, or from the NIP-32 labels NIP-36 allows for the same
 * thing: `["L", "content-warning"]` with `["l", reason, "content-warning"]`.
 */
export function contentWarningOf(event: Tagged): string | null {
  const tag = event.tags.find((t) => t[0] === NAMESPACE && t[1]) ?? event.tags.find((t) => t[0] === NAMESPACE);
  const labels = event.tags.filter((t) => t[0] === "l" && t[2] === NAMESPACE);
  if (!tag && labels.length === 0 && !event.tags.some((t) => t[0] === "L" && t[1] === NAMESPACE)) return null;
  return cleanReason(tag?.[1]) || cleanReason(labels.map((t) => t[1]).filter(Boolean).join(", "));
}

/** A message together with its edit: covered when either has a warning. */
export function withEditTags<T extends Tagged>(event: T, editTags: readonly string[][] | undefined): T {
  return editTags?.length ? { ...event, tags: [...editTags, ...event.tags] } : event;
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
