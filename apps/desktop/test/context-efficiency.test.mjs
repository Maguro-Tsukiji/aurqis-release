import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendDecisionLog,
  applyDecisionLogMutations,
  buildSessionRoleSignature,
  canUseDeltaDelivery,
  compressDigestBody,
  compressLongCodeFences,
  formatDecisionLogBlock,
  formatThreadSummaryBlock,
  formatWorktreeReviewContext,
  normalizeThreadSummary,
  recordDeliveryEfficiency,
  removeDecisionLogEntry,
  selectDeltaMessages,
  summarizeContextEfficiency,
  updateDecisionLogEntry,
} from "../src/context-efficiency.ts";

test("canUseDeltaDelivery requires matching live sessionId and prior delivery cursor", () => {
  assert.equal(canUseDeltaDelivery(undefined, "s1"), false);
  assert.equal(canUseDeltaDelivery({ sessionId: "s1", lastDeliveredMsgId: "m1", updatedAt: 10 }, undefined), false);
  assert.equal(canUseDeltaDelivery({ sessionId: "s1", lastDeliveredMsgId: "m1", updatedAt: 10 }, "s2"), false);
  assert.equal(canUseDeltaDelivery({ sessionId: "s1", updatedAt: 10 }, "s1"), false);
  assert.equal(canUseDeltaDelivery({ sessionId: "s1", lastDeliveredMsgId: "m1", updatedAt: 10 }, "s1"), true);
  assert.equal(canUseDeltaDelivery({ sessionId: "s1", lastDeliveredTs: 1000, updatedAt: 10 }, "s1"), true);
});

test("selectDeltaMessages returns only unread messages after cursor and omits recipient's own posts", () => {
  const msgs = [
    { id: "m1", chatId: "c1", kind: "user", text: "old user", ts: 100 },
    { id: "m2", chatId: "c1", kind: "agent", agentId: "codex", text: "my own reply", ts: 200 },
    { id: "m3", chatId: "c1", kind: "agent", agentId: "claude-code", text: "new from claude", ts: 300 },
    { id: "m4", chatId: "c1", kind: "agent", agentId: "codex", text: "my own later", ts: 400 },
    { id: "m5", chatId: "c1", kind: "user", text: "new from owner", ts: 500 },
  ];

  // Anchor by lastDeliveredMsgId (m2) -> unread are m3, m4, m5; codex's own m4 is skipped.
  const delta = selectDeltaMessages({
    messages: msgs,
    cursor: { sessionId: "s1", lastDeliveredMsgId: "m2", lastDeliveredTs: 200, updatedAt: 200 },
    recipientAgentId: "codex",
  });
  assert.deepEqual(delta.map((m) => m.id), ["m3", "m5"]);

  // Evicted lastDeliveredMsgId falls back to timestamp comparison.
  const byTs = selectDeltaMessages({
    messages: msgs,
    cursor: { sessionId: "s1", lastDeliveredMsgId: "evicted-id", lastDeliveredTs: 300, updatedAt: 300 },
    recipientAgentId: "codex",
  });
  assert.deepEqual(byTs.map((m) => m.id), ["m5"]);

  // Extra message appended if not yet in state snapshot.
  const extra = { id: "m6", chatId: "c1", kind: "agent", agentId: "antigravity", text: "review ok", ts: 600 };
  const withExtra = selectDeltaMessages({
    messages: msgs,
    cursor: { sessionId: "s1", lastDeliveredMsgId: "m5", lastDeliveredTs: 500, updatedAt: 500 },
    recipientAgentId: "codex",
    extra,
  });
  assert.deepEqual(withExtra.map((m) => m.id), ["m6"]);
});

test("compressLongCodeFences and compressDigestBody preserve latest posts and compress older posts", () => {
  const bigCode = "```ts\n" + Array.from({ length: 20 }, (_, i) => `const x${i} = ${i};`).join("\n") + "\n```";
  const proseWithCode = `実装内容です:\n${bigCode}\n以上です。`;

  // Latest post keeps full code up to 3,000 chars.
  const latest = compressDigestBody(proseWithCode, { isLatest: true, msgId: "m42" });
  assert.match(latest, /const x19 = 19;/);

  // Older post replaces >15-line fence with transcript pointer.
  const older = compressDigestBody(proseWithCode, { isLatest: false, msgId: "m42" });
  assert.doesNotMatch(older, /const x19 = 19;/);
  assert.match(older, /コード省略: 20行/);
  assert.match(older, /msg:m42/);

  // Short code fences (<= 15 lines) remain intact.
  const smallCode = "```ts\nconst a = 1;\nconst b = 2;\n```";
  assert.equal(compressLongCodeFences(smallCode, "m7", 15), smallCode);

  // Older prose over 600 chars gets capped with transcript pointer.
  const longProse = "あ".repeat(900);
  const capped = compressDigestBody(longProse, { isLatest: false, msgId: "m99" });
  assert.ok(capped.length < 700);
  assert.match(capped, /msg:m99/);
});

test("buildSessionRoleSignature changes only when role, review, or auto-merge state changes", () => {
  const parts = ["claude-code", "codex", "antigravity"];
  const roles = { "claude-code": "Conductor", codex: "Executor", antigravity: "Reviewer" };

  const s1 = buildSessionRoleSignature({ participants: parts, roles, reviews: [], autoMergeToMain: false });
  const s2 = buildSessionRoleSignature({ participants: parts, roles, reviews: [], autoMergeToMain: false });
  assert.equal(s1, s2);

  const s3 = buildSessionRoleSignature({
    participants: parts,
    roles,
    reviews: [{ executorId: "codex", sessionId: "sess-1", status: "pending_review", updatedAt: 100 }],
    autoMergeToMain: false,
  });
  assert.notEqual(s1, s3);

  const s4 = buildSessionRoleSignature({ participants: parts, roles, reviews: [], autoMergeToMain: true });
  assert.notEqual(s1, s4);
});

