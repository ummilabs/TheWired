import { describe, it, expect, vi, afterEach } from "vitest";
import { onWindowHidden } from "../windowHidden";

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
  setVisibility("visible");
});

describe("onWindowHidden", () => {
  it("runs when the window goes out of sight, not when it comes back", () => {
    const onHidden = vi.fn();
    const stop = onWindowHidden(onHidden);

    setVisibility("hidden");
    expect(onHidden).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    expect(onHidden).toHaveBeenCalledTimes(1);

    setVisibility("hidden");
    expect(onHidden).toHaveBeenCalledTimes(2);
    stop();
  });

  it("stops when unsubscribed", () => {
    const onHidden = vi.fn();
    const stop = onWindowHidden(onHidden);
    stop();

    setVisibility("hidden");
    expect(onHidden).not.toHaveBeenCalled();
  });
});
