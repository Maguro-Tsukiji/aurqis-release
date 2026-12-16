import type { ITheme } from "@xterm/xterm";
import { BUNDLED_THEMES, type BundledTheme } from "./bundled-themes.ts";

export interface CustomThemeColors {
  bg: string;
  panel: string;
  panel2: string;
  line: string;
  text: string;
  dim: string;
  accent: string;
  accent2: string;
  userBubble: string;
  agentBubble: string;
  danger: string;
  ok: string;
  termBg: string;
  termFg: string;
}

export interface SavedCustomTheme {
  id: string;
  name: string;
  colors: CustomThemeColors;
  css?: string;
}

export interface ThemeStateLike {
  theme: string;
  customTheme?: CustomThemeColors;
  customCss?: string;
  customCssOff?: boolean;
  customThemes?: SavedCustomTheme[];
}

export const MAX_THEME_CSS_LENGTH = 100_000;
const THEME_STYLE_ID = "aurqis-theme-css";

export const THEMES: { id: string; label: string }[] = [
  { id: "dark", label: "ダーク" },
  { id: "light", label: "ライト" },
  { id: "midnight", label: "ミッドナイト" },
  { id: "sepia", label: "セピア" },
  { id: "forest", label: "フォレスト" },
  { id: "rose", label: "ローズ" },
];

export const THEME_COLOR_KEYS: (keyof CustomThemeColors)[] = [
  "bg",
  "panel",
  "panel2",
  "line",
  "text",
  "dim",
  "accent",
  "accent2",
  "userBubble",
  "agentBubble",
  "ok",
  "danger",
  "termBg",
  "termFg",
];

export const THEME_PRESETS: Record<string, CustomThemeColors> = {
  dark: {
    bg: "#0f1220",
    panel: "#171a2e",
    panel2: "#1e2242",
    line: "#2a2f52",
    text: "#e8eaf6",
    dim: "#9aa0c3",
    accent: "#6c6ce5",
    accent2: "#9d6ce5",
    userBubble: "#4f46e5",
    agentBubble: "#232747",
    danger: "#e5534b",
    ok: "#3fb68b",
    termBg: "#0a0c18",
    termFg: "#e2e6ff",
  },
  light: {
    bg: "#f4f5fb",
    panel: "#ffffff",
    panel2: "#eef0fa",
    line: "#d9dcf0",
    text: "#1c1e33",
    dim: "#6a6f8f",
    accent: "#6c6ce5",
    accent2: "#9d6ce5",
    userBubble: "#4f46e5",
    agentBubble: "#eceefb",
    danger: "#e5534b",
    ok: "#3fb68b",
    termBg: "#f7f8fc",
    termFg: "#1c1e33",
  },
  midnight: {
    bg: "#060a15",
    panel: "#0b1120",
    panel2: "#111a2e",
    line: "#1f2c49",
    text: "#dbe7ff",
    dim: "#7e93b8",
    accent: "#4f8ff7",
    accent2: "#7a5cff",
    userBubble: "#2563eb",
    agentBubble: "#101a30",
    danger: "#e5534b",
    ok: "#3fb68b",
    termBg: "#04060d",
    termFg: "#dbe7ff",
  },
  sepia: {
    bg: "#f3ead9",
    panel: "#fbf6ea",
    panel2: "#f1e6cf",
    line: "#ddd0b4",
    text: "#3d2f23",
    dim: "#8a765c",
    accent: "#b0713a",
    accent2: "#7a9e43",
    userBubble: "#b0713a",
    agentBubble: "#f5ecd7",
    danger: "#c0453e",
    ok: "#4d8a5a",
    termBg: "#f6eedf",
    termFg: "#3b2d20",
  },
  forest: {
    bg: "#0c1410",
    panel: "#111c15",
    panel2: "#18261d",
    line: "#274434",
    text: "#e2f2e6",
    dim: "#8fb59c",
    accent: "#3fb68b",
    accent2: "#6ce5b1",
    userBubble: "#1f7a54",
    agentBubble: "#16241b",
    danger: "#e5534b",
    ok: "#3fb68b",
    termBg: "#070d09",
    termFg: "#dff1e5",
  },
  rose: {
    bg: "#fdf3f5",
    panel: "#ffffff",
    panel2: "#fbe9ee",
    line: "#f3ccd6",
    text: "#402028",
    dim: "#a06a78",
    accent: "#e5537a",
    accent2: "#9d6ce5",
    userBubble: "#e5537a",
    agentBubble: "#fceef2",
    danger: "#d43a2f",
    ok: "#3d9e74",
    termBg: "#fdf5f7",
    termFg: "#3f1f27",
  },
};

