import { test } from "node:test";
import assert from "node:assert/strict";
import {
  THEME_PRESETS,
  TERM_THEMES,
  isLightColor,
  mixHex,
  normalizeHex,
  parseCustomThemeImport,
  resolveThemeColors,
  sanitizeThemeColors,
  serializeCustomThemeExport,
  termThemeFor,
} from "../src/theme.ts";

test("normalizeHex normalizes 3-digit and 6-digit hex codes", () => {
  assert.equal(normalizeHex("#ABC"), "#aabbcc");
  assert.equal(normalizeHex(" 12ef9a "), "#12ef9a");
  assert.equal(normalizeHex("#zzzzzz"), null);
  assert.equal(normalizeHex("#12345"), null);
});

test("isLightColor distinguishes light and dark surfaces", () => {
  assert.equal(isLightColor(THEME_PRESETS.light.bg), true);
  assert.equal(isLightColor(THEME_PRESETS.sepia.bg), true);
  assert.equal(isLightColor(THEME_PRESETS.rose.bg), true);
  assert.equal(isLightColor(THEME_PRESETS.dark.bg), false);
  assert.equal(isLightColor(THEME_PRESETS.midnight.bg), false);
  assert.equal(isLightColor(THEME_PRESETS.forest.bg), false);
});

test("sanitizeThemeColors preserves valid colors and falls back per key", () => {
  const out = sanitizeThemeColors(
    { bg: "#112233", accent: "#abc", text: "invalid" },
    THEME_PRESETS.dark,
  );
  assert.equal(out.bg, "#112233");
  assert.equal(out.accent, "#aabbcc");
  assert.equal(out.text, THEME_PRESETS.dark.text);
});

test("resolveThemeColors resolves presets, custom draft, and saved custom themes", () => {
  assert.deepEqual(resolveThemeColors({ theme: "sepia" }), THEME_PRESETS.sepia);

  const customColors = { ...THEME_PRESETS.dark, accent: "#ff00aa" };
  assert.deepEqual(
    resolveThemeColors({ theme: "custom", customTheme: customColors }),
    customColors,
  );

  const savedColors = { ...THEME_PRESETS.light, accent: "#00aa88" };
  assert.deepEqual(
    resolveThemeColors({
      theme: "saved:my-1",
      customThemes: [{ id: "my-1", name: "Mint", colors: savedColors }],
    }),
    savedColors,
  );

  // Missing saved theme falls back cleanly
  assert.deepEqual(
    resolveThemeColors({ theme: "saved:missing", customThemes: [] }),
    THEME_PRESETS.dark,
  );
});

test("termThemeFor returns built-in presets and derives adaptive terminal themes for custom colors", () => {
  assert.equal(termThemeFor({ theme: "forest" }), TERM_THEMES.forest);

  const customLight = {
    ...THEME_PRESETS.light,
    termBg: "#ffffff",
    termFg: "#111111",
    accent: "#ff3366",
  };
  const lightTerm = termThemeFor({ theme: "custom", customTheme: customLight });
  assert.equal(lightTerm.background, "#ffffff");
  assert.equal(lightTerm.foreground, "#111111");
  assert.equal(lightTerm.cursor, "#ff3366");
  assert.equal(lightTerm.red, TERM_THEMES.light.red);

  const customDark = {
    ...THEME_PRESETS.dark,
    termBg: "#101018",
    termFg: "#f5f5f5",
    accent: "#38bdf8",
  };
  const darkTerm = termThemeFor({ theme: "custom", customTheme: customDark });
  assert.equal(darkTerm.background, "#101018");
  assert.equal(darkTerm.foreground, "#f5f5f5");
  assert.equal(darkTerm.red, TERM_THEMES.dark.red);
});

test("export and import roundtrip and validation", () => {
  const exported = serializeCustomThemeExport("Ocean", {
    ...THEME_PRESETS.midnight,
    accent: "#38bdf8",
  });
  const parsed = parseCustomThemeImport(exported);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.name, "Ocean");
    assert.equal(parsed.colors.accent, "#38bdf8");
    assert.equal(parsed.colors.bg, THEME_PRESETS.midnight.bg);
  }

  // Flat object format is also accepted
  const flat = parseCustomThemeImport(JSON.stringify({ bg: "#222", accent: "#09f" }));
  assert.equal(flat.ok, true);
  if (flat.ok) {
    assert.equal(flat.colors.bg, "#222222");
    assert.equal(flat.colors.accent, "#0099ff");
  }

  assert.deepEqual(parseCustomThemeImport("{not json"), { ok: false, error: "invalid_json" });
  assert.deepEqual(parseCustomThemeImport("{}"), { ok: false, error: "no_colors" });
});

test("mixHex blends two hex colors", () => {
  assert.equal(mixHex("#ffffff", "#000000", 0.5), "#808080");
  assert.equal(mixHex("#ff0000", "#0000ff", 1), "#ff0000");
  assert.equal(mixHex("#ff0000", "#0000ff", 0), "#0000ff");
});
