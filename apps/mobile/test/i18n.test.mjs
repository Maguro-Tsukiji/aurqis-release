import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { resolveLang, setLang, tr, trf } from "../src/i18n.ts";

const ts = createRequire(new URL("../../../package.json", import.meta.url))("typescript");
const root = fileURLToPath(new URL("../src", import.meta.url));
// U+30FB (the middle dot) is a separator, not text to translate.
const japanese = /[\u3040-\u30fa\u30fc-\u30ff\u4e00-\u9fff]/;

test("every Japanese text in the app goes through tr()/trf() and has a translation", () => {
  const raw = [], missing = [];
  setLang("en");
  try {
    for (const file of readdirSync(root).filter((f) => /\.tsx?$/.test(f) && f !== "i18n.ts")) {
      const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      (function walk(node, inFunction) {
        const text = ts.isJsxText(node) || ts.isStringLiteralLike(node) ? node.text
          : ts.isTemplateExpression(node) ? [node.head, ...node.templateSpans.map((s) => s.literal)].map((s) => s.text).join("") : "";
        // The language picker names each language in that language.
        if (japanese.test(text) && text.trim() !== "日本語") {
          const at = `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${text.trim()}`;
          const translated = ts.isCallExpression(node.parent) && /^trf?$/.test(node.parent.expression.getText());
          // Module-level tables hold keys that are translated where they are shown.
          if (inFunction && !translated) raw.push(at);
          if (tr(text) === text) missing.push(at);
        }
        ts.forEachChild(node, (child) => walk(child, inFunction || ts.isFunctionLike(node)));
      })(source, false);
    }
  } finally { setLang("ja"); }
  assert.deepEqual({ raw, missing }, { raw: [], missing: [] });
});

test("the device language applies until one is chosen", () => {
  assert.equal(resolveLang("auto", "ja-JP"), "ja");
  assert.equal(resolveLang("auto", "en-GB"), "en");
  assert.equal(resolveLang("auto", "fr"), "en");
  assert.equal(resolveLang("auto", undefined), "ja");
  assert.equal(resolveLang("ja", "en-US"), "ja");
});

test("trf fills placeholders in both languages", () => {
  assert.equal(trf("参加者 {n} 人", { n: 3 }), "参加者 3 人");
  setLang("en");
  try { assert.equal(trf("参加者 {n} 人", { n: 3 }), "Participants: 3"); } finally { setLang("ja"); }
});
