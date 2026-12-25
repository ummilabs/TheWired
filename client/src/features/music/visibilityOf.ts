import type { MusicVisibility } from "@/types/music";

/**
 * Who a music event is for, read from its tags the way the relay and the
 * backend read them (docs/MUSIC_VISIBILITY.md): any valued `visibility` tag is
 * private, whatever its value and whether or not the event also names a space;
 * a valued `h` alone is for that space; a tag without a value says nothing.
 * Only this app writes `local`, on what is kept on this computer.
 */
export function visibilityOf(tags: readonly string[][]): MusicVisibility {
  const value = (name: string) => tags.find((t) => t[0] === name && !!t[1])?.[1];
  const visibility = value("visibility");
  if (visibility) return visibility === "local" ? "local" : "private";
  return value("h") ? "space" : "public";
}