export const TERM_THEMES: Record<string, ITheme> = {
  dark: {
    background: "#0a0c18",
    foreground: "#e2e6ff",
    cursor: "#e2e6ff",
    cursorAccent: "#0a0c18",
    selectionBackground: "rgba(108, 108, 229, 0.35)",
    black: "#1b1f38",
    red: "#f07178",
    green: "#4fd1a5",
    yellow: "#f2cc60",
    blue: "#7aa2f7",
    magenta: "#c099ff",
    cyan: "#66d9ef",
    white: "#d5dcff",
    brightBlack: "#666e99",
    brightRed: "#ff8e94",
    brightGreen: "#73e6be",
    brightYellow: "#ffe08a",
    brightBlue: "#9cbcff",
    brightMagenta: "#d6b8ff",
    brightCyan: "#8ee8f8",
    brightWhite: "#ffffff",
  },
  light: {
    background: "#f7f8fc",
    foreground: "#1c1e33",
    cursor: "#4f46e5",
    cursorAccent: "#f7f8fc",
    selectionBackground: "rgba(79, 70, 229, 0.22)",
    black: "#1c1e33",
    red: "#c92a2a",
    green: "#1b7a4b",
    yellow: "#946200",
    blue: "#2b59c3",
    magenta: "#7b3fa0",
    cyan: "#0c7489",
    white: "#5c6280",
    brightBlack: "#5f6587",
    brightRed: "#e03131",
    brightGreen: "#208b55",
    brightYellow: "#a66c00",
    brightBlue: "#3b6ce0",
    brightMagenta: "#904bbd",
    brightCyan: "#0f889f",
    brightWhite: "#2e3250",
  },
  midnight: {
    background: "#04060d",
    foreground: "#dbe7ff",
    cursor: "#4f8ff7",
    cursorAccent: "#04060d",
    selectionBackground: "rgba(79, 143, 247, 0.34)",
    black: "#111a2e",
    red: "#f47067",
    green: "#4ad6a7",
    yellow: "#f2c95c",
    blue: "#5ca0ff",
    magenta: "#b392f0",
    cyan: "#56d4dd",
    white: "#d0dfff",
    brightBlack: "#5d7299",
    brightRed: "#ff938a",
    brightGreen: "#76e8c0",
    brightYellow: "#ffdf85",
    brightBlue: "#85b9ff",
    brightMagenta: "#ceb5ff",
    brightCyan: "#82e6ee",
    brightWhite: "#ffffff",
  },
  sepia: {
    background: "#f6eedf",
    foreground: "#3b2d20",
    cursor: "#b0713a",
    cursorAccent: "#f6eedf",
    selectionBackground: "rgba(176, 113, 58, 0.25)",
    black: "#3b2d20",
    red: "#b5332a",
    green: "#2f6f44",
    yellow: "#8a5a00",
    blue: "#2c5f8a",
    magenta: "#7d3c6a",
    cyan: "#196f73",
    white: "#695744",
    brightBlack: "#7a6650",
    brightRed: "#c93f35",
    brightGreen: "#398250",
    brightYellow: "#9d6700",
    brightBlue: "#3670a1",
    brightMagenta: "#94497e",
    brightCyan: "#1f8387",
    brightWhite: "#4a3929",
  },
  forest: {
    background: "#070d09",
    foreground: "#dff1e5",
    cursor: "#6ce5b1",
    cursorAccent: "#070d09",
    selectionBackground: "rgba(63, 182, 139, 0.34)",
    black: "#15241b",
    red: "#f0756e",
    green: "#56d99f",
    yellow: "#ebd06b",
    blue: "#6eb5e5",
    magenta: "#c699e8",
    cyan: "#5ad4c8",
    white: "#d4eadb",
    brightBlack: "#5c806a",
    brightRed: "#ff9994",
    brightGreen: "#80ebb9",
    brightYellow: "#ffe48f",
    brightBlue: "#93cdf5",
    brightMagenta: "#dbb9f5",
    brightCyan: "#85e8de",
    brightWhite: "#f4fff7",
  },
  rose: {
    background: "#fdf5f7",
    foreground: "#3f1f27",
    cursor: "#e5537a",
    cursorAccent: "#fdf5f7",
    selectionBackground: "rgba(229, 83, 122, 0.22)",
    black: "#3f1f27",
    red: "#c22b3d",
    green: "#1e7550",
    yellow: "#945e00",
    blue: "#3558b5",
    magenta: "#8c3078",
    cyan: "#0e7382",
    white: "#78505b",
    brightBlack: "#875a66",
    brightRed: "#d6384b",
    brightGreen: "#24875d",
    brightYellow: "#a86b00",
    brightBlue: "#436ad1",
    brightMagenta: "#a33c8c",
    brightCyan: "#128798",
    brightWhite: "#542a35",
  },
};

