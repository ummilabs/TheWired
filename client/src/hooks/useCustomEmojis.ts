import { useMemo } from "react";
import { useAppSelector } from "@/store/hooks";
import { BUILTIN_EMOJI } from "@/features/emoji/customEmoji";
import type { CustomEmoji } from "@/types/emoji";

export interface EmojiGroup {
  id: string;
  name: string;
  emojis: readonly CustomEmoji[];
}

/** The built-in pack alone: what a DM reaction can carry. */
export const BUILTIN_GROUP: EmojiGroup = { id: "soot", name: "soot", emojis: BUILTIN_EMOJI };

/** The custom emoji there are to pick here: the space's, the person's own and
 *  the packs on their list, and the built-in pack. */
export function useOfferedEmoji(spaceId?: string | null): EmojiGroup[] {
  const space = useAppSelector((s) => (spaceId ? s.emoji.bySpace[spaceId] : undefined));
  const userEmojis = useAppSelector((s) => s.emoji.userEmojis);
  const setRefs = useAppSelector((s) => s.emoji.setRefs);
  const emojiSets = useAppSelector((s) => s.emoji.emojiSets);
  const me = useAppSelector((s) => s.identity.pubkey);

  return useMemo(() => {
    const groups: EmojiGroup[] = [];
    if (space) groups.push({ id: "space", name: "This space", emojis: space });
    groups.push({ id: "mine", name: "My emoji", emojis: userEmojis });
    for (const set of Object.values(emojiSets)) {
      if (set.pubkey !== me && !setRefs.includes(set.addressableId)) continue;
      groups.push({ id: set.addressableId, name: set.title || set.dTag || "Emoji", emojis: set.emojis });
    }
    // Once the pack is on the person's list it came with the sets above.
    const builtinListed = groups.some((g) => g.id === BUILTIN_EMOJI[0].setAddress);
    if (!builtinListed) groups.push(BUILTIN_GROUP);
    return groups.filter((g) => g.emojis.length > 0);
  }, [space, userEmojis, setRefs, emojiSets, me]);
}
