import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DECISION_GATE_ADAPTERS,
  THREAD_AGENT_ROLES,
  applyConductorRoleDirectives,
  areAllParticipantRolesAssigned,
  buildMultiAgentRoleGuidance,
  buildNotifyRoleSummary,
  getMissingRoleAgents,
  hasUserOnlyMention,
  isMultiAgentThread,
  normalizeParticipantRoles,
  parseThreadAgentRole,
  parseWorkflowDirectives,
  resolveAgentFanoutPlan,
  resolveReplyTargets,
} from "../src/thread-roles.ts";

const names = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};
const nameOf = (id) => names[id] ?? id;

test("DECISION_GATE_ADAPTERS includes antigravity alongside fast local and API adapters", () => {
  assert.equal(DECISION_GATE_ADAPTERS.has("antigravity"), true);
  assert.equal(DECISION_GATE_ADAPTERS.has("claude-code"), true);
  assert.equal(DECISION_GATE_ADAPTERS.has("codex"), true);
  assert.equal(DECISION_GATE_ADAPTERS.has("openai-api"), true);
  assert.equal(DECISION_GATE_ADAPTERS.has("gemini-api"), true);
  assert.equal(DECISION_GATE_ADAPTERS.has("anthropic-api"), true);
  assert.equal(DECISION_GATE_ADAPTERS.has("muse-queue"), false);
  assert.equal(DECISION_GATE_ADAPTERS.has("chatgpt-dot"), false);
});

test("THREAD_AGENT_ROLES defines Conductor, Executor, Reviewer, and Observer", () => {
  assert.deepEqual([...THREAD_AGENT_ROLES], ["Conductor", "Executor", "Reviewer", "Observer"]);
  assert.equal(parseThreadAgentRole("conductor"), "Conductor");
  assert.equal(parseThreadAgentRole(" Executor "), "Executor");
  assert.equal(parseThreadAgentRole("REVIEWER"), "Reviewer");
  assert.equal(parseThreadAgentRole("observer"), "Observer");
  assert.equal(parseThreadAgentRole("unknown"), undefined);
  assert.equal(parseThreadAgentRole(""), undefined);
});

test("multi-agent detection and role assignment checks", () => {
  assert.equal(isMultiAgentThread({ dmAgent: "claude-code" }, ["claude-code", "codex"]), false);
  assert.equal(isMultiAgentThread({ dmAgent: null }, ["claude-code"]), false);
  assert.equal(isMultiAgentThread({ dmAgent: null }, ["claude-code", "codex"]), true);

  const parts = ["claude-code", "codex", "antigravity"];
  assert.deepEqual(getMissingRoleAgents(parts, undefined), parts);
  assert.equal(areAllParticipantRolesAssigned(parts, { "claude-code": "Conductor" }), false);
  assert.deepEqual(getMissingRoleAgents(parts, { "claude-code": "Conductor" }), ["codex", "antigravity"]);

  const allSet = {
    "claude-code": "Conductor",
    codex: "Executor",
    antigravity: "Reviewer",
  };
  assert.deepEqual(getMissingRoleAgents(parts, allSet), []);
  assert.equal(areAllParticipantRolesAssigned(parts, allSet), true);

  // Unknown role values and non-participants are stripped on normalization.
  const norm = normalizeParticipantRoles(
    { "claude-code": "Conductor", codex: "invalid", ghost: "Reviewer" },
    parts,
  );
  assert.deepEqual(norm, { "claude-code": "Conductor" });
});

