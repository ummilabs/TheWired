import { useEffect, useMemo, useState, type ComponentType } from "react";
import { emojiSrc } from "@/features/emoji/customEmoji";
import type { EmojiGroup } from "@/hooks/useCustomEmojis";
import type { CustomEmoji } from "@/types/emoji";

/** emoji-mart's panel is rigid. Its box is held from the start, so what it
 *  opens in finds its place once. */
const BOX = { minWidth: 352, minHeight: 435 };

interface MartData {
  emojis: Record<string, unknown>;
}

// Loaded the first time a picker opens, for all of them.
let data: MartData | null = null;
let Picker: ComponentType<Record<string, unknown>> | null = null;

/** emoji-mart knows an emoji by its id alone, so two packs' ":fire:" need two.
 *  None of its own ids has a slash. */
const martId = (group: EmojiGroup, emoji: CustomEmoji) => `${group.id}/${emoji.shortcode}`;

/** What emoji-mart was once given it keeps, in its one copy of the data: the
 *  next picker would find another space's emoji in its search. */
function forgetCustom(from: MartData) {
  for (const id of Object.keys(from.emojis)) if (id.includes("/")) delete from.emojis[id];
}

interface EmojiMartProps {
  /** Custom emoji, one section each. */
  groups: readonly EmojiGroup[];
  onNative: (emoji: string) => void;
  onCustom: (emoji: CustomEmoji) => void;
  /** emoji-mart's own layout options. */
  options?: Record<string, unknown>;
}

/** The whole emoji picker: unicode and custom. */
export function EmojiMart({ groups, onNative, onCustom, options }: EmojiMartProps) {
  const [loaded, setLoaded] = useState(!!Picker);

  useEffect(() => {
    if (Picker) return;
    let mounted = true;
    void Promise.all([import("@emoji-mart/data"), import("@emoji-mart/react")]).then(([dataModule, pickerModule]) => {
      data = dataModule.default as unknown as MartData;
      Picker = pickerModule.default;
      if (mounted) setLoaded(true);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const { categories, byId } = useMemo(() => {
    const ids = new Map<string, CustomEmoji>();
    const sections = groups.map((group) => ({
      id: group.id,
      name: group.name,
      icon: { src: emojiSrc(group.emojis[0].shortcode, group.emojis[0].url) },
      emojis: group.emojis.map((e) => {
        const id = martId(group, e);
        ids.set(id, e);
        return {
          id,
          name: e.label ?? e.shortcode,
          keywords: [e.shortcode, ...e.shortcode.split("_")],
          skins: [{ src: emojiSrc(e.shortcode, e.url) }],
        };
      }),
    }));
    if (loaded && data) forgetCustom(data);
    return { categories: sections, byId: ids };
  }, [groups, loaded]);

  if (!loaded || !Picker) {
    return (
      <div className="flex items-center justify-center bg-panel" style={BOX}>
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }
  return (
    <div style={BOX}>
      <Picker
        data={data}
        custom={categories}
        onEmojiSelect={(emoji: { id?: string; native?: string }) => {
          const custom = emoji.id ? byId.get(emoji.id) : undefined;
          if (custom) onCustom(custom);
          else if (emoji.native) onNative(emoji.native);
        }}
        theme="dark"
        set="native"
        autoFocus={true}
        previewPosition="none"
        skinTonePosition="search"
        {...options}
      />
    </div>
  );
}
