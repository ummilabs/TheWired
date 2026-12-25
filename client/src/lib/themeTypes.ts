// ─── Theme Engine Types ──────────────────────────────────────────────

export interface CoreColors {
  background: string; // HSL string e.g. "220 14% 8%"
  foreground: string; // HSL string e.g. "220 14% 92%"
  primary: string;    // HSL string e.g. "235 55% 58%"
}

export interface ThemeFont {
  family: string;
  url?: string;       // .woff2 / Google Fonts URL
  weight?: string;    // e.g. "300 700"
}

export interface ThemeBackground {
  url: string;
  mode: "cover" | "tile";
  blurhash?: string;
  mimeType?: string;
}

export interface ThemeConfig {
  title: string;
  colors: CoreColors;
  font?: ThemeFont;
  background?: ThemeBackground;
}

export interface ThemePreset extends ThemeConfig {
  key: string;
  emoji: string;
  featured?: boolean;
  category?: "minimal" | "atmospheric" | "expressive" | "nostalgic" | "nature";
}

export interface DerivedTokens {
  // Backgrounds
  background: string;
  panel: string;
  card: string;
  cardHover: string;
  field: string;
  popover: string;
  surface: string;
  surfaceHover: string;

  // Text
  heading: string;
  body: string;
  soft: string;
  muted: string;
  /** Switched-off controls, hover fills and hairlines. */
  faint: string;
  /** What `text-faint` draws: the same on dark themes, darker on light ones. */
  faintText: string;

  // Primary accent
  /** Fills, borders and rings. */
  primary: string;
  /** What `text-primary` draws: the accent itself on dark themes, on light ones
   *  as much darker as it takes to read. */
  primaryText: string;
  /** A second accent text: lighter on dark themes, darker on light ones. */
  primarySoft: string;
  primaryDim: string;
  primaryForeground: string;

  // Borders
  border: string;
  borderLight: string;

  // Semantic
  ring: string;
  destructive: string;
  destructiveForeground: string;
  success: string;
  warning: string;
}

export type ThemeMode = "light" | "dark" | "system";

export interface ThemeState {
  mode: ThemeMode;
  preset: string;
  config: ThemeConfig;
  presetKeys: string[];
  featuredKeys: string[];
}

export interface ThemeActions {
  setMode: (mode: ThemeMode) => void;
  setPreset: (key: string) => void;
  setCustomColors: (colors: CoreColors) => void;
  setCustomFont: (font: ThemeFont | null) => void;
  setCustomBackground: (bg: ThemeBackground | null) => void;
  cyclePreset: (direction: 1 | -1) => void;
}
