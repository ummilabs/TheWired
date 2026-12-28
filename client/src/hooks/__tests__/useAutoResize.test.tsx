import { useRef } from "react";
import { it, expect, beforeEach, afterEach } from "vitest";
import { render } from "@testing-library/react";
import { captureResizeObservers } from "@/__tests__/helpers/virtualList";
import { useAutoResize } from "../useAutoResize";

function Box({ value }: { value: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoResize(ref, value, 150);
  return <textarea ref={ref} value={value} readOnly />;
}
const box = () => document.querySelector("textarea")!;

/** How high the text is, or 0 while the box is in something hidden. */
let textHeight = 0;
let observers: ReturnType<typeof captureResizeObservers>;
const resized = () => {
  observers.fire(box().parentElement!);
  observers.fire(box());
};

beforeEach(() => {
  observers = captureResizeObservers();
  Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
    configurable: true,
    // As in a browser: never less than the height the box was given.
    get: () => textHeight && Math.max(textHeight, parseFloat(box().style.height) || 0),
  });
});
afterEach(() => {
  observers.restore();
  delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
});

it("is as high as its text, up to a limit from which on it scrolls", () => {
  textHeight = 40;
  const { rerender } = render(<Box value="two lines" />);
  expect(box().style).toMatchObject({ height: "40px", overflowY: "hidden" });
  textHeight = 400;
  rerender(<Box value="many lines" />);
  expect(box().style).toMatchObject({ height: "150px", overflowY: "auto" });
  textHeight = 20;
  rerender(<Box value="one line" />);
  expect(box().style).toMatchObject({ height: "20px", overflowY: "hidden" });
});

it("fits a text that came while the box was hidden as soon as it is shown", () => {
  textHeight = 0;
  const { rerender } = render(<Box value="" />);
  rerender(<Box value="a message that came back" />);
  resized();
  expect(box().style.height).not.toBe("0px");
  textHeight = 60;
  resized();
  expect(box().style).toMatchObject({ height: "60px", overflowY: "hidden" });
});
