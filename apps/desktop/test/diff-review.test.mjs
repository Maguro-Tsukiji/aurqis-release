import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReviewDiff, formatDiffComment, diffReviewLocation } from "../src/diff-review.ts";
import { mentionTokens } from "../src/mentions.ts";

test("anchors use old and new sides, handle renames, and reset across staged and unstaged patches", () => {
  const patch = [
    "diff --git a/old name b/new name", "--- a/old name\t", "+++ b/new name\t", "@@ -2,2 +7,3 @@ func",
    "-old", "+new", " context", "+insert",
    "@@ -10 +22 @@ func", "-before", "+after",
    "diff --git a/new name b/new name", "--- a/new name", "+++ b/new name", "@@ -1 +1 @@", "-one", "+two",
  ].join("\n");
  const lines = parseReviewDiff(patch);
  const loc = (i) => lines[i].location;
  assert.deepEqual(loc(4), { path: "old name", side: "old", line: 2, hunk: 3 });
  assert.deepEqual(loc(5), { path: "new name", side: "new", line: 7, hunk: 3 });
  assert.equal(loc(6).line, 8);
  assert.equal(loc(7).line, 9);
  assert.equal(loc(10).line, 22);
  assert.equal(loc(16).line, 1);
  const review = formatDiffComment(lines, 9, diffReviewLocation(loc(9), "before"), "check");
  assert.match(review, /old name:10 \(before\)/);
  assert.match(review, /@@ -10 \+22 @@ func\n-before\n\+after/);
  assert.doesNotMatch(review, /insert|two/);
});

test("C-quoted UTF-8, added files, deletion to /dev/null and literal --- and +++ inside hunks", () => {
  const patch = [
    "--- /dev/null", String.raw`+++ "b/\346\227\245\346\234\254.txt"`, "@@ -0,0 +1,2 @@", "+++code", "+next",
    "--- a/gone", "+++ /dev/null", "@@ -1,2 +0,0 @@", "---code", "\\ No newline at end of file", "-old",
  ].join("\r\n");
  const rows = parseReviewDiff(patch);
  assert.equal(rows[3].location.path, "日本.txt");
  assert.equal(rows[3].style, "add");
  assert.equal(rows[4].location.line, 2);
  assert.equal(rows[8].location.path, "gone");
  assert.equal(rows[8].style, "del");
  assert.equal(rows[9].location, undefined);
  assert.equal(rows[10].location.line, 2);
});

test("unstructured text, binary diffs, file headers and incomplete hunks have no anchors", () => {
  for (const value of [
    "summary\n+not a patch", "@@ -1 +1 @@\n-old\n+new",
    "diff --git a/x b/x\nBinary files a/x and b/x differ", "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-short",
  ]) assert.equal(parseReviewDiff(value).some((row) => row.location), false);
});

test("quoted paths, hunk text and source mentions cannot add a recipient or close the diff fence", () => {
  const patch = ["--- a/@path", "+++ b/@path", "@@ -1 +1 @@ @hunk", "-@old", "+```` @new"].join("\n");
  const rows = parseReviewDiff(patch);
  const snippet = formatDiffComment(rows, 4, diffReviewLocation(rows[4].location, "after"), "@REVIEWER check");
  assert.match(snippet, /^@REVIEWER check\n\n`{5}diff/);
  assert.deepEqual(mentionTokens(snippet + "\n@Next"), ["reviewer", "next"]);
});

test("split view pairs replacements and quote ranges preserve old and new numbering", async () => {
  const { splitDiffRows, formatDiffQuote } = await import("../src/diff-review.ts");
  const rows = parseReviewDiff("--- a/x.ts\n+++ b/x.ts\n@@ -11,2 +13,3 @@\n ctx\n-before\n+after\n+@extra");
  assert.deepEqual(splitDiffRows(rows).slice(3), [{left:3,right:3}, {left:4,right:5}, {left:undefined,right:6}]);
  assert.match(formatDiffQuote(rows,6,3), /x.ts #L13-15\nctx\nafter\n@extra/);
  assert.match(formatDiffQuote(rows,3,4), /x.ts #L11-12\nctx\nbefore/);
  assert.equal(formatDiffQuote(rows,4,5),null);
  assert.deepEqual(mentionTokens(formatDiffQuote(rows,3,6)),[]);
});

test("agent turn filters preserve source isolation for identical names and discarded worktrees", async () => {
  const { agentEditTurns } = await import("../src/diff-review.ts");
  const msg=(id,kind,text,extra={})=>({id,kind,text,...extra});
  const source = agentEditTurns([
    msg("u","user","First turn"), msg("a","activity","edit_file file.ts",{toolStatus:"done"}),
    msg("b","activity","",{sessionId:"isolated",turnId:"one",changedFiles:["file.ts"]}),
    msg("c","changes","",{changes:{sessionId:"isolated",files:["file.ts"]}}),
    msg("u2","user","Second"), msg("d","activity","edit_file ignored.ts",{toolStatus:"failed_or_denied"}),
    msg("e","activity","",{sessionId:"gone",changedFiles:["file.ts"]}),
    msg("f","changes","",{changes:{sessionId:"gone",files:["file.ts"],decision:"discarded"}}),
  ]);
  assert.equal(source.length,2);
  assert.deepEqual(source[0].sources, [{sessionId:null,paths:["file.ts"],isolated:false}]);
  assert.deepEqual(source[1].sources, [{sessionId:"isolated",paths:["file.ts"],isolated:true}]);
});