test("prompts forbid development until all participant roles are decided", () => {
  const parts = ["claude-code", "codex"];
  const unsetGuide = buildMultiAgentRoleGuidance(parts, { "claude-code": "Conductor" }, nameOf, "[[user]]");
  assert.match(unsetGuide, /Conductor \/ Executor \/ Reviewer \/ Observer/);
  assert.match(unsetGuide, /未決定: Codex（@codex）/);
  assert.match(unsetGuide, /着手しないでください/);
  assert.match(unsetGuide, /\[\[role:@相手のID=Conductor\|Executor\|Reviewer\|Observer\]\]/);

  const unsetNotify = buildNotifyRoleSummary(parts, { "claude-code": "Conductor" }, nameOf, "[[user]]");
  assert.match(unsetNotify, /着手しないでください/);
  assert.match(unsetNotify, /オーナー（\[\[user\]\]）/);

  const assigned = { "claude-code": "Conductor", codex: "Executor" };
  const readyGuide = buildMultiAgentRoleGuidance(parts, assigned, nameOf, "[[user]]");
  assert.match(readyGuide, /全員の Role が決定しています/);
  assert.match(readyGuide, /Role に関係なく積極的に参加して構いません/);
  assert.doesNotMatch(readyGuide, /着手しないでください/);

  const readyNotify = buildNotifyRoleSummary(parts, assigned, nameOf, "[[user]]");
  assert.doesNotMatch(readyNotify, /着手しないでください/);
  assert.match(readyNotify, /Role に関係なく参加して構いません/);
  assert.match(readyNotify, /Claude Code（@claude-code）: Conductor/);
  assert.match(readyNotify, /Codex（@codex）: Executor/);

  // Single-agent thread does not get a multi-agent role block.
  assert.equal(buildNotifyRoleSummary(["claude-code"], undefined, nameOf, "[[user]]"), "");
});

test("Conductor can assign roles to other participants via [[role:...]] directives", () => {
  const parts = ["claude-code", "codex", "antigravity"];
  const res = applyConductorRoleDirectives({
    text: "役割を割り当てます。\n[[role:@codex=Executor]] [[role:@antigravity=reviewer]]\n@codex 実装をお願いします。",
    senderAgentId: "claude-code",
    participants: parts,
    currentRoles: { "claude-code": "Conductor" },
  });
  assert.equal(res.hadDirective, true);
  assert.deepEqual(res.changes, [
    { agentId: "codex", role: "Executor" },
    { agentId: "antigravity", role: "Reviewer" },
  ]);
  assert.deepEqual(res.nextRoles, {
    "claude-code": "Conductor",
    codex: "Executor",
    antigravity: "Reviewer",
  });
  assert.equal(res.cleanedText, "役割を割り当てます。\n\n@codex 実装をお願いします。");
});

test("Conductor cannot reassign own role or non-participants, and non-Conductors cannot assign roles", () => {
  const parts = ["claude-code", "codex", "antigravity"];

  // Self-reassignment and unknown target are ignored.
  const selfTry = applyConductorRoleDirectives({
    text: "[[role:@claude-code=Executor]] [[role:@unknown=Reviewer]] [[role:@codex=Executor]]",
    senderAgentId: "claude-code",
    participants: parts,
    currentRoles: { "claude-code": "Conductor" },
  });
  assert.equal(selfTry.hadDirective, true);
  assert.deepEqual(selfTry.changes, [{ agentId: "codex", role: "Executor" }]);
  assert.equal(selfTry.nextRoles["claude-code"], "Conductor");
  assert.equal(selfTry.nextRoles.codex, "Executor");

  // Non-Conductor (Executor) cannot assign roles.
  const execTry = applyConductorRoleDirectives({
    text: "[[role:@antigravity=Reviewer]] よろしく",
    senderAgentId: "codex",
    participants: parts,
    currentRoles: { "claude-code": "Conductor", codex: "Executor" },
  });
  assert.equal(execTry.hadDirective, false);
  assert.deepEqual(execTry.changes, []);
  assert.equal(execTry.nextRoles.antigravity, undefined);

  // Unassigned agent cannot assign roles.
  const unsetTry = applyConductorRoleDirectives({
    text: "[[role:@codex=Executor]]",
    senderAgentId: "claude-code",
    participants: parts,
    currentRoles: {},
  });
  assert.equal(unsetTry.hadDirective, false);
  assert.deepEqual(unsetTry.changes, []);
});

test("resolveReplyTargets casts user replies only to target agent plus explicit @mentions", () => {
  const parts = ["claude-code", "codex", "antigravity"];

  // Reply to an agent with no extra mentions -> target only.
  assert.deepEqual(
    resolveReplyTargets({ participants: parts, mentioned: [], replyToAgentId: "codex" }),
    ["codex"],
  );

  // Reply to an agent with additional @mention -> target + mentioned (deduplicated).
  assert.deepEqual(
    resolveReplyTargets({
      participants: parts,
      mentioned: ["antigravity", "codex"],
      replyToAgentId: "codex",
    }),
    ["codex", "antigravity"],
  );

  // Reply to user's own message (no replyToAgentId) -> broadcast if no mentions.
  assert.deepEqual(
    resolveReplyTargets({ participants: parts, mentioned: [], replyToAgentId: undefined }),
    parts,
  );

  // Reply to user's own message with explicit @mention -> mentioned only.
  assert.deepEqual(
    resolveReplyTargets({ participants: parts, mentioned: ["claude-code"], replyToAgentId: undefined }),
    ["claude-code"],
  );

  // DM thread always targets dmAgent.
  assert.deepEqual(
    resolveReplyTargets({ dmAgent: "codex", participants: parts, mentioned: ["claude-code"], replyToAgentId: "antigravity" }),
    ["codex"],
  );
});

