import { useState } from "react";
import { Globe, Lock, Users, type LucideIcon } from "lucide-react";
import type { UploadContext } from "@ishtarservices/core";
import { useAppSelector } from "@/store/hooks";
import { noteAudiences, releaseNoteScope, type NoteAudience } from "./annotationActions";

interface AudienceView {
  label: string;
  Icon: LucideIcon;
  style: string;
  /** Where the note's attachments go (docs/MEDIA_STORAGE.md §1). A note for a
   *  space takes the space-asset rules: our server, unscoped. */
  uploadContext: UploadContext;
}

const VIEWS: Record<Exclude<NoteAudience, "release">, AudienceView> = {
  public: {
    label: "Public",
    Icon: Globe,
    style: "bg-surface/60 text-muted hover:text-soft",
    uploadContext: { kind: "public" },
  },
  space: {
    label: "Space",
    Icon: Users,
    style: "bg-blue-500/10 text-blue-400 ring-1 ring-blue-500/20",
    uploadContext: { kind: "spaceAsset" },
  },
  me: {
    label: "Only me",
    Icon: Lock,
    style: "bg-amber-500/10 text-amber-400 ring-1 ring-amber-500/20",
    uploadContext: { kind: "private" },
  },
};

/** The "who is this note for" control of the note composers. The choices follow
 *  the release: a note on one that isn't public can't be public either. */
export function useNoteAudience(targetRef: string) {
  const release = useAppSelector((s) => s.music.tracks[targetRef] ?? s.music.albums[targetRef]);
  const spaces = useAppSelector((s) => s.spaces.list);
  const [picked, setPicked] = useState<NoteAudience>("public");
  const [spaceId, setSpaceId] = useState<string | null>(null);

  const options = noteAudiences(release, spaces.length > 0);
  const audience = options.includes(picked) ? picked : options[0];
  const view: AudienceView =
    audience !== "release"
      ? VIEWS[audience]
      : releaseNoteScope(release, spaces).isPrivate
        ? { ...VIEWS.me, label: "People with access", Icon: Users }
        : { ...VIEWS.space, label: "Space members" };

  return {
    ...view,
    audience,
    spaces,
    spaceId,
    setSpaceId,
    /** False while the space still has to be chosen. */
    ready: audience !== "space" || !!spaceId,
    next: () => setPicked(options[(options.indexOf(audience) + 1) % options.length]),
    reset: () => {
      setPicked("public");
      setSpaceId(null);
    },
  };
}
