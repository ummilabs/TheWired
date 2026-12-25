import { Suspense, useCallback, useRef, useState } from "react";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { PopoverMenuItem, PopoverMenuSeparator } from "@/components/ui/PopoverMenu";
import { namesEncryptedSpace } from "@/features/spaces/e2ee/spaceIdFormat";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";

/**
 * The part of the save controls that is in the startup bundle: where they go,
 * and what is there until they have loaded. Nothing else of this feature may
 * be imported statically from outside it, except by `ownListWriters`, which is
 * loaded on demand too (bundleHygiene.test.ts).
 */

const load = () => import("./SaveControls");
const Item = lazyWithRetry(() => load().then((m) => ({ default: m.SaveMenuItem })));
const Button = lazyWithRetry(() => load().then((m) => ({ default: m.SaveButton })));

/**
 * A part of a note's menu: a separator and "Save note". The menu does not
 * wait for it: it loads when the menu is first opened, and a line with the
 * same words holds its place.
 */
export function LazySaveMenuItem({ event, open }: { event: NostrEvent; open: boolean }) {
  const [wasOpen, setWasOpen] = useState(open);
  if (open && !wasOpen) setWasOpen(true);
  // A click that came before the item had loaded, for the item to act on.
  const clicked = useRef(false);
  // The item, what holds its place and the line that says it did not load take
  // each other's place. Whoever got there with the keyboard stays there.
  const hadFocus = useRef(false);
  const inPlace = useCallback((button: HTMLButtonElement) => {
    if (hadFocus.current) button.focus();
    return () => {
      hadFocus.current = button === document.activeElement;
    };
  }, []);
  // Nothing said in an encrypted space is saved outside of it.
  if (!wasOpen || namesEncryptedSpace(event.tags)) return null;

  const label = event.kind === EVENT_KINDS.LONG_FORM ? "Save article" : "Save note";
  return (
    <>
      <PopoverMenuSeparator />
      <ErrorBoundary
        label="save-menu-item"
        fallback={({ retry }) => (
          <PopoverMenuItem ref={inPlace} label={`${label}: not loaded. Try again.`} onClick={retry} />
        )}
      >
        <Suspense
          fallback={
            <PopoverMenuItem
              ref={inPlace}
              icon={<span className="w-3.5" />}
              label={label}
              onClick={() => {
                clicked.current = true;
              }}
            />
          }
        >
          <Item event={event} label={label} open={open} clicked={clicked} inPlace={inPlace} />
        </Suspense>
      </ErrorBoundary>
    </>
  );
}

/** "Save" at the right of an article's toolbar. Nothing until it has loaded. */
export function LazySaveButton({ eventId }: { eventId: string }) {
  return (
    <ErrorBoundary label="save-button" fallback={null}>
      <Suspense fallback={null}>
        <Button eventId={eventId} />
      </Suspense>
    </ErrorBoundary>
  );
}
