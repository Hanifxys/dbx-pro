import { describe, expect, it } from "vitest";
import { APP_THEME_PALETTES, wcagContrastRatio } from "@/lib/app/appTheme";
import { readCascadeCss } from "./cascadeCss";

/*
 * Guards the contrast of the foreground/background pairs the desktop app
 * actually renders, for every built-in palette in both modes.
 *
 * Two details make this more than a table of hex values:
 *
 * 1. Each palette is shipped twice. globals.css declares rgb() values, then
 *    repeats them in oklch() inside `@supports (color: oklch(1 0 0))`.
 *    WebView2 supports oklch, so the later block is what users see and the rgb
 *    one is a legacy fallback. The spec resolves the cascade (specificity, then
 *    source order) rather than reading a single block — measuring the rgb
 *    fallback would grade colours that never reach a screen.
 * 2. `--success-foreground`, `--warning-foreground` and `--info-foreground` are
 *    declared but never referenced from app source, so they are deliberately
 *    left out instead of being pinned at values nothing renders.
 */

const ROOT_SPECIFICITY = 1000;

const cascade = readCascadeCss().replace(/\/\*[\s\S]*?\*\//g, "");

type Rule = { prelude: string; body: string; order: number };

/**
 * Flattens the stylesheet into style rules in source order. Bodies of at-rules
 * whose condition is false are dropped, which is what removes the rgb fallback
 * blocks from consideration.
 */
function styleRules(source: string, active: boolean, out: Rule[]): Rule[] {
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf("{", cursor);
    if (open === -1) break;
    const prelude = source.slice(cursor, open).trim();
    let depth = 1;
    let close = open + 1;
    while (close < source.length && depth > 0) {
      if (source[close] === "{") depth += 1;
      else if (source[close] === "}") depth -= 1;
      if (depth === 0) break;
      close += 1;
    }
    const body = source.slice(open + 1, close);
    if (prelude.startsWith("@")) {
      const name = prelude.split(/[\s(]/)[0];
      // The app targets WebView2, which supports oklch and color-mix, so every
      // `@supports` condition except an explicit `not (...)` is satisfied here.
      const childActive = active && (name === "@media" || name === "@layer" || name === "@container" || (name === "@supports" && !/^@supports\s+not\b/.test(prelude)));
      styleRules(body, childActive, out);
    } else if (active) {
      out.push({ prelude, body, order: out.length });
    }
    cursor = close + 1;
  }
  return out;
}

const RULES = styleRules(cascade, true, []);

/** Every `--name: value;` declaration in a rule body. */
function declarations(body: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) found[match[1]] = match[2].trim();
  return found;
}

/**
 * Specificity of the selectors that carry palette tokens, or null when the rule
 * does not apply. Only these four shapes matter: `:root`, `.dark`, the theme
 * class, and the theme class in dark mode.
 */
function specificity(prelude: string, themeClass: string | null, dark: boolean): number | null {
  let best: number | null = null;
  for (const selector of prelude.split(",").map((part) => part.trim())) {
    let value: number | null = null;
    if (selector === ":root") value = ROOT_SPECIFICITY;
    else if (selector === ".dark") value = dark ? ROOT_SPECIFICITY : null;
    else if (themeClass && selector === `html.${themeClass}`) value = ROOT_SPECIFICITY + 1;
    else if (themeClass && selector === `html.${themeClass}.dark` && dark) value = ROOT_SPECIFICITY + 2;
    if (value !== null && (best === null || value > best)) best = value;
  }
  return best;
}

/** Effective token values for one palette in one mode, after the cascade. */
function paletteTokens(themeClass: string | null, dark: boolean): Record<string, string> {
  const applicable = RULES.map((rule) => ({ specificity: specificity(rule.prelude, themeClass, dark), rule }))
    .filter((entry): entry is { specificity: number; rule: Rule } => entry.specificity !== null)
    // A later declaration with equal specificity wins, so sort by both.
    .sort((a, b) => a.specificity - b.specificity || a.rule.order - b.rule.order);
  const tokens: Record<string, string> = {};
  for (const entry of applicable) Object.assign(tokens, declarations(entry.rule.body));
  return tokens;
}

/** OKLCH -> sRGB via the CSS Color 4 / Ottosson OKLab matrices. */
function oklchToRgb(lightness: number, chroma: number, hueDegrees: number): [number, number, number] {
  const hue = (hueDegrees * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  return linear.map((channel) => {
    const encoded = channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
    return Math.min(255, Math.max(0, Math.round(encoded * 255)));
  }) as [number, number, number];
}

/** Resolves a token value to channels, or null when it is not a solid colour. */
function solidRgb(value: string | undefined): [number, number, number] | null {
  if (!value) return null;
  const trimmed = value.trim();
  // Alpha-bearing values only ever paint tints, never an opaque surface pair.
  if (trimmed.includes("/")) return null;
  const hex = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hex) {
    const packed = parseInt(hex[1], 16);
    return [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255];
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*\)$/i.exec(trimmed);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  const oklch = /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*\)$/i.exec(trimmed);
  if (oklch) {
    const lightness = oklch[1].endsWith("%") ? Number(oklch[1].slice(0, -1)) / 100 : Number(oklch[1]);
    return oklchToRgb(lightness, Number(oklch[2]), Number(oklch[3]));
  }
  return null;
}

/**
 * Contrast rounded to two decimals. wcagContrastRatio() is reused so the gate
 * and the custom-palette picker cannot drift apart, but it only parses rgb()/hex,
 * so colours are normalised to `rgb(r g b)` first.
 */
function contrast(first: [number, number, number], second: [number, number, number]): number {
  const css = ([r, g, b]: [number, number, number]) => `rgb(${r} ${g} ${b})`;
  return Number(wcagContrastRatio(css(first), css(second)).toFixed(2));
}

