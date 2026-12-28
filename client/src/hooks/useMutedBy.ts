import { createContext, useContext, useMemo } from "react";
import { mutedBy, selectMuteRules, type MutedBy, type Written } from "@/lib/content/muted";
import { useAppSelector } from "@/store/hooks";

/** The muted account whose posts the reader asked to see, on its own profile. */
export const ShownAccount = createContext<string | null>(null);

/** Why the person's mute list hides `event`, or null (see `mutedBy`). */
export function useMutedBy(event: Written | undefined, text?: string): MutedBy | null {
  const rules = useAppSelector(selectMuteRules);
  const shown = useContext(ShownAccount);
  return useMemo(
    () => (event && event.pubkey !== shown ? mutedBy(event, rules, text) : null),
    [event, rules, text, shown],
  );
}
