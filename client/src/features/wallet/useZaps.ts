import { useMemo } from "react";
import { mutedBy, selectMuteRules } from "@/lib/content/muted";
import { useAppSelector } from "@/store/hooks";
import { selectZapMap, type ZapReceiptEntry } from "@/store/slices/zapsSlice";

/** The zaps on an event, as the reader may see them: one whose comment is
 *  muted loses the comment, and still counts. */
export function useZaps(eventId: string): Record<string, ZapReceiptEntry> | undefined {
  const map = useAppSelector((s) => selectZapMap(s, eventId));
  const rules = useAppSelector(selectMuteRules);
  return useMemo(() => {
    if (!map) return undefined;
    const shown = (zap: ZapReceiptEntry) =>
      mutedBy({ id: "", pubkey: zap.zapper ?? "", tags: [], content: zap.comment }, rules) ? { ...zap, comment: "" } : zap;
    return Object.fromEntries(Object.entries(map).map(([id, zap]) => [id, shown(zap)]));
  }, [map, rules]);
}
