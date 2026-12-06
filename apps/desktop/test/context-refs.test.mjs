import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyHashContextSelection,
  extractHashContextQuery,
} from "../src/context-refs.ts";

test("extractHashContextQuery detects # queries at start, after whitespace, and after brackets", () => {
  assert.deepEqual(extractHashContextQuery("#", 1), { start: 0, end: 1, query: "" });
  assert.deepEqual(extractHashContextQuery("#main.ts", 8), { start: 0, end: 8, query: "main.ts" });
  assert.deepEqual(extractHashContextQuery("@codex #src/app", 15), {
    start: 7,
    end: 15,
    query: "src/app",
  });
  assert.deepEqual(extractHashContextQuery("「#README", 8), {
    start: 1,
    end: 8,
    query: "README",
  });
  // Mid-string cursor
  assert.deepEqual(extractHashContextQuery("@codex #foo を修正して", 11), {
    start: 7,
    end: 11,
    query: "foo",
  });
});

test("extractHashContextQuery ignores URL fragments, line anchors, and markdown headings", () => {
  assert.equal(extractHashContextQuery("https://example.com#section", 27), null);
  assert.equal(extractHashContextQuery("README.md#L10", 13), null);
  assert.equal(extractHashContextQuery("# heading", 9), null);
  assert.equal(extractHashContextQuery("##", 2), null);
  assert.equal(extractHashContextQuery("### title", 3), null);
  assert.equal(extractHashContextQuery("plain text", 10), null);
});

test("applyHashContextSelection replaces #query cleanly and manages trailing space", () => {
  const res1 = applyHashContextSelection("@codex #main", { start: 7, end: 12, query: "main" }, "apps/desktop/src/main.tsx");
  assert.equal(res1.text, "@codex `apps/desktop/src/main.tsx` ");
  assert.equal(res1.cursor, res1.text.length);

  const res2 = applyHashContextSelection("@codex #main を修正して", { start: 7, end: 12, query: "main" }, "src/main.tsx");
  assert.equal(res2.text, "@codex `src/main.tsx` を修正して");
  assert.equal(res2.cursor, "@codex `src/main.tsx`".length);

  const res3 = applyHashContextSelection("（#readme）", { start: 1, end: 8, query: "readme" }, "README.md");
  assert.equal(res3.text, "（`README.md`）");
  assert.equal(res3.cursor, "（`README.md`".length);
});
