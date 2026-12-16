import assert from "node:assert/strict";
import { test } from "node:test";
import { appShortcut, shortcutList, threadTabFor } from "../src/app-shortcuts.ts";
import { rightShortcut } from "../src/right-shortcuts.ts";
import { setLang, t } from "../src/i18n.ts";

const press = (key, mods = {}) => ({ key, altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, isComposing: false, keyCode: 0, ...mods });
const ctrl = { ctrlKey: true }, cmd = { metaKey: true };

test("app shortcuts follow the platform modifier", () => {
  assert.deepEqual(appShortcut(press("n", ctrl), false), { kind: "newThread" });
  assert.deepEqual(appShortcut(press("n", cmd), true), { kind: "newThread" });
  assert.equal(appShortcut(press("n", ctrl), true), null);
  assert.equal(appShortcut(press("n", cmd), false), null);
  assert.equal(appShortcut(press("n"), false), null);
  for (const shiftKey of [false, true]) assert.deepEqual(appShortcut(press(shiftKey ? "J" : "j", { ...ctrl, shiftKey }), false), { kind: "toggleTerminal" });
  assert.deepEqual(appShortcut(press("3", ctrl), false), { kind: "thread", index: 3 });
  assert.deepEqual(appShortcut(press("PageUp", ctrl), true), { kind: "previousThread" });
});

test("app shortcuts stay out of text input and the right pane's set", () => {
  assert.equal(appShortcut(press("n", { ...ctrl, isComposing: true }), false), null);
  assert.equal(appShortcut(press("n", { ...ctrl, keyCode: 229 }), false), null);
  // AltGr arrives as Ctrl+Alt on Windows.
  assert.equal(appShortcut(press("/", { ...ctrl, altKey: true }), false), null);
  for (const [key, mods] of [["t", ctrl], ["w", ctrl], ["p", ctrl], ["Tab", ctrl], ["b", { ...ctrl, shiftKey: true }], ["m", { ...ctrl, shiftKey: true }], ["t", { ...ctrl, shiftKey: true }]]) {
    assert.notEqual(rightShortcut(press(key, mods), false), null, key);
    assert.equal(appShortcut(press(key, mods), false), null, key);
  }
  for (const key of ["n", "b", "j", ",", "/", "1"]) assert.equal(rightShortcut(press(key, ctrl), false), null, key);
});

test("thread tab shortcuts wrap around and ignore missing tabs", () => {
  const tabs = ["a", "b", "c"];
  assert.equal(threadTabFor({ kind: "thread", index: 2 }, tabs, "a"), "b");
  assert.equal(threadTabFor({ kind: "thread", index: 9 }, tabs, "a"), "c");
  assert.equal(threadTabFor({ kind: "thread", index: 5 }, tabs, "a"), null);
  assert.equal(threadTabFor({ kind: "nextThread" }, tabs, "c"), "a");
  assert.equal(threadTabFor({ kind: "previousThread" }, tabs, "a"), "c");
  // From the dashboard no tab is active.
  assert.equal(threadTabFor({ kind: "nextThread" }, tabs, null), "a");
  assert.equal(threadTabFor({ kind: "nextThread" }, [], null), null);
});

test("every listed shortcut is translated", () => {
  setLang("en");
  try {
    for (const mac of [true, false]) for (const group of shortcutList(mac)) {
      for (const text of [group.title, ...group.items.map((item) => item.label)]) assert.notEqual(t(text), text);
    }
  } finally { setLang("ja"); }
});