test("@[[user]] restricts agent reply to owner unless other agents are explicitly mentioned", () => {
  const parts = ["claude-code", "codex", "antigravity"];
  const roles = { "claude-code": "Conductor", codex: "Executor", antigravity: "Reviewer" };

  assert.equal(hasUserOnlyMention("@[[user]] ご確認お願いします"), true);
  assert.equal(hasUserOnlyMention("```md\n@[[user]] はコード例です\n```"), false);
  assert.equal(hasUserOnlyMention("インラインコード `@[[user]]` の説明です"), false);

  const userOnlyDir = parseWorkflowDirectives({
    text: "@[[user]] こちらで進めてよいですか？",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
  });
  assert.equal(userOnlyDir.userOnlyMention, true);
  const planOnly = resolveAgentFanoutPlan({
    senderAgentId: "claude-code",
    participants: parts,
    roles,
    mentioned: [],
    directives: userOnlyDir,
    nameOf,
  });
  assert.deepEqual(planOnly.targets, []);

  // With explicit @codex alongside @[[user]], deliver only to codex.
  const planWithMention = resolveAgentFanoutPlan({
    senderAgentId: "claude-code",
    participants: parts,
    roles,
    mentioned: ["codex"],
    directives: userOnlyDir,
    nameOf,
  });
  assert.deepEqual(planWithMention.targets, ["codex"]);

  // Without @[[user]], normal board cast notifies all other participants.
  const normalDir = parseWorkflowDirectives({
    text: "通常の返答です。",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
  });
  const normalPlan = resolveAgentFanoutPlan({
    senderAgentId: "claude-code",
    participants: parts,
    roles,
    mentioned: [],
    directives: normalDir,
    nameOf,
  });
  assert.deepEqual(normalPlan.targets, ["codex", "antigravity"]);
});

