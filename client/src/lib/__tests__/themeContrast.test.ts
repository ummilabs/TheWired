import { describe, expect, it } from "vitest";
import {
  applyDerivedVars,
  blendRGB,
  contrastRatio,
  deriveTokens,
  hslToRGB,
  isDarkTheme,
  MIN_TEXT_CONTRAST,
  parseHSL,
  shiftL,
  toCSS,
} from "../themeEngine";
import { PRESETS } from "../themePresets";
import type { DerivedTokens } from "../themeTypes";

type RGB = ReturnType<typeof hslToRGB>;

const COMPONENTS = import.meta.glob<string>(["/src/**/*.tsx", "!/src/**/__tests__/**"], {
  query: "?raw",
  import: "default",
  eager: true,
});
const [CODE_COLORS] = Object.values(
  import.meta.glob<string>("/src/features/ai/markdown/codeColors.css", { query: "?raw", import: "default", eager: true }),
);

const presets = Object.values(PRESETS);
const light = presets.filter((p) => !isDarkTheme(p.colors.background));
const dark = presets.filter((p) => isDarkTheme(p.colors.background));

const tokensOf = (p: (typeof presets)[number]) =>
  deriveTokens(p.colors.background, p.colors.foreground, p.colors.primary);

/** An opaque `hsl(h s% l%)` token as RGB. */
const rgb = (css: string): RGB => {
  expect(css).toMatch(/^hsl\([^/]+\)$/);
  return hslToRGB(parseHSL(css.slice(4, -1)));
};
const hex = (value: string): RGB => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16) / 255) as RGB;

/** sRGB to OKLCH (hue in radians) and back, clipped to sRGB as browsers do. */
function toOklch(colour: RGB): RGB {
  const [r, g, b] = colour.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, Math.hypot(A, B), Math.atan2(B, A)];
}
function fromOklch([L, C, h]: RGB): RGB {
  const [A, B] = [C * Math.cos(h), C * Math.sin(h)];
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ].map((c) => {
    const v = Math.min(1, Math.max(0, c));
    return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
  }) as RGB;
}

/** Every surface accent text is put on, plain and under an accent tint. */
function surfaces(t: DerivedTokens): [string, RGB][] {
  return (["background", "panel", "card", "field", "popover"] as const).flatMap((name) =>
    [0, 0.1, 0.15].map((tint): [string, RGB] => [
      `${name} + ${tint * 100}% accent`,
      blendRGB(rgb(t.primary), rgb(t[name]), tint),
    ]),
  );
}

describe("contrastRatio", () => {
  it("matches the reference values", () => {
    expect(contrastRatio([0, 0, 0], [1, 1, 1])).toBeCloseTo(21, 5);
    expect(contrastRatio(hex("#777777"), hex("#ffffff"))).toBeCloseTo(4.48, 2);
    expect(contrastRatio(hslToRGB(parseHSL("0 100% 50%")), [1, 1, 1])).toBeCloseTo(4.0, 1);
  });
});

describe("accent text (primary-soft)", () => {
  it("covers light and dark presets", () => {
    expect(light.length).toBeGreaterThanOrEqual(7);
    expect(dark.length).toBeGreaterThanOrEqual(14);
  });

  it.each(light.map((p) => [p.key, p] as const))("reads on every surface of %s", (_key, preset) => {
    const t = tokensOf(preset);
    for (const [name, behind] of surfaces(t)) {
      expect(contrastRatio(rgb(t.primarySoft), behind), name).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    }
  });

  it.each(dark.map((p) => [p.key, p] as const))("is the accent 10 points lighter on %s, and reads", (_key, preset) => {
    const t = tokensOf(preset);
    expect(t.primarySoft).toBe(toCSS(shiftL(parseHSL(preset.colors.primary), 10)));
    expect(contrastRatio(rgb(t.primarySoft), rgb(t.background))).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  });

  it("reads on light themes people make themselves, down to a pale accent", () => {
    for (const primary of ["50 95% 60%", "180 90% 85%", "0 0% 100%", "120 100% 5%", "300 70% 40%"]) {
      const t = deriveTokens("40 30% 88%", "0 0% 10%", primary);
      expect(contrastRatio(rgb(t.primarySoft), rgb(t.background)), primary).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    }
  });
});

