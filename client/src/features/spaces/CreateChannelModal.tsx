import { useState } from "react";
import { X } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { Modal, ModalTitle } from "../../components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { useSpaceChannels } from "./useSpaceChannels";
import { CategorySelect, categoryChoiceError, choiceForCategory, type CategoryChoice } from "./CategorySelect";
import { CHANNEL_KINDS, channelKindName, channelKindSummary, type ChannelGroup } from "./channelKinds";
import { useAppSelector } from "../../store/hooks";
import { cn } from "@/lib/utils";
import type { SpaceChannelType, ChannelFeedMode } from "../../types/space";

/** Feed types that only allow one channel per space */
const UNIQUE_FEED_TYPES = new Set<SpaceChannelType>(["notes", "media", "articles"]);

/** The two kinds of channel, each said in a line, so the choice is made knowing which one it is. */
const TYPE_GROUPS: { group: ChannelGroup; title: string; blurb: string; sourcedBlurb?: string }[] = [
  { group: "room", title: "Rooms", blurb: "People post or talk in them. What they post belongs to the space." },
  {
    group: "feed",
    title: "Feeds",
    blurb: "They show what members post publicly, wherever they post it.",
    sourcedBlurb: "They show what this space's feed sources post publicly, wherever they post it.",
  },
];

const NAME_PLACEHOLDERS: Record<SpaceChannelType, string> = {
  chat: "general",
  voice: "lounge",
  video: "hangout",
  notes: "member-feed",
  media: "media",
  articles: "articles",
  music: "music",
};

interface CreateChannelModalProps {
  open: boolean;
  onClose: () => void;
  spaceId: string;
  /** Preselect a subfolder (e.g. opened from that subfolder's "+"). */
  defaultCategoryId?: string | null;
}

/** The body mounts fresh per open, starting from the subfolder it was opened for. */
function CreateChannelModalInner(props: CreateChannelModalProps) {
  if (!props.open) return null;
  return <CreateChannelModalBody {...props} />;
}

