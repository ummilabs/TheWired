import { cn } from "@/lib/utils";
import type { FormNotice } from "./useProfileForm";

const TONES = { error: "text-red-400", newer: "text-amber-400", saved: "text-green-400" };

/** What came of saving the profile, below its form. */
export function ProfileFormNotice({ notice }: { notice: FormNotice | null }) {
  if (!notice) return null;
  return (
    <p role={notice.tone === "error" ? "alert" : "status"} className={cn("mt-3 text-xs", TONES[notice.tone])}>
      {notice.text}
    </p>
  );
}