export function normalizeHex(raw: string): string | null {
  const s = raw.trim().replace(/^#/, "");
  if (/^[0-9a-f]{6}$/i.test(s)) return `#${s.toLowerCase()}`;
  if (/^[0-9a-f]{3}$/i.test(s)) {
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  }
  return null;
}

export function hexToRgb(hex: string): [number, number, number] | null {
  const norm = normalizeHex(hex);
  if (!norm) return null;
  const n = parseInt(norm.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function isLightColor(hex: string): boolean {
  const rgb = hexToRgb(hex);
  if (!rgb) return false;
  const [r, g, b] = rgb;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55;
}

export function mixHex(a: string, b: string, weightA: number): string {
  const ra = hexToRgb(a);
  const rb = hexToRgb(b);
  if (!ra || !rb) return normalizeHex(a) ?? normalizeHex(b) ?? "#000000";
  const w = Math.max(0, Math.min(1, weightA));
  const comp = (x: number, y: number) =>
    Math.round(x * w + y * (1 - w))
      .toString(16)
      .padStart(2, "0");
  return `#${comp(ra[0], rb[0])}${comp(ra[1], rb[1])}${comp(ra[2], rb[2])}`;
}

export function hexToRgba(hex: string, alpha: number): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return `rgba(108, 108, 229, ${alpha})`;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

export function sanitizeThemeColors(
  raw: unknown,
  fallback: CustomThemeColors = THEME_PRESETS.dark,
): CustomThemeColors {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out = { ...fallback };
  for (const key of THEME_COLOR_KEYS) {
    const v = rec[key];
    if (typeof v === "string") {
      const hex = normalizeHex(v);
      if (hex) out[key] = hex;
    }
  }
  return out;
}

export function isSavedThemeId(themeId: string): boolean {
  return themeId.startsWith("saved:") && themeId.length > 6;
}

export function isCustomThemeId(themeId: string): boolean {
  return themeId === "custom" || isSavedThemeId(themeId);
}

export function findSavedTheme(
  ui: ThemeStateLike,
  themeId: string = ui.theme,
): SavedCustomTheme | null {
  if (!isSavedThemeId(themeId)) return null;
  const id = themeId.slice(6);
  return (ui.customThemes ?? []).find((t) => t.id === id) ?? null;
}

export function findBundledTheme(themeId: string): BundledTheme | null {
  if (!themeId.startsWith("bundled:")) return null;
  const id = themeId.slice(8);
  return BUNDLED_THEMES.find((t) => t.id === id) ?? null;
}

/** Bundled themes are read-only, so editing one first copies it into a saved
 *  theme. Going through "custom" instead would overwrite the user's draft. */
export function copyBundledTheme<T extends ThemeStateLike>(ui: T, id: string, name: string): T {
  const bundled = findBundledTheme(ui.theme);
  if (!bundled) return ui;
  const copy = { id, name, colors: { ...bundled.colors }, css: bundled.css };
  return { ...ui, theme: `saved:${id}`, customThemes: [...(ui.customThemes ?? []), copy] };
}

export function resolveThemeColors(ui: ThemeStateLike): CustomThemeColors {
  const bundled = findBundledTheme(ui.theme);
  if (bundled) return bundled.colors;
  if (isSavedThemeId(ui.theme)) {
    const saved = findSavedTheme(ui);
    if (saved) return sanitizeThemeColors(saved.colors);
  }
  if (ui.theme === "custom") {
    return sanitizeThemeColors(ui.customTheme, THEME_PRESETS.dark);
  }
  return THEME_PRESETS[ui.theme] ?? THEME_PRESETS.dark;
}

export function termThemeFor(ui: ThemeStateLike): ITheme {
  if (!isCustomThemeId(ui.theme) && ui.theme in TERM_THEMES) {
    return TERM_THEMES[ui.theme];
  }
  if (isSavedThemeId(ui.theme) && !findSavedTheme(ui)) {
    return TERM_THEMES.dark;
  }
  const colors = resolveThemeColors(ui);
  const light = isLightColor(colors.termBg);
  const base = light ? TERM_THEMES.light : TERM_THEMES.dark;
  return {
    ...base,
    background: colors.termBg,
    foreground: colors.termFg,
    cursor: colors.accent,
    cursorAccent: colors.termBg,
    selectionBackground: hexToRgba(colors.accent, light ? 0.24 : 0.34),
  };
}

const CUSTOM_CSS_VAR_MAP: [keyof CustomThemeColors, string][] = [
  ["bg", "--bg"],
  ["panel", "--panel"],
  ["panel2", "--panel2"],
  ["line", "--line"],
  ["text", "--text"],
  ["dim", "--dim"],
  ["accent", "--accent"],
  ["accent2", "--accent2"],
  ["userBubble", "--user-bubble"],
  ["agentBubble", "--agent-bubble"],
  ["danger", "--danger"],
  ["ok", "--ok"],
  ["termBg", "--term-bg"],
  ["termFg", "--term-fg"],
];

const ALL_CUSTOM_CSS_PROPS = [
  ...CUSTOM_CSS_VAR_MAP.map(([, cssVar]) => cssVar),
  "--user-bubble-fg",
  "--term-dim",
  "--term-line",
];

/** CSS belonging to the active theme. Built-in presets carry none, so while one
 *  is selected this is empty; the editor shows the "custom" draft instead. */
export function themeCssSource(ui: ThemeStateLike): string {
  const bundled = findBundledTheme(ui.theme);
  if (bundled) return bundled.css;
  if (isSavedThemeId(ui.theme)) return findSavedTheme(ui)?.css ?? "";
  return ui.theme === "custom" ? (ui.customCss ?? "") : "";
}

function decodeCssEscapes(css: string): string {
  return css.replace(
    /\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\r\n\f])|([\s\S]))/gi,
    (_match, hex?: string, newline?: string, char?: string) => {
      if (hex) {
        const code = parseInt(hex, 16);
        return code === 0 || code > 0x10ffff ? "�" : String.fromCodePoint(code);
      }
      return newline ? "" : (char ?? "");
    },
  );
}