function CreateChannelModalBody({ open, onClose, spaceId, defaultCategoryId }: CreateChannelModalProps) {
  const { channels, tree, native, layoutManageable, createChannel, createCategory } = useSpaceChannels(spaceId);
  const [name, setName] = useState("");
  const [type, setType] = useState<SpaceChannelType>("chat");
  const [category, setCategory] = useState<CategoryChoice>(() => choiceForCategory(defaultCategoryId));
  const [adminOnly, setAdminOnly] = useState(false);
  const [slowModeSeconds, setSlowModeSeconds] = useState(0);
  const [temporary, setTemporary] = useState(false);
  const [feedMode, setFeedMode] = useState<ChannelFeedMode>("all");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const isVoiceOrVideo = type === "voice" || type === "video";
  // A read-only space: its feeds come from chosen accounts, not from members.
  const sourced = useAppSelector((s) => s.spaces.list.find((sp) => sp.id === spaceId)?.mode === "read");

  // Determine which types are disabled (already exist for unique feed types)
  const existingTypes = new Set(channels.map((c) => c.type));
  const disabledTypes = new Set(
    CHANNEL_KINDS
      .filter((k) => UNIQUE_FEED_TYPES.has(k.type) && existingTypes.has(k.type))
      .map((k) => k.type),
  );

  const categoryError = categoryChoiceError(category, tree);

  async function handleCreate() {
    const label = name.trim().replace(/^#+/, "");
    if (!label || categoryError) return;
    setError(null);
    setCreating(true);

    try {
      // A new subfolder is created first and the channel goes into it by id —
      // never by name, which could match another subfolder's legacy id.
      let categoryId: string | null = null;
      if (category.kind === "existing") categoryId = category.id;
      if (category.kind === "new") {
        categoryId = layoutManageable ? await createCategory(category.name) : category.name.trim();
      }
      await createChannel({
        type,
        label: `#${label}`,
        categoryId,
        ...(native ? {} : { adminOnly, slowModeSeconds }),
        ...(!native && isVoiceOrVideo && temporary ? { temporary: true } : {}),
        ...(type === "music" ? { feedMode } : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create channel");
    } finally {
      setCreating(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose}>
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl card-glass p-8 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <ModalTitle className="text-lg font-bold text-heading">Create Channel</ModalTitle>
          <button
            onClick={onClose}
            aria-label="Close"
            className="rounded-full p-1 text-soft hover:bg-card-hover hover:text-heading transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        <div className="space-y-4">
          <fieldset>
            <legend className="mb-1 block text-xs font-medium text-soft">Type</legend>
            <div className="space-y-2.5">
              {TYPE_GROUPS.map(({ group, title, blurb, sourcedBlurb }) => (
                <div key={group}>
                  <p className="mb-1.5 text-[11px] leading-snug text-muted">
                    <span className="font-semibold text-soft">{title}</span>{" "}
                    {(sourced && sourcedBlurb) || blurb}
                  </p>
                  <div className={cn("grid gap-1.5", group === "room" ? "grid-cols-3" : "grid-cols-4")}>
                    {CHANNEL_KINDS.filter((k) => k.group === group).map((k) => {
                      const taken = disabledTypes.has(k.type);
                      const selected = type === k.type;
                      const Icon = k.icon;
                      const about = taken ? "This space already has one" : channelKindSummary(k.type, { sourced });
                      return (
                        <label
                          key={k.type}
                          title={about}
                          className={cn(
                            "flex flex-col items-center gap-1 rounded-xl border px-1.5 py-2 text-center transition-colors",
                            "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                            selected
                              ? "border-primary/40 bg-primary/10"
                              : "border-border bg-surface hover:bg-surface-hover",
                            taken ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                          )}
                        >
                          <input
                            type="radio"
                            name="create-channel-type"
                            value={k.type}
                            checked={selected}
                            disabled={taken}
                            onChange={() => setType(k.type)}
                            className="sr-only"
                          />
                          <Icon
                            size={16}
                            className={cn("shrink-0", selected ? "text-primary" : "text-muted")}
                            aria-hidden="true"
                          />
                          <span className="text-xs font-medium leading-tight text-heading">
                            {channelKindName(k.type, { sourced })}
                            {/* Read out with the option; sighted readers get it below, or on hover. */}
                            <span className="sr-only">: {about}</span>
                          </span>
                          {taken && <span className="text-[10px] leading-none text-muted">Added</span>}
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-muted" data-testid="channel-type-summary">
              {channelKindSummary(type, { sourced, feedMode: type === "music" ? feedMode : undefined })}.
            </p>
          </fieldset>

          <div>
            <label htmlFor="create-channel-name" className="mb-1 block text-xs font-medium text-soft">
              Channel Name *
            </label>
            <div className="flex items-center gap-1">
              {/* "#" marks a chat room, here and in the channel list. */}
              {type === "chat" && <span className="text-sm text-muted">#</span>}
              <input
                id="create-channel-name"
                type="text"
                value={name.replace(/^#/, "")}
                onChange={(e) => setName(e.target.value.replace(/\s+/g, "-").toLowerCase())}
                onKeyDown={(e) => e.key === "Enter" && handleCreate()}
                placeholder={NAME_PLACEHOLDERS[type]}
                maxLength={99}
                className="w-full rounded-xl bg-field border border-border px-3 py-1.5 text-sm text-heading placeholder-muted focus:border-primary focus:outline-none transition-colors"
              />
            </div>
          </div>

          {type === "music" && (
            <div>
              <span className="mb-1 block text-xs font-medium text-soft">Feed Mode</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setFeedMode("all")}
                  className={`flex-1 rounded-xl px-3 py-2 text-sm font-medium transition-all duration-150 ${
                    feedMode === "all"
                      ? "bg-primary/15 text-primary-soft ring-1 ring-primary/30"
                      : "bg-surface text-soft hover:text-heading"
                  }`}
                >
                  All Members
                </button>
                <button
                  type="button"
                  onClick={() => setFeedMode("curated")}
                  className={`flex-1 rounded-xl px-3 py-2 text-sm font-medium transition-all duration-150 ${
                    feedMode === "curated"
                      ? "bg-primary/15 text-primary-soft ring-1 ring-primary/30"
                      : "bg-surface text-soft hover:text-heading"
                  }`}
                >
                  Curated
                </button>
              </div>
              <p className="mt-1 text-[11px] text-muted">
                {feedMode === "curated"
                  ? "Only tracks explicitly shared or uploaded to this channel"
                  : "Shows all public tracks from space members"}
              </p>
            </div>
          )}

          <CategorySelect tree={tree} value={category} onChange={setCategory} allowCreate />

          {!native && (
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="adminOnly"
                checked={adminOnly}
                onChange={(e) => setAdminOnly(e.target.checked)}
                className="rounded border-border"
              />
              <label htmlFor="adminOnly" className="text-sm text-soft">
                Admin-only channel
              </label>
            </div>
          )}

          {!native && type === "chat" && (
            <div>
              <label htmlFor="create-channel-slowmode" className="mb-1 block text-xs font-medium text-soft">
                Slow Mode (seconds)
              </label>
              <input
                id="create-channel-slowmode"
                type="number"
                min="0"
                max="21600"
                value={slowModeSeconds}
                onChange={(e) => setSlowModeSeconds(Math.min(21_600, Math.max(0, parseInt(e.target.value) || 0)))}
                className="w-full rounded-xl bg-field border border-border px-3 py-1.5 text-sm text-heading placeholder-muted focus:border-primary focus:outline-none transition-colors"
              />
            </div>
          )}

          {!native && isVoiceOrVideo && (
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="temporary"
                checked={temporary}
                onChange={(e) => setTemporary(e.target.checked)}
                className="rounded border-border"
              />
              <label htmlFor="temporary" className="text-sm text-soft">
                Temporary channel
              </label>
              <span className="text-[10px] text-muted">(removed after 10 minutes with nobody in it)</span>
            </div>
          )}

          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>

        <div className="mt-6 flex justify-end gap-2">
          <Button variant="ghost" size="md" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="md"
            onClick={handleCreate}
            disabled={!name.trim().replace(/^#+/, "") || !!categoryError || creating}
          >
            {creating ? "Creating..." : "Create Channel"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export const CreateChannelModal = withModalBoundary(CreateChannelModalInner, "create-channel");
