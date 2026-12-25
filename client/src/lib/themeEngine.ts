// ─── Theme Engine: HSL manipulation + token derivation + CSS injection ───

import type { DerivedTokens } from "./themeTypes";
import { cssFontFamily } from "./fontLoader";

// ─── HSL Parsing & Manipulation ──────────────────────────────────────

interface HSL {
  h: number;
  s: number;
  l: number;
}

export function parseHSL(hsl: string): HSL {
  const parts = hsl.trim().split(/\s+/);
  return {
    h: parseFloat(parts[0]) || 0,
    s: parseFloat(parts[1]) || 0,
    l: parseFloat(parts[2]) || 0,
  };
}

export function toHSLString(hsl: HSL): string {
  return `${Math.round(hsl.h)} ${Math.round(hsl.s * 10) / 10}% ${Math.round(hsl.l * 10) / 10}%`;
}

/** Shift lightness by delta (clamped 0-100) */
export function shiftL(hsl: HSL, delta: number): string {
  return toHSLString({
    ...hsl,
    l: Math.max(0, Math.min(100, hsl.l + delta)),
  });
}

/** Linear interpolation of lightness between two HSL values */
export function lerpL(from: HSL, to: HSL, t: number): string {
  return toHSLString({
    h: from.h,
    s: from.s,
    l: from.l + (to.l - from.l) * t,
  });
}

/** Wrap raw HSL params in hsl() for valid CSS */
export function toCSS(hsl: string): string {
  return `hsl(${hsl})`;
}

/** Returns hsl() with alpha for use in CSS */
export function withAlpha(hsl: string, alpha: number): string {
  return `hsl(${hsl} / ${alpha})`;
}

/** Adjust a fixed semantic color to match theme lightness */
function adjustToTheme(hsl: string, isDark: boolean): string {
  const parsed = parseHSL(hsl);
  if (isDark) {
    // For dark themes, lighten semantic colors slightly
    return toHSLString({ ...parsed, l: Math.min(65, parsed.l + 5) });
  }
  // For light themes, darken slightly
  return toHSLString({ ...parsed, l: Math.max(35, parsed.l - 5) });
}

// ─── Contrast ────────────────────────────────────────────────────────

type RGB = [number, number, number];

