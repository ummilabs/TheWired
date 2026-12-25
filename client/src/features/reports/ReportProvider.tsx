import { createContext, useContext, useState, type ReactNode } from "react";
import { lazyModal } from "@/components/ui/lazyView";
import type { NostrEvent } from "@/types/nostr";

const ReportDialog = lazyModal(
  () => import("./ReportDialog").then((m) => ({ default: m.ReportDialog })),
  "report",
);

/** What is reported: an account, or one note or message of it. */
export type ReportTarget = { pubkey: string } | NostrEvent;

const ReportContext = createContext<(target: ReportTarget) => void>(() => {});

/** Opens the report dialog. */
export const useReport = () => useContext(ReportContext);

/** Holds the one report dialog, at the root of the shell: the menus and
 *  popovers it is opened from close as it opens. */
export function ReportProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<ReportTarget | null>(null);
  return (
    <ReportContext.Provider value={setTarget}>
      {children}
      {target && <ReportDialog target={target} onClose={() => setTarget(null)} />}
    </ReportContext.Provider>
  );
}
