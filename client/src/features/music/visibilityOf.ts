import type { MusicVisibility } from "@/types/music";

/**
 * Who a music event is for, read from its tags the way the relay and the
 * backend read them (docs/MUSIC_VISIBILITY.md): any valued `visibility` tag is
 * private, whatever its value and whether or not the event also names a space;
 * a valued `h` alone is for that space; a tag without a value says nothing.
 */
export function visibilityOf(tags: readonly string[][]): MusicVisibility {
  const valued = (name: string) => tags.some((t) => t[0] === name && !!t[1]);
  return valued("visibility") ? "private" : valued("h") ? "space" : "public";
}
