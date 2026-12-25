import { describe, expect, it } from "vitest";
import TAILWIND from "tailwindcss/theme.css?raw";
import {
  applyDerivedVars,
  applyTokens,
  blendRGB,
  contrastRatio,
  deriveTokens,
  hslToRGB,
  isDarkTheme,
  lerpL,
  MIN_LARGE_CONTRAST,
  MIN_TEXT_CONTRAST,
  parseHSL,
  shiftL,
  toCSS,
} from "../themeEngine";
import { PRESETS } from "../themePresets";

type RGB = ReturnType<typeof hslToRGB>;

const COMPONENTS = import.meta.glob<string>(["/src/**/*.{ts,tsx}", "!/src/**/__tests__/**"], {
  query: "?raw",
  import: "default",
  eager: true,
});
const [CODE_COLORS] = Object.values(
  import.meta.glob<string>("/src/features/ai/markdown/codeColors.css", { query: "?raw", import: "default", eager: true }),
);

const [INDEX_CSS] = Object.values(
  import.meta.glob<string>("/src/index.css", { query: "?raw", import: "default", eager: true }),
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

/** A colour of Tailwind's own palette, `red-500`. */
function tailwind(name: string): RGB {
  const m = new RegExp(`--color-${name}: oklch\\(([\\d.]+)% ([\\d.]+) ([\\d.]+)\\)`).exec(TAILWIND);
  expect(m, name).not.toBeNull();
  const [l, c, h] = (m ?? []).slice(1).map(Number);
  return fromOklch([l / 100, c, (h * Math.PI) / 180]);
}

/** How far apart two colours look: distance in OKLab. 0.02 can just be seen. */
function difference(a: RGB, b: RGB): number {
  const [p, q] = [a, b].map(toOklch).map(([l, c, h]) => [l, c * Math.cos(h), c * Math.sin(h)]);
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

/** What text rests on: the opaque surfaces, and a glass dialog over the
 *  strongest scrim a dialog has (`bg-black/70`). */
function surfaces(preset: (typeof presets)[number]): [string, RGB][] {
  const t = tokensOf(preset);
  const { background, primary } = preset.colors;
  applyDerivedVars(background, primary, isDarkTheme(background), 0.5);
  const glass = /^hsl\((.+) \/ ([\d.]+)\)$/.exec(document.documentElement.style.getPropertyValue("--glass-bg"));
  expect(glass?.[1]).toBe(background);
  const scrim = blendRGB([0, 0, 0], rgb(t.background), 0.7);
  return [
    ...(["background", "panel", "card", "field", "popover"] as const).map((name): [string, RGB] => [name, rgb(t[name])]),
    ["dialog", blendRGB(rgb(t.background), scrim, Number(glass?.[2]))],
  ];
}

/** Those surfaces, plain and under the tints that selected options, chips and
 *  quiet buttons have. */
const tintedSurfaces = (preset: (typeof presets)[number]): [string, RGB][] =>
  surfaces(preset).flatMap(([name, behind]) =>
    [0, 0.1, 0.15, 0.2].map((tint): [string, RGB] => [
      `${name} + ${tint * 100}% accent`,
      blendRGB(rgb(tokensOf(preset).primary), behind, tint),
    ]),
  );

describe("contrastRatio", () => {
  it("matches the reference values", () => {
    expect(contrastRatio([0, 0, 0], [1, 1, 1])).toBeCloseTo(21, 5);
    expect(contrastRatio(hex("#777777"), hex("#ffffff"))).toBeCloseTo(4.48, 2);
    expect(contrastRatio(hslToRGB(parseHSL("0 100% 50%")), [1, 1, 1])).toBeCloseTo(4.0, 1);
  });
});

describe("the presets", () => {
  it("cover light and dark themes", () => {
    expect(light.length).toBeGreaterThanOrEqual(7);
    expect(dark.length).toBeGreaterThanOrEqual(14);
  });
});

describe("accent text", () => {
  it.each(light.map((p) => [p.key, p] as const))("reads on every surface of %s", (_key, preset) => {
    const t = tokensOf(preset);
    for (const [name, behind] of tintedSurfaces(preset)) {
      expect(contrastRatio(rgb(t.primaryText), behind), `text-primary on ${name}`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
      expect(contrastRatio(rgb(t.primarySoft), behind), `text-primary-soft on ${name}`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    }
  });

  it.each(dark.map((p) => [p.key, p] as const))("is the accent, and the accent 10 points lighter, on %s", (_key, preset) => {
    const t = tokensOf(preset);
    expect(t.primaryText).toBe(t.primary);
    expect(t.primarySoft).toBe(toCSS(shiftL(parseHSL(preset.colors.primary), 10)));
    expect(contrastRatio(rgb(t.primarySoft), rgb(t.background))).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  });

  it("leaves fills and borders in the accent itself", () => {
    for (const preset of presets) expect(tokensOf(preset).primary, preset.key).toBe(toCSS(preset.colors.primary));
  });

  it("reads on light themes people make themselves, down to a pale accent", () => {
    for (const primary of ["50 95% 60%", "180 90% 85%", "0 0% 100%", "120 100% 5%", "300 70% 40%"]) {
      const t = deriveTokens("40 30% 88%", "0 0% 10%", primary);
      for (const text of [t.primaryText, t.primarySoft]) {
        expect(contrastRatio(rgb(text), rgb(t.background)), primary).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
      }
    }
  });
});

describe("body, soft, muted and faint text", () => {
  it.each(light.map((p) => [p.key, p] as const))("reads on every surface of %s", (_key, preset) => {
    const t = tokensOf(preset);
    for (const [name, behind] of surfaces(preset)) {
      for (const text of ["heading", "body", "soft", "muted"] as const) {
        expect(contrastRatio(rgb(t[text]), behind), `${text} on ${name}`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
      }
    }
    // The darkest of them is the card, which is what themeEngine measures on.
    const onBlack = (behind: RGB) => contrastRatio(behind, [0, 0, 0]);
    expect(Math.min(...surfaces(preset).map(([, behind]) => onBlack(behind)))).toBe(onBlack(rgb(t.card)));
    // The quietest step: separators, times and hints. 4.5 would make it `muted`.
    expect(contrastRatio(rgb(t.faintText), rgb(t.card)), "faint on card").toBeGreaterThanOrEqual(MIN_LARGE_CONTRAST);
  });

  it.each(light.map((p) => [p.key, p] as const))("keeps its order on %s, each step apart from the next", (_key, preset) => {
    const t = tokensOf(preset);
    const steps = [t.heading, t.body, t.soft, t.muted, t.faintText].map((c) => contrastRatio(rgb(c), rgb(t.background)));
    for (let i = 1; i < steps.length; i++) expect(steps[i - 1] / steps[i], `step ${i}`).toBeGreaterThan(1.12);
  });

  it.each(dark.map((p) => [p.key, p] as const))("is the even mix of text and background on %s", (_key, preset) => {
    const t = tokensOf(preset);
    const mix = (amount: number) => toCSS(lerpL(parseHSL(preset.colors.foreground), parseHSL(preset.colors.background), amount));
    expect([t.body, t.soft, t.muted, t.faint, t.faintText]).toEqual([mix(0.15), mix(0.3), mix(0.5), mix(0.65), mix(0.65)]);
  });

  it("is never darker than the body text on a light theme with weak text of its own", () => {
    const t = deriveTokens("0 0% 90%", "0 0% 50%", "220 60% 50%");
    const l = (css: string) => parseHSL(css.slice(4, -1)).l;
    expect(l(t.muted)).toBeGreaterThanOrEqual(l(t.body));
    expect(l(t.soft)).toBeGreaterThanOrEqual(l(t.body));
    expect(l(t.faintText)).toBeGreaterThanOrEqual(l(t.muted));
  });
});

describe("status and category text", () => {
  const { style } = document.documentElement;
  const SEMANTIC = new Map([["destructive", "red"], ["warning", "amber"], ["success", "green"]]);
  const CHROMATIC = "red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
  const text = new RegExp(`(?<![\\w-])text-((?:${CHROMATIC})-\\d+|destructive|warning|success)(?![\\w-])`, "g");
  const [, onScrim] = /\.on-scrim \{\n([^}]*)\}/.exec(INDEX_CSS) ?? [];
  /** The colours that index.css gives a text token of their own. */
  const registered = [...INDEX_CSS.replace(onScrim, "").matchAll(/^ {2}--text-color-([\w-]+): var\(--color-\1\);$/gm)]
    .map((m) => m[1])
    .filter((name) => name !== "primary" && name !== "faint");
  const apply = (preset: (typeof presets)[number]) =>
    applyDerivedVars(preset.colors.background, preset.colors.primary, isDarkTheme(preset.colors.background), 0.5);
  const ink = (name: string) => rgb(style.getPropertyValue(`--text-color-${name}`));

  it("has a text token for every colour the app writes in", () => {
    const used = new Set(Object.values(COMPONENTS).flatMap((source) => [...source.matchAll(text)].map((m) => m[1])));
    expect(used.size).toBeGreaterThan(20);
    expect([...used].filter((name) => !registered.includes(name))).toEqual([]);
  });

  it.each(light.map((p) => [p.key, p] as const))("reads on every surface of %s, plain and on a tint", (_key, preset) => {
    const behind = surfaces(preset);
    apply(preset);
    for (const name of registered) {
      const hue = SEMANTIC.get(name) ?? name.replace(/-\d+$/, "");
      for (const [surface, colour] of behind) {
        for (const tint of [0, 0.1, 0.15, 0.2]) {
          expect(
            contrastRatio(ink(name), blendRGB(tailwind(`${hue}-500`), colour, tint)),
            `text-${name} on ${surface} + ${tint * 100}%`,
          ).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
        }
      }
    }
  });

  it.each(light.map((p) => [p.key, p] as const))("keeps red, amber, yellow and green apart on %s, and from its own text", (_key, preset) => {
    apply(preset);
    const t = tokensOf(preset);
    const colours = Object.entries({
      ...Object.fromEntries(["red-400", "amber-400", "yellow-400", "green-400"].map((name) => [name, ink(name)])),
      accent: rgb(t.primaryText),
      muted: rgb(t.muted),
      body: rgb(t.body),
    });
    colours.slice(0, 4).forEach(([name, colour], i) => {
      for (const [other, its] of colours.slice(i + 1)) {
        expect(difference(colour, its), `${name} and ${other}`).toBeGreaterThan(0.04);
      }
    });
  });

  it("is Tailwind's own colour on dark themes, also after a light one", () => {
    apply(light[0]);
    for (const name of registered) expect(style.getPropertyValue(`--text-color-${name}`), name).not.toBe("");
    apply(dark[0]);
    for (const name of registered) expect(style.getPropertyValue(`--text-color-${name}`), name).toBe("");
  });

  it("stays bright over video, pictures and scrims", () => {
    const reset = [...onScrim.matchAll(/--text-color-([\w-]+): var\(--color-\1\);/g)].map((m) => m[1]);
    const files = Object.entries(COMPONENTS).filter(([, source]) => source.includes("on-scrim"));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const [file, source] of files) {
      for (const [, name] of source.matchAll(text)) expect(reset, `${name} in ${file}`).toContain(name);
    }
    // On the same element as a scrim, the class has to be there too.
    const scrim = /(?<![\w:-])(bg-black\/[4-9]\d|from-black)/;
    const missing = Object.entries(COMPONENTS).flatMap(([file, source]) =>
      [...source.matchAll(/"[^"\n]*"|`[^`\n]*`/g)]
        .map((m) => m[0])
        .filter((s) => scrim.test(s) && s.search(text) >= 0 && !s.includes("on-scrim"))
        .map((s) => `${file}: ${s}`),
    );
    expect(missing).toEqual([]);
  });
});

describe("the text classes", () => {
  it("take the readable colours, and leave the background classes alone", () => {
    const t = tokensOf(light.find((p) => p.key === "sunset") ?? light[0]);
    applyTokens(t);
    const { style } = document.documentElement;
    expect(style.getPropertyValue("--text-color-primary")).toBe(t.primaryText);
    expect(style.getPropertyValue("--text-color-faint")).toBe(t.faintText);
    expect(style.getPropertyValue("--color-primary")).toBe(t.primary);
    expect(style.getPropertyValue("--color-faint")).toBe(t.faint);
    expect(t.primaryText).not.toBe(t.primary);
  });

  it("are not faded on light themes where they carry words", () => {
    expect(Object.keys(COMPONENTS).length).toBeGreaterThan(100);
    // A size or a weight marks words; icons have neither and may stay faded.
    const words = /(?<![\w:-])(text-(xs|sm|base|lg|\[\d+px\])|font-(medium|semibold|bold))(?![\w-])/;
    const faded = /(?<![\w:-])text-(primary|primary-soft|muted|(red|amber|yellow|green|blue|indigo)-\d+)\/[1-9]\d*(?![\w-])/;
    const missing = Object.entries(COMPONENTS).flatMap(([file, text]) =>
      [...text.matchAll(/"[^"\n]*"|`[^`\n]*`/g)]
        .map((m) => m[0])
        .filter((s) => faded.test(s) && words.test(s) && !s.includes("light:text-"))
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
