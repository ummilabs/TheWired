import { useCallback, useEffect, useRef, useState } from "react";

/** As long as `.animate-highlight-flash` runs. */
const FLASH_MS = 1500;

/**
 * The message a jump landed on, highlighted for a moment: its key and the
 * function that sets it. There is one timer. The next jump starts it anew, and
 * it ends with the view.
 */
export function useJumpHighlight(): [string | null, (key: string) => void] {
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const highlight = useCallback((key: string) => {
    clearTimeout(timer.current);
    setHighlighted(key);
    timer.current = setTimeout(() => setHighlighted(null), FLASH_MS);
  }, []);

  return [highlighted, highlight];
}