/** Themes can be imported from other people, and CSS that loads a remote URL can
 *  leak what is on screen (attribute selectors on inputs). Only inline `data:`
 *  and `#fragment` URLs are accepted. The check reads the whole text, comments
 *  included, so no tokenizing trick can hide a construct from it. */
export function findBlockedThemeCss(css: string): "@import" | "url" | "image-set" | "too_long" | null {
  if (css.length > MAX_THEME_CSS_LENGTH) return "too_long";
  const text = decodeCssEscapes(css);
  if (/@import/i.test(text)) return "@import";
  if (/image-set\(/i.test(text)) return "image-set";
  if (/url\((?![ \t\r\n\f]*["']?[ \t\r\n\f]*(?:data:|#))/i.test(text)) return "url";
  return null;
}

/** The CSS that should actually be injected. */
export function resolveThemeCss(ui: ThemeStateLike): string {
  if (ui.customCssOff) return "";
  const css = themeCssSource(ui);
  return findBlockedThemeCss(css) ? "" : css;
}

function applyThemeCss(css: string): void {
  let el = document.getElementById(THEME_STYLE_ID);
  if (!css) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("style");
    el.id = THEME_STYLE_ID;
  }
  if (el.textContent !== css) el.textContent = css;
  // Last in <head>, so it wins over app styles of equal specificity.
  if (document.head.lastElementChild !== el) document.head.appendChild(el);
}

export function applyThemeToDocument(ui: ThemeStateLike): void {
  if (typeof document === "undefined") return;
  applyThemeCss(resolveThemeCss(ui));
  const root = document.documentElement;
  const saved = findSavedTheme(ui);
  const useCustom = ui.theme === "custom" || Boolean(saved) || Boolean(findBundledTheme(ui.theme));
  if (!useCustom) {
    const presetId = ui.theme in THEME_PRESETS ? ui.theme : "dark";
    root.dataset.theme = presetId;
    delete root.dataset.themeTone;
    for (const prop of ALL_CUSTOM_CSS_PROPS) root.style.removeProperty(prop);
    return;
  }
  const colors = resolveThemeColors(ui);
  root.dataset.theme = "custom";
  root.dataset.themeTone = isLightColor(colors.bg) ? "light" : "dark";
  for (const [key, cssVar] of CUSTOM_CSS_VAR_MAP) {
    root.style.setProperty(cssVar, colors[key]);
  }
  root.style.setProperty("--user-bubble-fg", isLightColor(colors.userBubble) ? "#1c1e33" : "#ffffff");
  root.style.setProperty("--term-dim", mixHex(colors.termFg, colors.termBg, 0.58));
  root.style.setProperty("--term-line", mixHex(colors.line, colors.termBg, 0.72));
}

export function themeStyleVars(colors: CustomThemeColors): Record<string, string> {
  return {
    "--bg": colors.bg,
    "--panel": colors.panel,
    "--panel2": colors.panel2,
    "--line": colors.line,
    "--text": colors.text,
    "--dim": colors.dim,
    "--accent": colors.accent,
    "--accent2": colors.accent2,
    "--user-bubble": colors.userBubble,
    "--user-bubble-fg": isLightColor(colors.userBubble) ? "#1c1e33" : "#ffffff",
    "--agent-bubble": colors.agentBubble,
    "--danger": colors.danger,
    "--ok": colors.ok,
    "--term-bg": colors.termBg,
    "--term-fg": colors.termFg,
    "--term-dim": mixHex(colors.termFg, colors.termBg, 0.58),
    "--term-line": mixHex(colors.line, colors.termBg, 0.72),
  };
}

export function serializeCustomThemeExport(name: string, colors: CustomThemeColors, css = ""): string {
  return JSON.stringify(
    {
      version: 1,
      name: name.trim() || "Custom",
      colors: sanitizeThemeColors(colors),
      css,
    },
    null,
    2,
  );
}

export function parseCustomThemeImport(
  raw: string,
):
  | { ok: true; name?: string; colors: CustomThemeColors; css?: string }
  | { ok: false; error: "invalid_json" | "no_colors" | "blocked_css" } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "no_colors" };
  }
  const rec = parsed as Record<string, unknown>;
  const source =
    rec.colors && typeof rec.colors === "object"
      ? (rec.colors as Record<string, unknown>)
      : rec;
  const hasValidColor = THEME_COLOR_KEYS.some(
    (k) => typeof source[k] === "string" && normalizeHex(source[k] as string) !== null,
  );
  if (!hasValidColor) {
    return { ok: false, error: "no_colors" };
  }
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
  // Absent in color-only exports: leave the current CSS alone in that case.
  const css = typeof rec.css === "string" ? rec.css : undefined;
  if (css !== undefined && findBlockedThemeCss(css)) return { ok: false, error: "blocked_css" };
  return { ok: true, name, colors: sanitizeThemeColors(source, THEME_PRESETS.dark), css };
}