test("formatWorktreeReviewContext formats path, summary, and bounded file list", () => {
  assert.equal(formatWorktreeReviewContext({ executorLabel: "Codex", status: { hasWorktree: false } }), "");

  const text = formatWorktreeReviewContext({
    executorLabel: "Codex（@codex）",
    status: {
      hasWorktree: true,
      hasChanges: true,
      path: "/repo/.worktrees/wt-1",
      shortStat: "2 files changed, 15 insertions(+), 3 deletions(-)",
      ahead: 1,
      fileChanges: [
        { path: "src/a.ts", added: 10, deleted: 2, removed: false },
        { path: "src/old.ts", added: 0, deleted: 1, removed: true },
      ],
    },
  });
  assert.match(text, /\[レビュー対象 worktree（Codex（@codex））\]/);
  assert.match(text, /パス: \/repo\/\.worktrees\/wt-1/);
  assert.match(text, /ahead: 1 commit/);
  assert.match(text, /- src\/a\.ts \(\+10 \/ -2\)/);
  assert.match(text, /- src\/old\.ts \(deleted\)/);
});

test("appendDecisionLog and formatDecisionLogBlock normalize, deduplicate, and bound entries", () => {
  let log = appendDecisionLog(undefined, "  方針Aで  進める\nこと  ");
  assert.deepEqual(log, ["方針Aで 進める こと"]);

  // Consecutive duplicate is ignored.
  log = appendDecisionLog(log, "方針Aで 進める こと");
  assert.deepEqual(log, ["方針Aで 進める こと"]);

  // Cap at 3 entries.
  log = appendDecisionLog(log, "決定2", 3);
  log = appendDecisionLog(log, "決定3", 3);
  log = appendDecisionLog(log, "決定4", 3);
  assert.deepEqual(log, ["決定2", "決定3", "決定4"]);

  const block = formatDecisionLogBlock(log);
  assert.match(block, /\[確定事項（Decision Log）\]/);
  assert.match(block, /1\. 決定2/);
  assert.match(block, /3\. 決定4/);
  assert.equal(formatDecisionLogBlock([]), "");

  // Update and remove entries safely.
  const edited = updateDecisionLogEntry(log, 1, "  決定3（改訂） ");
  assert.deepEqual(edited, ["決定2", "決定3（改訂）", "決定4"]);
  assert.deepEqual(updateDecisionLogEntry(edited, 1, "   "), edited);
  assert.deepEqual(updateDecisionLogEntry(edited, 99, "ignored"), edited);

  const removed = removeDecisionLogEntry(edited, 0);
  assert.deepEqual(removed, ["決定3（改訂）", "決定4"]);
  assert.deepEqual(removeDecisionLogEntry(removed, -1), removed);
});

test("recordDeliveryEfficiency and summarizeContextEfficiency track delta rates and char savings", () => {
  const empty = summarizeContextEfficiency(undefined);
  assert.equal(empty.totalDeliveries, 0);
  assert.equal(empty.deltaRate, null);
  assert.equal(empty.savedRate, null);

  let stats = recordDeliveryEfficiency(undefined, { mode: "full", sentChars: 2000, now: 100 });
  stats = recordDeliveryEfficiency(stats, { mode: "delta", sentChars: 300, estimatedFullChars: 2300, roleOmitted: true, now: 200 });
  stats = recordDeliveryEfficiency(stats, { mode: "delta", sentChars: 500, estimatedFullChars: 2500, roleOmitted: false, now: 300 });

  const sum = summarizeContextEfficiency(stats);
  assert.equal(sum.totalDeliveries, 3);
  assert.equal(sum.deltaDeliveries, 2);
  assert.equal(sum.fullDeliveries, 1);
  assert.ok(Math.abs((sum.deltaRate ?? 0) - 2 / 3) < 1e-9);
  assert.equal(sum.savedChars, 4000);
  assert.ok(Math.abs((sum.savedRate ?? 0) - 4000 / 4800) < 1e-9);
  assert.equal(sum.compactRoleOmissions, 1);
});

test("applyDecisionLogMutations and formatThreadSummaryBlock handle Observer updates, unpins, and pins safely", () => {
  const initial = ["古い仮説A", "タイムアウト30秒", "古い仮説B", "残す決定"];
  const mutated = applyDecisionLogMutations(initial, {
    updates: [{ index: 1, text: "タイムアウト60秒へ変更" }],
    unpins: [0, 2],
    pins: ["認証は OAuth2 + PKCE を採用"],
  });
  assert.deepEqual(mutated, ["タイムアウト60秒へ変更", "残す決定", "認証は OAuth2 + PKCE を採用"]);

  assert.equal(normalizeThreadSummary("  現在地:   認証実装中\n残タスク: テスト "), "現在地: 認証実装中 残タスク: テスト");
  const block = formatThreadSummaryBlock("現在地: 認証実装中");
  assert.match(block, /\[スレッド要約（司書メモリ）\]/);
  assert.match(block, /現在地: 認証実装中/);
  assert.equal(formatThreadSummaryBlock("   "), "");
});