describe("links drawn in the accent itself", () => {
  it("switch to the readable accent on light themes", () => {
    expect(Object.keys(COMPONENTS).length).toBeGreaterThan(100);
    const missing = Object.entries(COMPONENTS).flatMap(([file, text]) =>
      [...text.matchAll(/"[^"\n]*"/g)]
        .map((m) => m[0])
        .filter((s) => /(?<![\w:-])text-primary(?![\w-])/.test(s) && s.includes("hover:underline"))
        .filter((s) => !s.includes("light:text-primary-soft"))
        .map((s) => `${file}: ${s}`),
    );
    expect(missing).toEqual([]);
  });
});

describe("the light class on the root element", () => {
  it("follows the theme, for the `light:` styles and the code colours", () => {
    const { classList } = document.documentElement;
    applyDerivedVars("220 16% 97.5%", "236 58% 52%", false, 0.5);
    expect(classList.contains("light")).toBe(true);
    applyDerivedVars("228 10% 6.5%", "236 62% 63%", true, 0.5);
    expect(classList.contains("light")).toBe(false);
  });
});

describe("code in AI answers", () => {
  /** Colour per kind of token, named by the first class of its rule. */
  const colours = Object.fromEntries(
    [...CODE_COLORS.matchAll(/^([^\n{}]+?),?(?:\n[^{}]+)? \{\n  --code: (#[0-9a-f]{6});/gm)].map((m) => [m[1], m[2]]),
  );
  const background = (kind: string) => new RegExp(`\\.ai-code \\${kind} \\{\\n  background: (#\\w{6});`).exec(CODE_COLORS)?.[1];
  const DIFF = [".hljs-addition", ".hljs-deletion"];

  // What the light rules do: `oklch(from <colour> L c h)` for the text,
  // `oklch(from <colour> L C h)` behind the lines of a diff.
  const textL = Number(/color: oklch\(from var\(--code\) ([\d.]+) c h\)/.exec(CODE_COLORS)?.[1]);
  const [, diffL, diffC] = (/background: oklch\(from var\(--code\) ([\d.]+) ([\d.]+) h\)/.exec(CODE_COLORS) ?? []).map(Number);

  it("is read from the stylesheet whole", () => {
    expect(Object.keys(colours)).toHaveLength(12);
    expect(CODE_COLORS.match(/--code: #/g)).toHaveLength(12);
    for (const kind of DIFF) expect(background(kind), kind).toBeDefined();
    expect(textL).toBeGreaterThan(0);
    expect(diffL).toBeGreaterThan(textL);
    expect(diffC).toBeGreaterThan(0);
  });

  it.each(light.map((p) => [p.key, p] as const))("reads on the code panel of %s", (_key, preset) => {
    const t = tokensOf(preset);
    expect(contrastRatio(rgb(t.body), rgb(t.panel))).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    for (const [kind, colour] of Object.entries(colours)) {
      const [, c, h] = toOklch(hex(colour));
      const behind = DIFF.includes(kind) ? fromOklch([diffL, diffC, h]) : rgb(t.panel);
      expect(contrastRatio(fromOklch([textL, c, h]), behind), kind).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    }
  });

  it.each(dark.map((p) => [p.key, p] as const))("reads on the code panel of %s", (_key, preset) => {
    const panel = rgb(tokensOf(preset).panel);
    for (const [kind, colour] of Object.entries(colours)) {
      const own = background(kind);
      // GitHub's blue for a Markdown heading: bold, and left as it was.
      const least = kind === ".hljs-section" ? 3.3 : MIN_TEXT_CONTRAST;
      expect(contrastRatio(hex(colour), own ? hex(own) : panel), kind).toBeGreaterThanOrEqual(least);
    }
  });
});
