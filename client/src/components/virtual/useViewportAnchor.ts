import { useEffect, useRef, useState } from "react";
import { ViewportAnchor } from "@/lib/virtual/viewportAnchor";
import { onVirtualizerScroll } from "@/lib/virtual/virtualizerScrolls";

export interface PlaceKeeper {
  /** Rows are being added above the viewport: the scroll that makes room for
   *  them is not a new place. */
  expectShift: ViewportAnchor["expectShift"];
  /** Rows are being taken out at or above the reader's row. */
  expectRemoval: ViewportAnchor["expectRemoval"];
  readerRows: ViewportAnchor["readerRows"];
}

/**
 * Keep the reader's place in a virtualized list while it is at rest (see
 * `ViewportAnchor`). `scroller` is the scrolling element and `list` the element
 * whose children are the rendered rows; nothing happens until both exist.
 */
export function useViewportAnchor(
  scroller: HTMLElement | null,
  list: HTMLElement | null,
  isPinned?: () => boolean,
): PlaceKeeper {
  const keeperRef = useRef<ViewportAnchor | null>(null);
  useEffect(() => {
    if (!scroller || !list) return;
    const keeper = new ViewportAnchor({ scroller, list, isPinned });
    keeperRef.current = keeper;
    const onScroll = () => keeper.onScroll();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    // The virtualizer's own scrolls: the keeper answers them as they happen.
    const stopListening = onVirtualizerScroll(scroller, (delta, method) => {
      if (delta !== 0) keeper.onVirtualizerScroll(method);
    });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => keeper.onResize());
      // With its padding, which stands for the rows that are not rendered.
      observer.observe(list, { box: "border-box" });
      observer.observe(scroller);
    }
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      stopListening();
      observer?.disconnect();
      keeper.dispose();
      if (keeperRef.current === keeper) keeperRef.current = null;
    };
    // `isPinned` reads a ref; its identity does not matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scroller, list]);

  const [handle] = useState<PlaceKeeper>(() => ({
    expectShift: () => keeperRef.current?.expectShift(),
    expectRemoval: (was, index) => keeperRef.current?.expectRemoval(was, index) ?? 0,
    readerRows: () => keeperRef.current?.readerRows() ?? null,
  }));
  return handle;
}
