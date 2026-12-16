import test from "node:test";
import assert from "node:assert/strict";
import { forgeText, isGitLabMrUrl, pullRef } from "../src/forge.ts";

test("GitHub wording is left alone and GitLab wording replaces every name", () => {
  const ja = "gh CLI が見つかりません（PR・Issue表示には GitHub CLI が必要です）";
  assert.equal(forgeText(ja, false), ja);
  assert.equal(forgeText(ja, true), "glab CLI が見つかりません（MR・Issue表示には GitLab CLI が必要です）");
  assert.equal(forgeText("Run gh auth login to display PRs and Issues", true), "Run glab auth login to display MRs and Issues");
  assert.equal(forgeText("PR作成", true), "MR作成");
  assert.equal(forgeText("Pull Requests", true), "Merge Requests");
});

test("references and links follow each service", () => {
  assert.equal(pullRef(12, true), "!12");
  assert.equal(pullRef(12, false), "#12");
  assert.equal(isGitLabMrUrl("https://gitlab.com/a/b/-/merge_requests/12"), true);
  assert.equal(isGitLabMrUrl("https://github.com/a/b/pull/12"), false);
});
