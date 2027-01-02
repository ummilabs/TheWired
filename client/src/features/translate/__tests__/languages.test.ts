import { describe, expect, it } from "vitest";
import { engineCode, isNearReader, languageName, reads } from "../languages";

describe("language codes", () => {
  it.each([
    ["en-US", "en"],
    ["es_MX.UTF-8", "es"],
    ["zh-CN", "zh-Hans"],
    ["zh-Hans-HK", "zh-Hans"],
    ["zh-TW", "zh-Hant"],
    ["zh-Hant", "zh-Hant"],
    ["nn-NO", "nb"],
    ["iw", "he"],
    ["fil-PH", "tl"],
    ["constructor", "constructor"],
  ])("%s is %s to the engine", (locale, code) => expect(engineCode(locale)).toBe(code));

  it("names them in the app's language", () => {
    expect(languageName("es")).toBe("Spanish");
    expect(languageName("zh-Hans")).toMatch(/Chinese/);
  });

  it("counts what a reader can read anyway", () => {
    expect(reads(["en", "da"], "nb")).toBe(true);
    expect(reads(["zh-Hans"], "zh-Hant")).toBe(true);
    expect(reads(["en"], "es")).toBe(false);
    expect(isNearReader(["es"], "pt")).toBe(true);
    expect(isNearReader(["en"], "pt")).toBe(false);
  });
});
