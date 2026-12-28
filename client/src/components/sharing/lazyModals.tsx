/**
 * The two dialogs a post, a release or a chat with the assistant is shared
 * through, as lazy chunks: each is a drop-in for the modal it loads (same name,
 * same props). Notes put them within reach of the startup code, and few notes
 * are ever shared.
 */
import { lazyModal } from "@/components/ui/lazyView";

/** Send something to a person. */
export const RecipientPickerModal = lazyModal(
  () => import("./RecipientPickerModal").then((m) => ({ default: m.RecipientPickerModal })),
  "recipient-picker",
);

/** Post something in a channel of a space. */
export const SpacePickerModal = lazyModal(
  () => import("./SpacePickerModal").then((m) => ({ default: m.SpacePickerModal })),
  "space-picker",
);
