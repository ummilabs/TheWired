import { afterEach, describe, expect, it, vi } from "vitest";
import { formatAgo, formatRelativeVerbose } from "../useRelativeTime";

const NOW = 1_760_000_000;
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

afterEach(() => {
  vi.useRealTimers();
});

describe("formatRelativeVerbose", () => {
  it.each([
    [0, "just now"],
    [59, "just now"],
    [MINUTE, "1 minute ago"],
    [59 * MINUTE + 59, "59 minutes ago"],
    [HOUR, "1 hour ago"],
    [23 * HOUR, "23 hours ago"],
    [DAY, "1 day ago"],
    [29 * DAY, "29 days ago"],
    [30 * DAY, "1 month ago"],
    [359 * DAY, "11 months ago"],
    [365 * DAY, "1 year ago"],
    [3 * 365 * DAY, "3 years ago"],
  ])("%i seconds is %s", (age, text) => {
    vi.useFakeTimers({ now: NOW * 1000 });
    expect(formatRelativeVerbose(NOW - age)).toBe(text);
  });

  // An event's own time is its author's word.
  it.each([
    ["ahead of this clock", NOW + DAY],
    ["not a number", Number.NaN],
  ])("a time that is %s is just now", (_what, at) => {
    vi.useFakeTimers({ now: NOW * 1000 });
    expect(formatRelativeVerbose(at)).toBe("just now");
  });
});

describe("formatAgo", () => {
  it.each([
    [0, "just now"],
    [59, "just now"],
    [MINUTE, "1m ago"],
    [59 * MINUTE + 59, "59m ago"],
    [HOUR, "1h ago"],
    [DAY - 1, "23h ago"],
    [DAY, "1d ago"],
    [30 * DAY - 1, "29d ago"],
    [30 * DAY, new Date((NOW - 30 * DAY) * 1000).toLocaleDateString()],
  ])("%i seconds is %s", (age, text) => {
    vi.useFakeTimers({ now: NOW * 1000 });
    expect(formatAgo(NOW - age)).toBe(text);
  });
});
