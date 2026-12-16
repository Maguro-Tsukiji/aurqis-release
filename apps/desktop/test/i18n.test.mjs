import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setLang, t, tf } from "../src/i18n.ts";
import { failureNote, isFailureNote, isUntitledThread } from "../src/stored-text.ts";

const ts = createRequire(new URL("../../../package.json", import.meta.url))("typescript");
const root = fileURLToPath(new URL("../src", import.meta.url));
// U+30FB (the middle dot) is a separator, not text to translate.
const japanese = /[\u3040-\u30fa\u30fc-\u30ff\u4e00-\u9fff]/;
const sources = readdirSync(root, { recursive: true }).map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/i18n\.ts$|\.d\.ts$/.test(file))
  .map((file) => {
    const path = join(root, file);
    return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  });

function walk(source, visit) {
  (function step(node) { if (visit(node) !== false) ts.forEachChild(node, step); })(source);
}
const where = (source, node) => `${relative(root, source.fileName)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

test("every literal passed to t() or tf() has an English translation", () => {
  const missing = [];
  setLang("en");
  try {
    for (const source of sources) {
      walk(source, (node) => {
        if (!ts.isCallExpression(node) || !["t", "tf"].includes(node.expression.getText())) return;
        const key = node.arguments[0];
        if (key && ts.isStringLiteralLike(key) && japanese.test(key.text) && t(key.text) === key.text) missing.push(`${where(source, node)} ${key.text}`);
      });
    }
  } finally { setLang("ja"); }
  assert.deepEqual(missing, []);
});

test("labels kept in module-level tables have an English translation", () => {
  const missing = [];
  setLang("en");
  try {
    for (const source of sources) {
      // Quick open keeps its own ja/en table.
      if (source.fileName.endsWith("QuickOpenData.ts")) continue;
      walk(source, (node) => {
        // `soul` presets are prompts for the agent, which stay Japanese by design.
        if (ts.isFunctionLike(node) || (ts.isPropertyAssignment(node) && node.name.getText() === "soul")) return false;
        if (!ts.isPropertyAssignment(node) || !ts.isStringLiteral(node.initializer)) return;
        const text = node.initializer.text;
        if (japanese.test(text) && t(text) === text) missing.push(`${where(source, node)} ${text}`);
      });
    }
  } finally { setLang("ja"); }
  assert.deepEqual(missing, []);
});

test("text written directly in JSX is translated", () => {
  const raw = [];
  for (const source of sources) {
    walk(source, (node) => {
      if (ts.isConditionalExpression(node) && /^(isEn|en|currentLang\(\) === "en")$/.test(node.condition.getText())) return false;
      const attribute = ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer) ? node.initializer.text : "";
      const text = ts.isJsxText(node) ? node.text : attribute;
      // The language picker names each language in that language.
      if (japanese.test(text) && text.trim() !== "日本語") raw.push(`${where(source, node)} ${text.trim()}`);
    });
  }
  assert.deepEqual(raw, []);
});

test("tf fills placeholders in both languages and leaves unknown ones visible", () => {
  assert.equal(tf("残り {pct}%", { pct: 40 }), "残り 40%");
  setLang("en");
  try {
    assert.equal(tf("残り {pct}%", { pct: 40 }), "40% left");
    assert.equal(tf("{name} が入力中…", {}), "{name} is typing…");
  } finally { setLang("ja"); }
});

test("stored failure notes and default titles are recognised in both languages", () => {
  for (const lang of ["ja", "en"]) {
    setLang(lang);
    try {
      const note = { kind: "system", text: failureNote("Codex", { errorKind: "timeout", detail: "no events for 60s" }) };
      assert.match(note.text, /Codex.*no events for 60s/, lang);
      assert.equal(isFailureNote(note), true, lang);
      assert.equal(isFailureNote({ ...note, kind: "agent" }), false);
      assert.equal(isUntitledThread(t("新しいスレッド")), true, lang);
    } finally { setLang("ja"); }
  }
  assert.equal(isFailureNote(undefined), false);
  assert.equal(isUntitledThread("Fix login"), false);
});
