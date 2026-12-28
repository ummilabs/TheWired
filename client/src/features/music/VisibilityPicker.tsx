import { Globe, Lock, Users, HardDrive } from "lucide-react";
import type { MusicVisibility } from "@/types/music";
import { useAppSelector } from "@/store/hooks";
import { channelDisplayName } from "@/features/spaces/channelKinds";
import { usePermissions } from "@/features/spaces/usePermissions";
import { offersPosting, postingBlock } from "@/features/spaces/postingLimits";
import { canReleaseInto } from "./releaseListing";

interface VisibilityPickerProps {
  value: MusicVisibility;
  onChange: (v: MusicVisibility) => void;
  spaceId: string;
  onSpaceIdChange: (id: string) => void;
  channelId?: string;
  onChannelIdChange?: (id: string) => void;
  /** Restrict the choices (a shared project offers only public / private). */
  options?: readonly MusicVisibility[];
  /** The release is published: keeping it on this device takes that down. */
  published?: boolean;
}

/** Scopes a shared-project release may use: no `space` (the relay's h-gate
 *  needs the author to be a member) and no `local` (other holders must see it). */
export const SHARED_VISIBILITIES: readonly MusicVisibility[] = ["public", "private"];

const OPTIONS: { value: MusicVisibility; label: string; desc: string; icon: typeof Globe }[] = [
  { value: "public", label: "Public", desc: "Discoverable by everyone", icon: Globe },
  { value: "private", label: "Private", desc: "Only you and collaborators", icon: Lock },
  { value: "space", label: "Space", desc: "Visible to space members only", icon: Users },
  { value: "local", label: "Local", desc: "Stored on this device only", icon: HardDrive },
];

export function VisibilityPicker({ value, onChange, spaceId, onSpaceIdChange, channelId, onChannelIdChange, options, published }: VisibilityPickerProps) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const spaces = useAppSelector((s) => s.spaces.list);
  const offered = spaces.filter((s) => canReleaseInto(s, pubkey));
  // The release may already be in a space that isn't offered.
  const elsewhere = spaceId && !offered.some((s) => s.id === spaceId);
  const allChannels = useAppSelector((s) => s.spaces.channels);

  // The selected space's music channels: those I can post in, and the one the
  // release is in already.
  const { rights } = usePermissions(value === "space" && spaceId ? spaceId : null);
  const allMusic = spaceId ? (allChannels[spaceId] ?? []).filter((c) => c.type === "music") : [];
  const musicChannels = allMusic.filter((c) => c.id === channelId || offersPosting(rights, c));
  const blocked = postingBlock(rights, allMusic.find((c) => c.id === channelId));

  return (
    <div>
      <label className="mb-1 block text-xs font-medium text-soft">Visibility</label>
      <div className="space-y-1">
        {OPTIONS.filter((opt) => !options || options.includes(opt.value)).map((opt) => {
          const Icon = opt.icon;
          return (
            <label
              key={opt.value}
              className={`flex cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 text-sm transition-colors ${
                value === opt.value ? "bg-primary/8 text-heading" : "text-soft hover:bg-surface"
              }`}
            >
              <input
                type="radio"
                name="visibility"
                value={opt.value}
                checked={value === opt.value}
                onChange={() => onChange(opt.value)}
                className="sr-only"
              />
              <Icon size={14} />
              <span className="font-medium">{opt.label}</span>
              <span className="ml-auto text-xs text-muted">{opt.desc}</span>
            </label>
          );
        })}
      </div>
      {value === "local" && published && (
        <p role="status" className="mt-1 text-[10px] leading-snug text-muted">
          What is published will be deleted, with its plays and earlier versions.
        </p>
      )}
      {value === "space" && (
        <>
          <select
            value={spaceId}
            onChange={(e) => {
              onSpaceIdChange(e.target.value);
              onChannelIdChange?.("");
            }}
            className="mt-2 w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading outline-none focus:border-primary/30"
          >
            <option value="">Select a space</option>
            {elsewhere && (
              <option value={spaceId}>{spaces.find((s) => s.id === spaceId)?.name ?? "A space you haven't joined"}</option>
            )}
            {offered.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          {elsewhere && (
            <p role="status" className="mt-1 text-[10px] leading-snug text-muted">
              You can&apos;t post music in this space now, so its relay may refuse the change.
            </p>
          )}
          {onChannelIdChange && allMusic.length > 1 && musicChannels.length > 0 && (
            <select
              value={channelId ?? ""}
              onChange={(e) => onChannelIdChange(e.target.value)}
              className="mt-1.5 w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading outline-none focus:border-primary/30"
            >
              <option value="">Default music channel</option>
              {musicChannels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {channelDisplayName(ch)} {ch.feedMode === "curated" ? "(Curated)" : ""}
                </option>
              ))}
            </select>
          )}
          {blocked && (
            <p role="status" className="mt-1.5 text-xs text-muted">
              {blocked}
            </p>
          )}
        </>
      )}
    </div>
  );
}
