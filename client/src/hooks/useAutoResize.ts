import { useEffect, type RefObject } from "react";

/**
 * Auto-resize a textarea to fit its content, up to a max height.
 * Beyond maxHeight the textarea becomes scrollable.
 */
export function useAutoResize(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  maxHeight = 150,
) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      // Reset to auto so scrollHeight reflects true content height
      el.style.height = "auto";
      const { scrollHeight } = el;
      // Inside something hidden there is nothing to measure.
      if (scrollHeight === 0) return false;
      el.style.height = `${Math.min(scrollHeight, maxHeight)}px`;
      el.style.overflowY = scrollHeight > maxHeight ? "auto" : "hidden";
      return true;
    };
    if (fit()) return;
    // Its size changes when it is shown.
    const shown = new ResizeObserver(() => {
      if (fit()) shown.disconnect();
    });
    shown.observe(el);
    return () => shown.disconnect();
  }, [ref, value, maxHeight]);
}
