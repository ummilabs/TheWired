import { useEffect, useRef, useState } from "react";
import { useAppDispatch } from "@/store/hooks";
import { addNotification } from "@/store/slices/notificationSlice";
import type { SavedKey } from "./savedList";
import { setSaved, useSaved } from "./savedStore";

export interface SaveToggle {
  /** On the list, as far as is known: false until a copy of it was read. */
  saved: boolean;
  /** Another client saved it in the public half. */
  isPublic: boolean;
  /** Being added (true) or taken off (false) right now. */
  change: boolean | undefined;
  /** Why the last change did not happen, in words for the person. */
  reason: string | null;
  toggle: () => Promise<void>;
}

/**
 * One item's place on the saved list, and the switch for it.
 *
 * A change can take a while (relays, a signer that asks). When it fails and
 * the control is still `visible`, the control says why; when the person has
 * closed it or gone elsewhere, a notification does.
 */
export function useSaveToggle(key: SavedKey, visible: boolean): SaveToggle {
  const { items, pending } = useSaved();
  const dispatch = useAppDispatch();
  const [reason, setReason] = useState<string | null>(null);
  const item = items?.find((i) => i.key === key);

  const isVisible = useRef(false);
  useEffect(() => {
    isVisible.current = visible;
    if (!visible) setReason(null);
    return () => {
      isVisible.current = false;
    };
  }, [visible]);

  const toggle = async () => {
    setReason(null);
    const failure = await setSaved(key, !item);
    if (!failure) return;
    if (isVisible.current) {
      setReason(failure);
      return;
    }
    dispatch(
      addNotification({
        id: `saved-items-${Date.now()}`,
        type: "chat",
        title: "Your saved items were not changed",
        body: failure,
        timestamp: Date.now(),
      }),
    );
  };

  return { saved: !!item, isPublic: !!item?.isPublic, change: pending.get(key), reason, toggle };
}
