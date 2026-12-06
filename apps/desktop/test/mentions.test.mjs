import assert from "node:assert/strict";
import { test } from "node:test";
import { filterMentionCandidates } from "../src/mentions.ts";

const POOL = [
  { id: "claude-code", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "gemini-cli", name: "Gemini CLI" },
  { id: "chatgpt-dot", name: "Dot" },
];

const ALIASES = {
  claude: "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  dot: "chatgpt-dot",
  "chatgpt-dot": "chatgpt-dot",
};

test("filterMentionCandidates only returns agents participating in the current chat", () => {
  const res = filterMentionCandidates(POOL, ["claude-code", "codex"], "", ALIASES);
  assert.deepEqual(
    res.map((a) => a.id),
    ["claude-code", "codex"],
  );
});

test("filterMentionCandidates excludes non-participants even on exact prefix or alias match", () => {
  assert.deepEqual(
    filterMentionCandidates(POOL, ["codex"], "claude", ALIASES),
    [],
  );
  assert.deepEqual(
    filterMentionCandidates(POOL, ["codex"], "dot", ALIASES),
    [],
  );
  assert.deepEqual(
    filterMentionCandidates(POOL, ["codex"], "gemini", ALIASES),
    [],
  );
});

test("filterMentionCandidates supports case-insensitive prefix and alias matching for participants", () => {
  assert.deepEqual(
    filterMentionCandidates(POOL, ["claude-code", "chatgpt-dot"], "DOT", ALIASES).map((a) => a.id),
    ["chatgpt-dot"],
  );
  assert.deepEqual(
    filterMentionCandidates(POOL, ["claude-code", "chatgpt-dot"], "Cla", ALIASES).map((a) => a.id),
    ["claude-code"],
  );
});

test("filterMentionCandidates returns empty list when there are no participants", () => {
  assert.deepEqual(filterMentionCandidates(POOL, [], "", ALIASES), []);
});
