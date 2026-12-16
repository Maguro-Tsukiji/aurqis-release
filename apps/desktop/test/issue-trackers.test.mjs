import assert from "node:assert/strict";
import { test } from "node:test";
import { trackerPrompt } from "../src/issue-trackers.ts";

test("a tracker issue becomes a bounded draft with its link and branch", () => {
  const issue = { key: "ENG-7", title: "x".repeat(200), url: "https://linear.app/i/ENG-7", body: "b".repeat(9000), status: "", priority: "", labels: [], branch: "me/eng-7", updatedAt: "" };
  const { title, prompt } = trackerPrompt(issue);
  assert.equal(title.length, 80);
  assert.ok(prompt.includes(issue.url) && prompt.includes("me/eng-7"));
  assert.ok(prompt.length < 2400);
  assert.ok(!trackerPrompt({ ...issue, body: " ", branch: "" }).prompt.includes("ブランチ名"));
});