export function hslToRGB({ h, s, l }: HSL): RGB {
  const sat = s / 100;
  const light = l / 100;
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return light - sat * Math.min(light, 1 - light) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

/** `top` at `alpha` over an opaque `under`. */
export function blendRGB(top: RGB, under: RGB, alpha: number): RGB {
  return under.map((u, i) => top[i] * alpha + u * (1 - alpha)) as RGB;
}

/** WCAG 2 contrast ratio, 1 to 21. */
export function contrastRatio(a: RGB, b: RGB): number {
  const luminance = (rgb: RGB) => {
    const [r, g, bl] = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** What WCAG AA asks of normal text. */
export const MIN_TEXT_CONTRAST = 4.5;

/** And of large text and icons. */
export const MIN_LARGE_CONTRAST = 3;

/** `colour`, darkened only as far as it takes to read on `behind`, and never
 *  below lightness `floor`. */
function darkenToRead(colour: HSL, behind: RGB, min: number, floor = 0): HSL {
  let l = Math.max(floor, colour.l);
  while (l > floor && contrastRatio(hslToRGB({ ...colour, l }), behind) < min) l = Math.max(floor, l - 0.5);
  return { ...colour, l };
}

/** How far below the page a card sits on a light theme. */
const LIGHT_CARD_STEP = 5.5;

/** Text colours of a light theme. The even mixes of dark themes would leave
 *  muted and faint text at 1.7 to 3.2:1 on a card, the darkest surface text
 *  rests on, so each is as light as it can be and still read there. The accent
 *  has to read on a 20% accent tint over that card (selected options, chips,
 *  quiet buttons). */
function lightText(fg: HSL, bg: HSL, primary: HSL, card: HSL) {
  const behind = hslToRGB(card);
  const tinted = blendRGB(hslToRGB(primary), behind, 0.2);
  const mix = (t: number): HSL => ({ ...fg, l: fg.l + (bg.l - fg.l) * t });
  const body = mix(0.15);
  const muted = darkenToRead(mix(0.5), behind, MIN_TEXT_CONTRAST, body.l);
  return {
    // Halfway, so the scale keeps its order: body, soft, muted, faint.
    soft: shiftL(muted, (body.l - muted.l) / 2),
    muted: shiftL(muted, 0),
    faint: shiftL(darkenToRead(mix(0.65), behind, MIN_LARGE_CONTRAST, muted.l), 0),
    accent: shiftL(darkenToRead(primary, tinted, MIN_TEXT_CONTRAST), 0),
    accentSoft: shiftL(darkenToRead({ ...primary, l: primary.l - 10 }, tinted, MIN_TEXT_CONTRAST), 0),
  };
}

/** The hues that status and category text is drawn in, near their 500 step. */
const INK_HUES = {
  red: "0 84% 60%",
  amber: "30 95% 44%",
  yellow: "45 93% 47%",
  green: "142 71% 45%",
  cyan: "189 94% 43%",
  sky: "199 89% 48%",
  blue: "217 91% 60%",
  indigo: "239 84% 67%",
  purple: "271 91% 65%",
  pink: "330 81% 60%",
};

/** The steps of those hues that dark themes write text in. */
const INK_STEPS = [200, 300, 400, 500, 600];

/** Status colours for text on a light theme, as CSS variables. Tailwind's 200
 *  to 500 steps are made for dark surfaces and come out at 1.1 to 2.9:1 here,
 *  so every step of a hue becomes one ink that reads on a 25% tint of itself
 *  over a card (`bg-red-500/20 text-red-400`, and a little more on hover). */
export function lightInks(bg: string): [name: string, colour: string][] {
  const card = hslToRGB(parseHSL(shiftL(parseHSL(bg), -LIGHT_CARD_STEP)));
  const ink = (hue: string) => {
    const colour = parseHSL(hue);
    const tinted = blendRGB(hslToRGB(colour), card, 0.25);
    return toCSS(shiftL(darkenToRead(colour, tinted, MIN_TEXT_CONTRAST), 0));
  };
  return [
    ["--text-color-destructive", ink(INK_HUES.red)],
    ["--text-color-warning", ink(INK_HUES.amber)],
    ["--text-color-success", ink(INK_HUES.green)],
    ...Object.entries(INK_HUES).flatMap(([name, hue]) => {
      const colour = ink(hue);
      return INK_STEPS.map((step): [string, string] => [`--text-color-${name}-${step}`, colour]);
    }),
  ];
}

// ─── Token Derivation ────────────────────────────────────────────────

export function deriveTokens(bg: string, fg: string, primary: string): DerivedTokens {
  const bgHSL = parseHSL(bg);
  const fgHSL = parseHSL(fg);
  const priHSL = parseHSL(primary);
  const isDark = bgHSL.l < 50;

  // Direction: lighter or darker from background
  const dir = isDark ? 1 : -1;
  const card = shiftL(bgHSL, dir * (isDark ? 5 : LIGHT_CARD_STEP));
  const text = isDark
    ? {
        soft: lerpL(fgHSL, bgHSL, 0.30),
        muted: lerpL(fgHSL, bgHSL, 0.50),
        faint: lerpL(fgHSL, bgHSL, 0.65),
        accent: primary,
        accentSoft: shiftL(priHSL, 10),
      }
    : lightText(fgHSL, bgHSL, priHSL, parseHSL(card));

  return {
    background: toCSS(bg),
    // Surface steps. Dark themes step up in small, even increments so panels
    // read as layers rather than boxes; light themes need a touch more.
    panel: toCSS(shiftL(bgHSL, dir * 2.5)),
    card: toCSS(card),
    cardHover: toCSS(shiftL(bgHSL, dir * (isDark ? 8 : 8.5))),
    field: toCSS(shiftL(bgHSL, dir * 3.5)),
    popover: toCSS(shiftL(bgHSL, isDark ? 4 : 2)),
    surface: withAlpha(fg, isDark ? 0.035 : 0.04),
    surfaceHover: withAlpha(fg, isDark ? 0.07 : 0.075),

    heading: toCSS(fg),
    body: toCSS(lerpL(fgHSL, bgHSL, 0.15)),
    soft: toCSS(text.soft),
    muted: toCSS(text.muted),
    faint: toCSS(lerpL(fgHSL, bgHSL, 0.65)),
    faintText: toCSS(text.faint),

    primary: toCSS(primary),
    primaryText: toCSS(text.accent),
    primarySoft: toCSS(text.accentSoft),
    primaryDim: withAlpha(primary, 0.15),
    primaryForeground: toCSS(priHSL.l > 60 ? "0 0% 5%" : "0 0% 100%"),

    // Hairlines: the foreground colour at low alpha rather than a solid grey,
    // so one border token sits correctly on every surface step.
    border: withAlpha(fg, isDark ? 0.1 : 0.13),
    borderLight: withAlpha(fg, isDark ? 0.06 : 0.08),

    ring: withAlpha(primary, 0.55),
    destructive: toCSS(adjustToTheme("0 72% 51%", isDark)),
    destructiveForeground: toCSS("0 0% 100%"),
    success: toCSS(adjustToTheme("142 71% 45%", isDark)),
    warning: toCSS(adjustToTheme("38 92% 50%", isDark)),
  };
}

// ─── CSS Injection ───────────────────────────────────────────────────

const TOKEN_TO_CSS: Record<keyof DerivedTokens, string> = {
  background: "--color-background",
  panel: "--color-panel",
  card: "--color-card",
  cardHover: "--color-card-hover",
  field: "--color-field",
  popover: "--color-popover",
  surface: "--color-surface",
  surfaceHover: "--color-surface-hover",
  heading: "--color-heading",
  body: "--color-body",
  soft: "--color-soft",
  muted: "--color-muted",
  faint: "--color-faint",
  faintText: "--text-color-faint",
  primary: "--color-primary",
  primaryText: "--text-color-primary",
  primarySoft: "--color-primary-soft",
  primaryDim: "--color-primary-dim",
  primaryForeground: "--color-primary-fg",
  border: "--color-border",
  borderLight: "--color-border-light",
  ring: "--color-ring",
  destructive: "--color-destructive",
  destructiveForeground: "--color-destructive-fg",
  success: "--color-success",
  warning: "--color-warning",
};

export function applyTokens(tokens: DerivedTokens): void {
  const root = document.documentElement.style;
  for (const [key, cssVar] of Object.entries(TOKEN_TO_CSS)) {
    const value = tokens[key as keyof DerivedTokens];
    root.setProperty(cssVar, value);
  }
}

/** Compute derived non-color CSS variables from the primary (raw HSL params) and bg (raw HSL params) */
export function applyDerivedVars(bg: string, primary: string, isDark: boolean, motionIntensity: number): void {
  const root = document.documentElement.style;

  // Glass. On light themes opaque enough that a dialog over its dark scrim is
  // no darker than a card, or its text would not read.
  root.setProperty("--glass-bg", isDark
    ? `hsl(${bg} / 0.8)`
    : `hsl(${bg} / 0.93)`);
  root.setProperty("--glass-border", isDark ? "hsl(0 0% 100% / 0.08)" : "hsl(0 0% 0% / 0.08)");

  // Native controls (scrollbars, form widgets, date pickers) follow the theme
  root.setProperty("color-scheme", isDark ? "dark" : "light");
  // For the `light:` variant (index.css) and the AI code colours
  document.documentElement.classList.toggle("light", !isDark);
  // Unset on dark themes, where status text keeps Tailwind's own colours
  for (const [name, colour] of lightInks(bg)) root.setProperty(name, isDark ? "" : colour);

  // Glows (scaled by motion intensity)
  const glowAlpha = (base: number) => (base * motionIntensity).toFixed(2);
  root.setProperty("--glow-primary", `0 0 12px hsl(${primary} / ${glowAlpha(0.2)})`);

  // Shadows
  // Layered: a tight contact shadow plus a soft ambient one
  root.setProperty("--shadow-sm", isDark
    ? "0 1px 2px hsl(0 0% 0% / 0.16)"
    : "0 1px 2px hsl(0 0% 0% / 0.05)");
  root.setProperty("--shadow-md", isDark
    ? "0 1px 2px hsl(0 0% 0% / 0.2), 0 4px 12px -2px hsl(0 0% 0% / 0.22)"
    : "0 1px 2px hsl(0 0% 0% / 0.05), 0 4px 12px -2px hsl(0 0% 0% / 0.08)");
  root.setProperty("--shadow-lg", isDark
    ? "0 2px 4px hsl(0 0% 0% / 0.2), 0 12px 28px -6px hsl(0 0% 0% / 0.34)"
    : "0 2px 4px hsl(0 0% 0% / 0.05), 0 12px 28px -6px hsl(0 0% 0% / 0.14)");
  root.setProperty("--shadow-elevated", isDark
    ? "0 0 0 1px hsl(0 0% 100% / 0.06), 0 2px 4px hsl(0 0% 0% / 0.2), 0 18px 44px -10px hsl(0 0% 0% / 0.5)"
    : "0 0 0 1px hsl(0 0% 0% / 0.06), 0 2px 4px hsl(0 0% 0% / 0.05), 0 18px 44px -10px hsl(0 0% 0% / 0.2)");

  // Ambient (for bg-ambient gradient)
  root.setProperty("--ambient-1", `hsl(${primary} / 0.06)`);
  root.setProperty("--ambient-2", `hsl(${primary} / 0.04)`);
  root.setProperty("--ambient-3", `hsl(${primary} / 0.03)`);
  root.setProperty("--ambient-4", `hsl(${primary} / 0.02)`);
  root.setProperty("--grid-color", `hsl(${primary} / 0.02)`);

  // Primary border
  root.setProperty("--primary-border", `hsl(${primary} / 0.1)`);
  root.setProperty("--primary-border-hover", `hsl(${primary} / 0.25)`);

  // Inner glow
  root.setProperty("--card-inner-glow", `inset 0 1px 0 0 hsl(0 0% 100% / ${isDark ? 0.04 : 0.6})`);

  // Focus glow (for arbitrary shadow values)
  root.setProperty("--focus-glow-color", `hsl(${primary} / 0.1)`);

  // Motion intensity
  root.setProperty("--motion-intensity", String(motionIntensity));
}

export function applyFont(family: string): void {
  document.documentElement.style.setProperty("--font-family", `'${cssFontFamily(family)}'`);
}

/** Determine if a color set represents a dark theme */
export function isDarkTheme(bg: string): boolean {
  return parseHSL(bg).l < 50;
}
