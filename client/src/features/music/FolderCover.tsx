import { Folder } from "lucide-react";
import { cn } from "@/lib/utils";
import { useCover } from "./useCover";

/** A folder's cover: its first member's artwork, or the folder glyph when
 *  there is none or it fails to load (a dead blob URL must not leave a
 *  broken-image box). */
export function FolderCover({ uri, className, iconSize = 18 }: { uri: string | null; className: string; iconSize?: number }) {
  const { src, onError } = useCover(uri);
  if (src) return <img src={src} alt="" className={cn(className, "object-cover")} onError={onError} />;
  return (
    <div className={cn(className, "flex items-center justify-center bg-card")}>
      <Folder size={iconSize} className="text-muted" />
    </div>
  );
}