test("Executor -> Reviewer -> Conductor workflow directives track executor and enforce mandatory notifications", () => {
  const parts = ["claude-code", "codex", "antigravity"];
  const roles = { "claude-code": "Conductor", codex: "Executor", antigravity: "Reviewer" };

  // 1. Executor reports task completion via [[task-done]] -> Conductor & Reviewer must be notified.
  const doneDir = parseWorkflowDirectives({
    text: "実装とテストが完了しました。\n[[task-done]]",
    senderAgentId: "codex",
    senderSessionId: "sess-exec-1",
    participants: parts,
    roles,
    now: 1000,
  });
  assert.equal(doneDir.taskDone, true);
  assert.equal(doneDir.cleanedText, "実装とテストが完了しました。");
  assert.deepEqual(doneDir.nextReviews, [
    { executorId: "codex", sessionId: "sess-exec-1", status: "pending_review", updatedAt: 1000 },
  ]);

  const donePlan = resolveAgentFanoutPlan({
    senderAgentId: "codex",
    participants: parts,
    roles,
    mentioned: [],
    directives: doneDir,
    nameOf,
  });
  assert.deepEqual(donePlan.bypassGateFor.sort(), ["antigravity", "claude-code"]);
  assert.match(donePlan.workflowNote ?? "", /タスク完了通知/);

  // 2. Reviewer requests fixes via [[review-fix]] (omitting @executor) -> resolved to codex, notifies codex + Conductor.
  const fixDir = parseWorkflowDirectives({
    text: "エッジケースの修正をお願いします。[[review-fix]]",
    senderAgentId: "antigravity",
    participants: parts,
    roles,
    currentReviews: doneDir.nextReviews,
    now: 2000,
  });
  assert.deepEqual(fixDir.reviewFix, { executorId: "codex" });
  assert.equal(fixDir.nextReviews[0].status, "fix_requested");
  assert.equal(fixDir.nextReviews[0].sessionId, "sess-exec-1");

  const fixPlan = resolveAgentFanoutPlan({
    senderAgentId: "antigravity",
    participants: parts,
    roles,
    mentioned: [],
    directives: fixDir,
    nameOf,
  });
  assert.deepEqual(fixPlan.bypassGateFor.sort(), ["claude-code", "codex"]);
  assert.match(fixPlan.workflowNote ?? "", /レビュー修正依頼/);

  // 3. Reviewer approves via [[review-ok]] -> notifies Conductor with bypass.
  const okDir = parseWorkflowDirectives({
    text: "修正確認しました、問題ありません。[[review-ok]]",
    senderAgentId: "antigravity",
    participants: parts,
    roles,
    currentReviews: fixDir.nextReviews,
    now: 3000,
  });
  assert.deepEqual(okDir.reviewOk, { executorId: "codex" });
  assert.equal(okDir.nextReviews[0].status, "approved");

  const okPlan = resolveAgentFanoutPlan({
    senderAgentId: "antigravity",
    participants: parts,
    roles,
    mentioned: [],
    directives: okDir,
    nameOf,
  });
  assert.deepEqual(okPlan.bypassGateFor, ["claude-code"]);
  assert.match(okPlan.workflowNote ?? "", /レビューOK/);

  // 4. Conductor requests merge via [[merge]] -> resolves approved executor codex.
  const mergeDir = parseWorkflowDirectives({
    text: "完了したのでベースブランチへの統合を申請します。[[merge]]",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
    currentReviews: okDir.nextReviews,
    now: 4000,
  });
  assert.deepEqual(mergeDir.mergeRequest, { executorId: "codex" });
  assert.equal(mergeDir.cleanedText, "完了したのでベースブランチへの統合を申請します。");

  // Non-Conductor cannot trigger [[merge]].
  const nonCondMerge = parseWorkflowDirectives({
    text: "[[merge]]",
    senderAgentId: "codex",
    participants: parts,
    roles,
    currentReviews: okDir.nextReviews,
  });
  assert.equal(nonCondMerge.mergeRequest, null);
});

test("[[decision]] triggers forced interrupts and gate bypass for all other participants", () => {
  const parts = ["claude-code", "codex", "antigravity"];
  const roles = { "claude-code": "Conductor", codex: "Executor", antigravity: "Reviewer" };

  const decDir = parseWorkflowDirectives({
    text: "@codex @antigravity 設計AとBのどちらにするかオーナー判断が必要です。[[Decision]]",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
  });
  assert.equal(decDir.isDecision, true);
  assert.equal(decDir.cleanedText, "@codex @antigravity 設計AとBのどちらにするかオーナー判断が必要です。");

  const plan = resolveAgentFanoutPlan({
    senderAgentId: "claude-code",
    participants: parts,
    roles,
    mentioned: ["codex", "antigravity"],
    directives: decDir,
    nameOf,
  });
  assert.deepEqual(plan.targets, ["codex", "antigravity"]);
  assert.deepEqual(plan.bypassGateFor, ["codex", "antigravity"]);
  assert.deepEqual(plan.interruptAgents, ["codex", "antigravity"]);
  assert.match(plan.workflowNote ?? "", /割り込み・要判断/);
  assert.equal(plan.systemNotes.length, 1);

  // Code fence containing [[decision]] does not trigger interrupt.
  const fenced = parseWorkflowDirectives({
    text: "例:\n```text\n[[decision]]\n```",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
  });
  assert.equal(fenced.isDecision, false);
});

test("Conductor [[pin:...]] directives extract decisions and strip tags", () => {
  const parts = ["claude-code", "codex", "antigravity"];
  const roles = { "claude-code": "Conductor", codex: "Executor", antigravity: "Reviewer" };

  const res = parseWorkflowDirectives({
    text: "方針を確定します。[[pin: 認証は JWT 方式を採用]]\n進めてください。",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
  });
  assert.deepEqual(res.pinnedDecisions, ["認証は JWT 方式を採用"]);
  assert.equal(res.cleanedText, "方針を確定します。\n進めてください。");

  // Non-Conductor cannot pin decisions.
  const execPin = parseWorkflowDirectives({
    text: "[[pin: 勝手な決定]]",
    senderAgentId: "codex",
    participants: parts,
    roles,
  });
  assert.deepEqual(execPin.pinnedDecisions, []);
});

