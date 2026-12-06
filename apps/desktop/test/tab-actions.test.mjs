import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closeOtherTabIds,
  closeRightTabIds,
  insertMentionTokenIntoDraft,
  insertSnippetIntoDraft,
  parsePorcelainFilePath,
  resolveActiveTabAfterBulkClose,
} from "../src/tab-actions.ts";

test("closeOtherTabIds and closeRightTabIds update tab arrays predictably", () => {
  const tabs = ["c1", "c2", "c3", "c4"];
  assert.deepEqual(closeOtherTabIds(tabs, "c2"), ["c2"]);
  assert.deepEqual(closeOtherTabIds(tabs, "missing"), tabs);

  assert.deepEqual(closeRightTabIds(tabs, "c2"), ["c1", "c2"]);
  assert.deepEqual(closeRightTabIds(tabs, "c4"), tabs);
  assert.deepEqual(closeRightTabIds(tabs, "missing"), tabs);
});

test("resolveActiveTabAfterBulkClose preserves active tab or picks nearest fallback", () => {
  assert.equal(resolveActiveTabAfterBulkClose(["c1", "c2", "c3"], ["c2"], "c2"), "c2");
  assert.equal(resolveActiveTabAfterBulkClose(["c1", "c2", "c3"], ["c1", "c2"], "c3"), "c2");
  assert.equal(resolveActiveTabAfterBulkClose(["c1", "c2", "c3"], [], "c2"), null);
});

test("insertSnippetIntoDraft and insertMentionTokenIntoDraft format composer text cleanly", () => {
  assert.equal(insertSnippetIntoDraft("", "src/main.tsx"), "src/main.tsx");
  assert.equal(insertSnippetIntoDraft("確認して  \n", "src/main.tsx"), "確認して\nsrc/main.tsx");
  assert.equal(insertMentionTokenIntoDraft("", "codex"), "@codex ");
  assert.equal(insertMentionTokenIntoDraft("おはよう", "codex"), "おはよう @codex ");
  assert.equal(insertMentionTokenIntoDraft("おはよう ", "codex"), "おはよう @codex ");
});

test("parsePorcelainFilePath extracts clean path from git status lines", () => {
  assert.equal(parsePorcelainFilePath(" M src/main.tsx"), "src/main.tsx");
  assert.equal(parsePorcelainFilePath("?? new file.ts"), "new file.ts");
  assert.equal(parsePorcelainFilePath("R  src/old.ts -> src/new.ts"), "src/new.ts");
  assert.equal(parsePorcelainFilePath(" M \"docs/my guide.md\""), "docs/my guide.md");
});
