import { store } from "@/store";
import { addNotification } from "@/store/slices/notificationSlice";

/** Tell the person that one of their lists was not changed, and why. */
export function tellNotSaved(title: string, failure: unknown): void {
  // `ListNotSaved` (ownListWrite) explains itself. Anything else, a chunk that
  // did not load say, would only read as noise.
  const explained = failure instanceof Error && failure.name === "ListNotSaved";
  store.dispatch(
    addNotification({
      id: `list-${Date.now()}`,
      type: "chat",
      title,
      body: explained ? failure.message : "Try again, or restart the app.",
      timestamp: Date.now(),
    }),
  );
}