type Pair = { label: string; fg: string; bg: string };

/** Pairs that reach WCAG AA today; each one must stay at or above 4.5:1. */
const AA_PAIRS: Pair[] = [
  { label: "body text on background", fg: "--foreground", bg: "--background" },
  { label: "body text on card", fg: "--foreground", bg: "--card" },
  { label: "card text on card", fg: "--card-foreground", bg: "--card" },
  { label: "popover text on popover", fg: "--popover-foreground", bg: "--popover" },
  { label: "secondary button", fg: "--secondary-foreground", bg: "--secondary" },
  { label: "accent text on accent", fg: "--accent-foreground", bg: "--accent" },
  { label: "sidebar text on sidebar", fg: "--sidebar-foreground", bg: "--sidebar" },
  { label: "sidebar accent text", fg: "--sidebar-accent-foreground", bg: "--sidebar-accent" },
  { label: "destructive button", fg: "--destructive-foreground", bg: "--destructive" },
  { label: "text on chrome", fg: "--foreground", bg: "--dbx-chrome" },
  { label: "text on content", fg: "--foreground", bg: "--dbx-content" },
  { label: "text on editor toolbar", fg: "--foreground", bg: "--dbx-editor-toolbar" },
  { label: "text on sidebar header", fg: "--foreground", bg: "--dbx-sidebar-header" },
];

/**
 * Pairs that fall short of 4.5:1 in at least one palette. `floor` is the
 * measured minimum and may only move up. Two distinct causes:
 *
 * - `--primary-foreground` on `--primary` is 3.65:1 in the palettes whose
 *   primary is a mid-tone brand accent (xcode, cursor, claude, blush,
 *   jetbrains). Both candidates for the label are weak there: white gives
 *   3.65:1 and ink 5.40:1, so this is a colour choice, not a typo.
 * - `--muted-foreground` sits on `--muted`, which is dimmer than `--background`
 *   or `--card`, so secondary text loses contrast on it. The default palette
 *   already lands at 4.35:1 there.
 *
 * Raising either floor means editing palette values, which changes how the app
 * looks; that decision is still open rather than silently encoded here.
 */
const DOCUMENTED_DEBT: Array<Pair & { floor: number; worst: string }> = [
  { label: "primary button", fg: "--primary-foreground", bg: "--primary", floor: 3.65, worst: "xcode/light" },
  { label: "sidebar primary button", fg: "--sidebar-primary-foreground", bg: "--sidebar-primary", floor: 3.65, worst: "xcode/light" },
  { label: "muted text on background", fg: "--muted-foreground", bg: "--background", floor: 4.25, worst: "idea/dark" },
  { label: "muted text on card", fg: "--muted-foreground", bg: "--card", floor: 3.18, worst: "idea/dark" },
  { label: "muted text on muted", fg: "--muted-foreground", bg: "--muted", floor: 3.18, worst: "idea/dark" },
];

/** The palettes a user can pick; `custom` is derived from user input at runtime. */
const PALETTES = APP_THEME_PALETTES.filter((palette) => palette.value !== "custom");

type Sample = { palette: string; mode: string; value: number };

function measure(pairs: Pair[], threshold: number): { samples: Sample[]; failures: string[] } {
  const samples: Sample[] = [];
  const failures: string[] = [];
  for (const palette of PALETTES) {
    for (const dark of [false, true]) {
      const tokens = paletteTokens(palette.className, dark);
      const mode = dark ? "dark" : "light";
      for (const pair of pairs) {
        const fg = solidRgb(tokens[pair.fg]);
        const bg = solidRgb(tokens[pair.bg]);
        if (!fg || !bg) {
          failures.push(`${pair.label}: ${pair.fg} or ${pair.bg} is missing from ${palette.value}/${mode}`);
          continue;
        }
        const value = contrast(fg, bg);
        samples.push({ palette: palette.value, mode, value });
        if (value < threshold) {
          failures.push(`${pair.label} is ${value.toFixed(2)}:1 in ${palette.value}/${mode} (needs ${threshold}:1)`);
        }
      }
    }
  }
  return { samples, failures };
}

function report(entries: Sample[]): string {
  const worst = entries.reduce((low, entry) => (entry.value < low.value ? entry : low));
  return `${worst.value.toFixed(2)}:1 in ${worst.palette}/${worst.mode}`;
}

describe("built-in palette contrast", () => {
  it("resolves every gated pair for every palette and mode", () => {
    const expected = PALETTES.length * 2;
    for (const pair of [...AA_PAIRS, ...DOCUMENTED_DEBT]) {
      const { samples, failures } = measure([pair], 0);
      expect(failures, `${failures.join("; ")}`).toEqual([]);
      expect(samples.length, `${pair.label} resolved ${samples.length}/${expected} palette-mode combinations`).toBe(expected);
    }
  });

  it("holds every AA pair at or above 4.5:1", () => {
    const { failures } = measure(AA_PAIRS, 4.5);
    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("keeps documented sub-AA pairs from regressing", () => {
    for (const pair of DOCUMENTED_DEBT) {
      const { samples, failures } = measure([pair], pair.floor);
      expect(failures, `${pair.label} regressed below its recorded floor of ${pair.floor}:1 (weakest palette today: ${pair.worst})`).toEqual([]);
      // The floor is a measurement, not a target: pinning it to the exact worst
      // sample makes an improvement fail too, so the number cannot rot.
      expect(report(samples), `${pair.label} no longer measures ${pair.floor}:1 — update its floor`).toBe(`${pair.floor.toFixed(2)}:1 in ${pair.worst}`);
    }
  });
});
