import { useEffect, useRef, useState } from "react";

/**
 * A key an input method is using: while Japanese or Chinese words are being
 * chosen, Enter accepts them and the arrows walk through them. WebKit reports
 * that Enter when the choice is already over; only its key code still tells.
 */
export const isInputMethodKey = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229;

/**
 * The keys of a list that completes `text`, what is being typed, and the entry
 * they are on. The list hears a key before the text box does and keeps it: the
 * Enter that picks a name must not send the message as well. While the list is
 * empty, and so not there to be seen, every key is the text box's.
 */
export function useListKeys(text: string, count: number, pick: (index: number) => void, close: () => void) {
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  // Another text starts at the top again.
  useEffect(() => {
    setActive(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [text]);

  // After every render, so that it always knows the list that is on screen.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (count === 0 || isInputMethodKey(e)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const next = (active + (e.key === "ArrowDown" ? 1 : count - 1)) % count;
        setActive(next);
        listRef.current?.children[next]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" || e.key === "Tab") pick(active);
      else if (e.key === "Escape") close();
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  });

  return { active, setActive, listRef };
}