test("Conductor [[reset:...]] directives resolve single and all targets and ignore non-Conductors", () => {
  const parts = ["claude-code", "codex", "antigravity"];
  const roles = { "claude-code": "Conductor", codex: "Executor", antigravity: "Reviewer" };

  const single = parseWorkflowDirectives({
    text: "次のフェーズへ移ります。[[reset:@codex]]",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
  });
  assert.deepEqual(single.resetTargets, ["codex"]);
  assert.equal(single.cleanedText, "次のフェーズへ移ります。");

  const all = parseWorkflowDirectives({
    text: "全員コンテキストを整理します。[[reset:all]]",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
  });
  assert.deepEqual(all.resetTargets, ["codex", "antigravity"]);

  // Self or non-participant is ignored, and non-Conductor cannot trigger reset.
  const selfTry = parseWorkflowDirectives({
    text: "[[reset:@claude-code]] [[reset:@unknown]]",
    senderAgentId: "claude-code",
    participants: parts,
    roles,
  });
  assert.deepEqual(selfTry.resetTargets, []);

  const execTry = parseWorkflowDirectives({
    text: "[[reset:all]]",
    senderAgentId: "codex",
    participants: parts,
    roles,
  });
  assert.deepEqual(execTry.resetTargets, []);
});

test("Observer memory curation directives (pin, mem-update, unpin, summary) and [[recall:...]] routing", () => {
  const parts = ["claude-code", "codex", "antigravity", "librarian"];
  const roles = {
    "claude-code": "Conductor",
    codex: "Executor",
    antigravity: "Reviewer",
    librarian: "Observer",
  };
  const extNameOf = (id) => (id === "librarian" ? "司書" : nameOf(id));

  // Observer can silently emit structured memory directives with empty cleaned text.
  const obsDir = parseWorkflowDirectives({
    text: "[[pin:認証は OAuth2 + PKCE を採用]]\n[[mem-update:2=タイムアウトを 60 秒へ変更]]\n[[unpin:1]]\n[[summary:認証設計が確定し実装中]]",
    senderAgentId: "librarian",
    participants: parts,
    roles,
  });
  assert.equal(obsDir.hasMemoryOps, true);
  assert.equal(obsDir.cleanedText, "");
  assert.deepEqual(obsDir.pinnedDecisions, ["認証は OAuth2 + PKCE を採用"]);
  assert.deepEqual(obsDir.memoryUpdates, [{ index: 1, text: "タイムアウトを 60 秒へ変更" }]);
  assert.deepEqual(obsDir.unpinnedIndices, [0]);
  assert.equal(obsDir.threadSummary, "認証設計が確定し実装中");

  // Executor cannot mutate memory directly.
  const execMem = parseWorkflowDirectives({
    text: "[[pin:勝手な記録]] [[unpin:1]] [[mem-update:1=改ざん]] [[summary:上書き]]",
    senderAgentId: "codex",
    participants: parts,
    roles,
  });
  assert.equal(execMem.hasMemoryOps, false);
  assert.deepEqual(execMem.pinnedDecisions, []);
  assert.deepEqual(execMem.memoryUpdates, []);
  assert.deepEqual(execMem.unpinnedIndices, []);
  assert.equal(execMem.threadSummary, undefined);

  // Any participant can issue [[recall:...]] to trigger mandatory gate-bypassed notification to Observer.
  const recallDir = parseWorkflowDirectives({
    text: "@[[user]] 過去の認証方針を確認します。[[recall:OAuth2 の過去決定]]",
    senderAgentId: "codex",
    participants: parts,
    roles,
  });
  assert.deepEqual(recallDir.recallQueries, ["OAuth2 の過去決定"]);
  assert.equal(recallDir.cleanedText, "@[[user]] 過去の認証方針を確認します。");

  const recallPlan = resolveAgentFanoutPlan({
    senderAgentId: "codex",
    participants: parts,
    roles,
    mentioned: [],
    directives: recallDir,
    nameOf: extNameOf,
  });
  assert.deepEqual(recallPlan.targets, ["librarian"]);
  assert.deepEqual(recallPlan.bypassGateFor, ["librarian"]);
  assert.match(recallPlan.workflowNote ?? "", /記憶検索依頼/);
  assert.match(recallPlan.workflowNote ?? "", /OAuth2 の過去決定/);
});
