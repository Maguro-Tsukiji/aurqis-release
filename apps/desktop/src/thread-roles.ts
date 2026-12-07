export const THREAD_AGENT_ROLES = ["Conductor", "Executor", "Reviewer", "Observer"] as const;
export type ThreadAgentRole = (typeof THREAD_AGENT_ROLES)[number];

export interface ThreadReviewEntry {
  executorId: string;
  sessionId?: string;
  status: "pending_review" | "fix_requested" | "approved";
  updatedAt: number;
}

/**
 * Adapter IDs eligible for the decision-adapter primary filter (notification
 * gate) in shared threads. Queue / remote-relay adapters bypass the gate.
 */
export const DECISION_GATE_ADAPTERS = new Set<string>([
  "claude-code",
  "codex",
  "antigravity",
  "openai-api",
  "gemini-api",
  "anthropic-api",
]);

export function parseThreadAgentRole(raw: unknown): ThreadAgentRole | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "conductor") return "Conductor";
  if (norm === "executor") return "Executor";
  if (norm === "reviewer") return "Reviewer";
  if (norm === "observer") return "Observer";
  return undefined;
}

export function isMultiAgentThread(
  chat: { dmAgent?: string | null },
  participants: readonly string[],
): boolean {
  return !chat.dmAgent && participants.length >= 2;
}

export function normalizeParticipantRoles(
  roles: Record<string, unknown> | undefined | null,
  participants?: readonly string[],
): Record<string, ThreadAgentRole> {
  const out: Record<string, ThreadAgentRole> = {};
  if (!roles || typeof roles !== "object") return out;
  const allow = participants ? new Set(participants) : null;
  for (const [id, value] of Object.entries(roles)) {
    if (allow && !allow.has(id)) continue;
    const parsed = parseThreadAgentRole(value);
    if (parsed) out[id] = parsed;
  }
  return out;
}

export function getMissingRoleAgents(
  participants: readonly string[],
  roles?: Record<string, ThreadAgentRole> | null,
): string[] {
  if (participants.length < 2) return [];
  const norm = normalizeParticipantRoles(roles, participants);
  return participants.filter((id) => !norm[id]);
}

export function areAllParticipantRolesAssigned(
  participants: readonly string[],
  roles?: Record<string, ThreadAgentRole> | null,
): boolean {
  return participants.length >= 2 && getMissingRoleAgents(participants, roles).length === 0;
}

export function formatParticipantRolesList(
  participants: readonly string[],
  roles: Record<string, ThreadAgentRole> | undefined | null,
  nameOf: (id: string) => string,
): string {
  const norm = normalizeParticipantRoles(roles, participants);
  return participants
    .map((id) => `${nameOf(id)}（@${id}）: ${norm[id] ?? "未決定"}`)
    .join("、");
}

/**
 * Resolve delivery targets for a user post or reply in a thread.
 * - DM threads always target `dmAgent`.
 * - A reply targeting a participating agent (`replyToAgentId`) casts only to
 *   that agent plus any additional `@mentions` in the reply body.
 * - Normal posts (or replies to the user's own message) target explicit
 *   `@mentions` when present, otherwise broadcast to all participants.
 */
export function resolveReplyTargets(opts: {
  dmAgent?: string | null;
  participants: readonly string[];
  mentioned: readonly string[];
  replyToAgentId?: string | null;
}): string[] {
  if (opts.dmAgent) return [opts.dmAgent];
  const allowed = new Set(opts.participants);
  const out: string[] = [];
  const add = (id: string) => {
    if (allowed.has(id) && !out.includes(id)) out.push(id);
  };
  if (opts.replyToAgentId && allowed.has(opts.replyToAgentId)) {
    add(opts.replyToAgentId);
    for (const id of opts.mentioned) add(id);
    return out;
  }
  for (const id of opts.mentioned) add(id);
  if (out.length > 0) return out;
  return [...opts.participants];
}

/**
 * Strip fenced code blocks and inline code spans so directives / markers
 * quoted inside code examples do not trigger workflow routing.
 */
function stripCodeRegions(text: string): string {
  let fence = "";
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    if (fence) {
      const trimmed = line.trimEnd();
      if (trimmed.length >= fence.length && [...trimmed].every((ch) => ch === fence[0])) {
        fence = "";
      }
      continue;
    }
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (open) {
      fence = open[1];
      continue;
    }
    // Strip inline code spans (`...`) on non-fenced lines.
    kept.push(line.replace(/`[^`\n]*`/g, ""));
  }
  return kept.join("\n");
}

function replaceOutsideCodeFences(
  text: string,
  replacer: (line: string) => string,
): string {
  let fence = "";
  return text
    .split("\n")
    .map((line) => {
      if (fence) {
        const trimmed = line.trimEnd();
        if (trimmed.length >= fence.length && [...trimmed].every((ch) => ch === fence[0])) {
          fence = "";
        }
        return line;
      }
      const open = /^\s*(`{3,}|~{3,})/.exec(line);
      if (open) {
        fence = open[1];
        return line;
      }
      return replacer(line);
    })
    .join("\n");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Detect whether an agent message explicitly addresses the owner via
 * `@[[user]]` outside code blocks, signaling a user-only reply unless other
 * agents are also explicitly @mentioned or required by workflow rules.
 */
export function hasUserOnlyMention(text: string, userMarker = "[[user]]"): boolean {
  const prose = stripCodeRegions(text);
  const re = new RegExp(`@${escapeRegExp(userMarker)}`, "i");
  return re.test(prose);
}

const DECISION_TAG_RE = /\[\[\s*decision\s*\]\]/gi;
const TASK_DONE_TAG_RE = /\[\[\s*task[-_ ]?done\s*\]\]/gi;
const REVIEW_FIX_TAG_RE = /\[\[\s*review[-_ ]?fix(?:\s*:\s*@?([A-Za-z0-9._-]+))?\s*\]\]/gi;
const REVIEW_OK_TAG_RE = /\[\[\s*review[-_ ]?ok(?:\s*:\s*@?([A-Za-z0-9._-]+))?\s*\]\]/gi;
const MERGE_TAG_RE = /\[\[\s*merge(?:\s*:\s*@?([A-Za-z0-9._-]+))?\s*\]\]/gi;
const PIN_TAG_RE = /\[\[\s*pin\s*:\s*([^\]]+?)\s*\]\]/gi;
const UNPIN_TAG_RE = /\[\[\s*unpin\s*:\s*#?(\d+)\s*\]\]/gi;
const MEM_UPDATE_TAG_RE = /\[\[\s*mem[-_ ]?update\s*:\s*#?(\d+)\s*=\s*([^\]]+?)\s*\]\]/gi;
const SUMMARY_TAG_RE = /\[\[\s*summary\s*:\s*([^\]]+?)\s*\]\]/gi;
const RECALL_TAG_RE = /\[\[\s*recall\s*:\s*([^\]]+?)\s*\]\]/gi;
const RESET_TAG_RE = /\[\[\s*reset\s*:\s*@?([A-Za-z0-9._-]+)\s*\]\]/gi;

export interface WorkflowDirectiveResult {
  cleanedText: string;
  userOnlyMention: boolean;
  isDecision: boolean;
  taskDone: boolean;
  reviewFix: { executorId?: string } | null;
  reviewOk: { executorId?: string } | null;
  mergeRequest: { executorId?: string } | null;
  pinnedDecisions: string[];
  memoryUpdates: Array<{ index: number; text: string }>;
  unpinnedIndices: number[];
  threadSummary?: string;
  recallQueries: string[];
  hasMemoryOps: boolean;
  resetTargets: string[];
  nextReviews: ThreadReviewEntry[];
}

function resolveTargetExecutor(opts: {
  explicitId?: string;
  participants: readonly string[];
  roles: Record<string, ThreadAgentRole>;
  reviews: readonly ThreadReviewEntry[];
  preferStatus?: ThreadReviewEntry["status"];
  replyToAgentId?: string | null;
}): string | undefined {
  const allowed = new Set(opts.participants);
  if (opts.explicitId && allowed.has(opts.explicitId)) return opts.explicitId;

  const validReviews = opts.reviews
    .filter((r) => allowed.has(r.executorId))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  if (opts.preferStatus) {
    const preferred = validReviews.find((r) => r.status === opts.preferStatus);
    if (preferred) return preferred.executorId;
  }
  if (validReviews.length > 0) return validReviews[0].executorId;

  if (opts.replyToAgentId && allowed.has(opts.replyToAgentId) && opts.roles[opts.replyToAgentId] === "Executor") {
    return opts.replyToAgentId;
  }
  const executors = opts.participants.filter((id) => opts.roles[id] === "Executor");
  if (executors.length === 1) return executors[0];
  return undefined;
}

function upsertReviewEntry(
  reviews: readonly ThreadReviewEntry[],
  entry: ThreadReviewEntry,
): ThreadReviewEntry[] {
  const next = reviews.filter((r) => r.executorId !== entry.executorId);
  next.push(entry);
  return next;
}

/**
 * Parse workflow directives (`[[decision]]`, `[[task-done]]`,
 * `[[review-fix]]`, `[[review-ok]]`, `[[merge]]`) and `@[[user]]` from a
 * completed agent reply, updating the per-thread review tracker.
 */
export function parseWorkflowDirectives(opts: {
  text: string;
  senderAgentId: string;
  senderSessionId?: string;
  participants: readonly string[];
  roles?: Record<string, ThreadAgentRole> | null;
  currentReviews?: readonly ThreadReviewEntry[];
  replyToAgentId?: string | null;
  userMarker?: string;
  now?: number;
}): WorkflowDirectiveResult {
  const now = opts.now ?? Date.now();
  const userMarker = opts.userMarker ?? "[[user]]";
  const roles = normalizeParticipantRoles(opts.roles, opts.participants);
  const senderRole = roles[opts.senderAgentId];
  const multi = opts.participants.length >= 2;
  const prose = stripCodeRegions(opts.text);

  const userOnlyMention = hasUserOnlyMention(opts.text, userMarker);
  const isDecision = DECISION_TAG_RE.test(prose);
  DECISION_TAG_RE.lastIndex = 0;

  let taskDone = false;
  let reviewFix: { executorId?: string } | null = null;
  let reviewOk: { executorId?: string } | null = null;
  let mergeRequest: { executorId?: string } | null = null;
  const pinnedDecisions: string[] = [];
  const memoryUpdates: Array<{ index: number; text: string }> = [];
  const unpinnedIndices: number[] = [];
  let threadSummary: string | undefined;
  const recallQueries: string[] = [];
  const resetTargets: string[] = [];
  let nextReviews: ThreadReviewEntry[] = [...(opts.currentReviews ?? [])];

  if (multi) {
    RECALL_TAG_RE.lastIndex = 0;
    for (const m of prose.matchAll(RECALL_TAG_RE)) {
      const q = m[1]?.replace(/\s+/g, " ").trim();
      if (q) recallQueries.push(q);
    }
  }

  if (multi && senderRole === "Executor") {
    if (TASK_DONE_TAG_RE.test(prose)) {
      taskDone = true;
      nextReviews = upsertReviewEntry(nextReviews, {
        executorId: opts.senderAgentId,
        sessionId: opts.senderSessionId,
        status: "pending_review",
        updatedAt: now,
      });
    }
    TASK_DONE_TAG_RE.lastIndex = 0;
  }

  if (multi && senderRole === "Reviewer") {
    REVIEW_FIX_TAG_RE.lastIndex = 0;
    const fixMatch = REVIEW_FIX_TAG_RE.exec(prose);
    if (fixMatch) {
      const executorId = resolveTargetExecutor({
        explicitId: fixMatch[1]?.trim(),
        participants: opts.participants,
        roles,
        reviews: nextReviews,
        preferStatus: "pending_review",
        replyToAgentId: opts.replyToAgentId,
      });
      reviewFix = { executorId };
      if (executorId) {
        const prev = nextReviews.find((r) => r.executorId === executorId);
        nextReviews = upsertReviewEntry(nextReviews, {
          executorId,
          sessionId: prev?.sessionId,
          status: "fix_requested",
          updatedAt: now,
        });
      }
    }

    REVIEW_OK_TAG_RE.lastIndex = 0;
    const okMatch = REVIEW_OK_TAG_RE.exec(prose);
    if (okMatch) {
      const executorId = resolveTargetExecutor({
        explicitId: okMatch[1]?.trim(),
        participants: opts.participants,
        roles,
        reviews: nextReviews,
        preferStatus: "pending_review",
        replyToAgentId: opts.replyToAgentId,
      });
      reviewOk = { executorId };
      if (executorId) {
        const prev = nextReviews.find((r) => r.executorId === executorId);
        nextReviews = upsertReviewEntry(nextReviews, {
          executorId,
          sessionId: prev?.sessionId,
          status: "approved",
          updatedAt: now,
        });
      }
    }
  }

  if (multi && senderRole === "Conductor") {
    MERGE_TAG_RE.lastIndex = 0;
    const mergeMatch = MERGE_TAG_RE.exec(prose);
    if (mergeMatch) {
      const executorId = resolveTargetExecutor({
        explicitId: mergeMatch[1]?.trim(),
        participants: opts.participants,
        roles,
        reviews: nextReviews,
        preferStatus: "approved",
        replyToAgentId: opts.replyToAgentId,
      });
      mergeRequest = { executorId };
    }
    PIN_TAG_RE.lastIndex = 0;
    for (const m of prose.matchAll(PIN_TAG_RE)) {
      const item = m[1]?.replace(/\s+/g, " ").trim();
      if (item) pinnedDecisions.push(item);
    }
    RESET_TAG_RE.lastIndex = 0;
    const otherSet = new Set(opts.participants.filter((id) => id !== opts.senderAgentId));
    for (const m of prose.matchAll(RESET_TAG_RE)) {
      const rawTarget = m[1]?.trim();
      if (!rawTarget) continue;
      if (rawTarget.toLowerCase() === "all") {
        for (const id of otherSet) {
          if (!resetTargets.includes(id)) resetTargets.push(id);
        }
      } else if (otherSet.has(rawTarget) && !resetTargets.includes(rawTarget)) {
        resetTargets.push(rawTarget);
      }
    }
  }

  if (multi && (senderRole === "Conductor" || senderRole === "Observer")) {
    if (senderRole === "Observer") {
      PIN_TAG_RE.lastIndex = 0;
      for (const m of prose.matchAll(PIN_TAG_RE)) {
        const item = m[1]?.replace(/\s+/g, " ").trim();
        if (item) pinnedDecisions.push(item);
      }
    }
    MEM_UPDATE_TAG_RE.lastIndex = 0;
    for (const m of prose.matchAll(MEM_UPDATE_TAG_RE)) {
      const oneBased = Number.parseInt(m[1] ?? "", 10);
      const item = m[2]?.replace(/\s+/g, " ").trim();
      if (Number.isSafeInteger(oneBased) && oneBased >= 1 && item) {
        memoryUpdates.push({ index: oneBased - 1, text: item });
      }
    }
    UNPIN_TAG_RE.lastIndex = 0;
    for (const m of prose.matchAll(UNPIN_TAG_RE)) {
      const oneBased = Number.parseInt(m[1] ?? "", 10);
      if (Number.isSafeInteger(oneBased) && oneBased >= 1) {
        unpinnedIndices.push(oneBased - 1);
      }
    }
    SUMMARY_TAG_RE.lastIndex = 0;
    for (const m of prose.matchAll(SUMMARY_TAG_RE)) {
      const summary = m[1]?.replace(/\s+/g, " ").trim();
      if (summary) threadSummary = summary;
    }
  }

  const hasMemoryOps =
    pinnedDecisions.length > 0 ||
    memoryUpdates.length > 0 ||
    unpinnedIndices.length > 0 ||
    !!threadSummary;

  const hadControlTag =
    isDecision ||
    taskDone ||
    !!reviewFix ||
    !!reviewOk ||
    !!mergeRequest ||
    hasMemoryOps ||
    recallQueries.length > 0 ||
    resetTargets.length > 0;
  let cleanedText = opts.text;
  if (hadControlTag) {
    cleanedText = replaceOutsideCodeFences(opts.text, (line) => {
      let out = line;
      if (isDecision) out = out.replace(DECISION_TAG_RE, "");
      if (taskDone) out = out.replace(TASK_DONE_TAG_RE, "");
      if (reviewFix) out = out.replace(REVIEW_FIX_TAG_RE, "");
      if (reviewOk) out = out.replace(REVIEW_OK_TAG_RE, "");
      if (mergeRequest) out = out.replace(MERGE_TAG_RE, "");
      if (pinnedDecisions.length > 0) out = out.replace(PIN_TAG_RE, "");
      if (memoryUpdates.length > 0) out = out.replace(MEM_UPDATE_TAG_RE, "");
      if (unpinnedIndices.length > 0) out = out.replace(UNPIN_TAG_RE, "");
      if (threadSummary) out = out.replace(SUMMARY_TAG_RE, "");
      if (recallQueries.length > 0) out = out.replace(RECALL_TAG_RE, "");
      if (resetTargets.length > 0) out = out.replace(RESET_TAG_RE, "");
      return out;
    })
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  return {
    cleanedText,
    userOnlyMention,
    isDecision,
    taskDone,
    reviewFix,
    reviewOk,
    mergeRequest,
    pinnedDecisions,
    memoryUpdates,
    unpinnedIndices,
    ...(threadSummary ? { threadSummary } : {}),
    recallQueries,
    hasMemoryOps,
    resetTargets,
    nextReviews,
  };
}

export interface AgentFanoutPlan {
  targets: string[];
  bypassGateFor: string[];
  interruptAgents: string[];
  workflowNote?: string;
  systemNotes: string[];
}

/**
 * Compute fan-out targets, decision-gate bypasses, and forced interrupts for
 * a completed agent post in a shared thread.
 */
export function resolveAgentFanoutPlan(opts: {
  senderAgentId: string;
  participants: readonly string[];
  roles?: Record<string, ThreadAgentRole> | null;
  mentioned: readonly string[];
  directives: WorkflowDirectiveResult;
  nameOf: (id: string) => string;
  userMarker?: string;
}): AgentFanoutPlan {
  const userMarker = opts.userMarker ?? "[[user]]";
  const roles = normalizeParticipantRoles(opts.roles, opts.participants);
  const others = opts.participants.filter((id) => id !== opts.senderAgentId);
  const otherSet = new Set(others);
  const mentionedOthers = opts.mentioned.filter((id) => otherSet.has(id));
  const conductors = others.filter((id) => roles[id] === "Conductor");
  const reviewers = others.filter((id) => roles[id] === "Reviewer");
  const observers = others.filter((id) => roles[id] === "Observer");

  const forced = new Set<string>();
  const notes: string[] = [];
  const systemNotes: string[] = [];
  const senderLabel = `${opts.nameOf(opts.senderAgentId)}（@${opts.senderAgentId}）`;

  if (opts.directives.taskDone) {
    for (const id of [...conductors, ...reviewers]) forced.add(id);
    notes.push(
      `【タスク完了通知】Executor ${senderLabel} がタスクを完了しました。` +
      `Reviewer は ${senderLabel} の作業内容をレビューし、修正が必要なら [[review-fix:@${opts.senderAgentId}]]、` +
      `問題なければ [[review-ok:@${opts.senderAgentId}]] を付けて報告してください。Conductor も進捗を確認してください。`,
    );
  }

  if (opts.directives.reviewFix) {
    const execId = opts.directives.reviewFix.executorId;
    if (execId && otherSet.has(execId)) forced.add(execId);
    for (const id of conductors) forced.add(id);
    const execLabel = execId ? `${opts.nameOf(execId)}（@${execId}）` : "担当 Executor";
    notes.push(
      `【レビュー修正依頼】Reviewer ${senderLabel} が ${execLabel} へ修正を依頼しました。` +
      `${execLabel} は指摘事項を修正し、完了したら再度 [[task-done]] を付けて報告してください。Conductor への修正依頼発注報告も兼ねています。`,
    );
  }

  if (opts.directives.reviewOk) {
    for (const id of [...conductors, ...observers]) forced.add(id);
    const execId = opts.directives.reviewOk.executorId;
    const execLabel = execId ? `${opts.nameOf(execId)}（@${execId}）` : "担当 Executor";
    const mergeHint = execId ? `[[merge:@${execId}]]` : "[[merge]]";
    notes.push(
      `【レビューOK】Reviewer ${senderLabel} が ${execLabel} のタスクを承認しました。` +
      `Conductor は確認のうえ、完了してベースブランチへ統合する際は ${mergeHint} を付けてオーナー（${userMarker}）へ報告してください。`,
    );
  }

  if (opts.directives.recallQueries.length > 0 && observers.length > 0) {
    for (const id of observers) forced.add(id);
    const queryList = opts.directives.recallQueries.join(" / ");
    notes.push(
      `【記憶検索依頼 [[recall]]】${senderLabel} が司書（Observer）へ関連記憶の検索を依頼しました（クエリ: ${queryList}）。` +
      `Observer はスレッド要約・確定事項メモ・必要に応じて全文トランスクリプトを確認し、該当する過去の決定・経緯・注意点を簡潔に回答してください。`,
    );
  }

  if (opts.directives.isDecision) {
    for (const id of others) forced.add(id);
    notes.unshift(
      `【割り込み・要判断 [[decision]]】${senderLabel} がオーナー（${userMarker}）の判断を求める論点を提起しました。` +
      `重複作業を避けるため現在のターンに割り込んで通知しています。思考中だった内容に加えてこの論点についても検討し、必要があれば観点を出しつつ、オーナー（${userMarker}）の決定を待ってください（勝手な実装着手や重複作業は控えてください）。`,
    );
    systemNotes.push(
      `【要決定】${opts.nameOf(opts.senderAgentId)} がオーナーの判断を求めています（他の参加エージェントへ割り込みを通知しました）`,
    );
  }

  let targets: string[];
  if (opts.directives.isDecision) {
    targets = [...others];
  } else if (opts.directives.userOnlyMention) {
    const picked: string[] = [];
    for (const id of [...forced, ...mentionedOthers]) {
      if (otherSet.has(id) && !picked.includes(id)) picked.push(id);
    }
    targets = picked;
  } else {
    targets = [...others];
  }

  const bypassGateFor = [...forced].filter((id) => targets.includes(id));
  const interruptAgents = opts.directives.isDecision ? [...others] : [];

  return {
    targets,
    bypassGateFor,
    interruptAgents,
    workflowNote: notes.length > 0 ? notes.join("\n") : undefined,
    systemNotes,
  };
}

export function formatReviewStatusSummary(
  participants: readonly string[],
  reviews: readonly ThreadReviewEntry[] | undefined,
  nameOf: (id: string) => string,
): string {
  if (!reviews || reviews.length === 0) return "";
  const allowed = new Set(participants);
  const items = reviews
    .filter((r) => allowed.has(r.executorId))
    .map((r) => {
      const statusLabel =
        r.status === "pending_review"
          ? "レビュー待ち"
          : r.status === "fix_requested"
            ? "修正依頼中"
            : "レビューOK（統合待ち）";
      return `${nameOf(r.executorId)}（@${r.executorId}）: ${statusLabel}`;
    });
  if (items.length === 0) return "";
  return `\n[レビュー状況] ${items.join("、")}`;
}

export function buildMultiAgentRoleGuidance(
  participants: readonly string[],
  roles: Record<string, ThreadAgentRole> | undefined | null,
  nameOf: (id: string) => string,
  userMarker: string,
  autoMergeToMain = false,
): string {
  if (participants.length < 2) {
    return `開発作業（ファイル編集・コマンド実行）は、オーナーである${userMarker}から明示的に依頼されたとき、または自分が担当すべき依頼だと判断したときに始めてください。着手するときは、最初に一言その旨を宣言してください。`;
  }
  const roleSummary = formatParticipantRolesList(participants, roles, nameOf);
  const missing = getMissingRoleAgents(participants, roles);
  const mergeRule = autoMergeToMain
    ? `自動マージ設定が ON のため、Conductor が [[merge:@対象ExecutorのID]]（対象が1名なら [[merge]] 可）を付けて完了報告すると、ホストが検証通過後に作業ツリーをベースブランチへ自動統合して片付けます。`
    : `完了して作業ツリーをベースブランチへ統合する際は、Conductor が [[merge:@対象ExecutorのID]]（対象が1名なら [[merge]] 可）を付けてオーナー（${userMarker}）へ統合の許可を求めてください。`;
  const workflowRules =
    `【連携タグのルール】` +
    `オーナー（${userMarker}）のみに返信し他エージェントへ通知したくないときだけ @${userMarker} を明示してください。` +
    `Executor はタスク完了時に [[task-done]] を付けて報告してください（ホストが Conductor と Reviewer に必ず通知します）。` +
    `Reviewer はどの Executor のタスクかを把握し、修正依頼時は [[review-fix:@ExecutorのID]]（1件なら [[review-fix]] 可）で元の Executor と Conductor に通知し、OK 判定時は [[review-ok:@ExecutorのID]]（同上）で Conductor に通知してください。` +
    `${mergeRule}` +
    `重要な方針が決まったとき、Conductor または Observer は [[pin:決定事項の要約]] で確定事項メモへ追記でき、既存項目の上書きは [[mem-update:番号=新しい内容]]、不要・陳腐化した項目の忘却は [[unpin:番号]]、現在地のローリング要約は [[summary:要約]] で更新できます。` +
    `過去の決定や経緯を調べたいときは、どのメンバーでも [[recall:検索したい内容]] で Observer（司書）へ意味検索を依頼できます。` +
    `タスクの区切りでコンテキストを整理したいとき、Conductor は [[reset:@相手のID]] または [[reset:all]] で他エージェントのセッションをリセットできます（確定事項メモと司書要約は次回セッションに引き継がれます）。` +
    `議論の中でオーナー（${userMarker}）の判断・決定が必要な場合は、参加者全員にメンションしつつ [[decision]] を付けて決定を待ってください（ホストが他エージェントへ強制割り込み通知し、思考中の内容に加えて検討しつつ重複作業を防ぎます）。`;
  const roleDefs =
    `この複数エージェントスレッドでは、各参加エージェントに Role（Conductor / Executor / Reviewer / Observer の4タイプ）を割り当てます。` +
    `Conductor は進行・方針決定と他の参加エージェントの Role 設定・最終統合を担当し、Executor は実装・開発作業、Reviewer はレビュー・検証を担当します。` +
    `Observer（司書）はコード編集やコマンド実行を行わず、会話から確定事項・仕様変更を自動抽出して [[pin:...]] / [[mem-update:番号=...]] / [[unpin:番号]] / [[summary:...]] でスレッドのメモリを最新に保ちます。Observer は通常チャット本文を書かずにメモリタグのみ（または [[no-reply]]）でサイレント更新し、[[recall:...]] や @メンションで記憶検索を求められたとき・過去の決定との矛盾を見つけたときだけ簡潔に発言してください。` +
    `現在の Role 割り当て: ${roleSummary}。` +
    `Conductor は返信文の中に [[role:@相手のID=Conductor|Executor|Reviewer|Observer]]（複数可）と書くことで、他の参加エージェントの Role を設定・変更できます（Conductor 以外が書いても適用されません）。` +
    workflowRules;
  if (missing.length > 0) {
    const missingNames = missing.map((id) => `${nameOf(id)}（@${id}）`).join("、");
    return (
      `${roleDefs}` +
      `【重要：Role 決定前の開発着手禁止】まだ Role が未決定のエージェントがいます（未決定: ${missingNames}）。` +
      `すべての参加エージェントの Role が決定するまでは、開発作業（ファイル編集・コマンド実行）には着手しないでください。` +
      `まずはスレッド上で Role 分担を相談・提案し、オーナー（${userMarker}）または Conductor によって全員の Role が決定されてから開発に着手してください。`
    );
  }
  return (
    `${roleDefs}` +
    `全員の Role が決定しています。自分の Role に沿って協力して進めてください。` +
    `なお、Role は主に実作業（指揮・実装・レビュー）の担当区分であり、相談・設計議論・意見出し・雑談などの会話自体には Role に関係なく積極的に参加して構いません。` +
    `開発作業（ファイル編集・コマンド実行）は、オーナーである${userMarker}から明示的に依頼されたとき、または自分の Role として担当すべき依頼だと判断したときに始めてください。着手するときは、最初に一言その旨を宣言してください。`
  );
}

export function buildNotifyRoleSummary(
  participants: readonly string[],
  roles: Record<string, ThreadAgentRole> | undefined | null,
  nameOf: (id: string) => string,
  userMarker: string,
  reviews?: readonly ThreadReviewEntry[],
  autoMergeToMain = false,
): string {
  if (participants.length < 2) return "";
  const roleSummary = formatParticipantRolesList(participants, roles, nameOf);
  const reviewSummary = formatReviewStatusSummary(participants, reviews, nameOf);
  const missing = getMissingRoleAgents(participants, roles);
  const mergeHint = autoMergeToMain
    ? "Conductor: 統合実行は [[merge:@ExecutorID]]（自動マージON）"
    : "Conductor: 統合許可依頼は [[merge:@ExecutorID]]";
  const tagReminder = `\n[連携タグ] オーナーのみ宛: @${userMarker} / Executor完了: [[task-done]] / Reviewer修正: [[review-fix:@ExecutorID]] / Reviewer承認: [[review-ok:@ExecutorID]] / ${mergeHint} / 司書メモリ: [[pin:...]] [[mem-update:番号=...]] [[unpin:番号]] [[summary:...]] / 記憶検索: [[recall:質問]] / オーナー判断待ち(強制割込): [[decision]]`;
  if (missing.length > 0) {
    const missingNames = missing.map((id) => `${nameOf(id)}（@${id}）`).join("、");
    return (
      `\n\n[Role状況] ${roleSummary}${reviewSummary}` +
      `\n【重要】Role が未決定のエージェントがいます（未決定: ${missingNames}）。全員の Role（Conductor / Executor / Reviewer / Observer）が決定するまでは開発作業（ファイル編集・コマンド実行）に着手しないでください。オーナー（${userMarker}）または Conductor と Role を決定してください（Conductor は [[role:@相手のID=Conductor|Executor|Reviewer|Observer]] で他のエージェントの Role を設定できます）。${tagReminder}`
    );
  }
  return (
    `\n\n[Role状況] ${roleSummary}${reviewSummary}` +
    `\n自分の Role に沿って対応してください（Role は実作業の担当区分であり、議論・相談・意見出しなどの会話には Role に関係なく参加して構いません。Observer は原則メモリタグのみでサイレント整理し [[recall:...]] や矛盾検知時のみ簡潔に発言してください。Conductor は [[role:@相手のID=Conductor|Executor|Reviewer|Observer]] で他のエージェントの Role を変更できます）。${tagReminder}`
  );
}

const ROLE_DIRECTIVE_RE = /\[\[\s*role\s*:\s*@?([A-Za-z0-9._-]+)\s*=\s*([A-Za-z]+)\s*\]\]/gi;

export interface RoleDirectiveResult {
  cleanedText: string;
  nextRoles: Record<string, ThreadAgentRole>;
  changes: Array<{ agentId: string; role: ThreadAgentRole }>;
  hadDirective: boolean;
}

/**
 * Parse `[[role:@agentId=Conductor|Executor|Reviewer]]` directives from a
 * completed agent reply. Only a participant whose current role is `Conductor`
 * may assign roles, and only to OTHER participants in the same multi-agent
 * thread.
 */
export function applyConductorRoleDirectives(opts: {
  text: string;
  senderAgentId: string;
  participants: readonly string[];
  currentRoles?: Record<string, ThreadAgentRole> | null;
}): RoleDirectiveResult {
  const current = normalizeParticipantRoles(opts.currentRoles, opts.participants);
  const nextRoles: Record<string, ThreadAgentRole> = { ...current };
  const changes: Array<{ agentId: string; role: ThreadAgentRole }> = [];

  if (opts.participants.length < 2 || current[opts.senderAgentId] !== "Conductor") {
    return {
      cleanedText: opts.text,
      nextRoles: current,
      changes,
      hadDirective: false,
    };
  }

  const participantSet = new Set(opts.participants);
  let hadDirective = false;
  const stripped = opts.text.replace(ROLE_DIRECTIVE_RE, (whole, rawId: string, rawRole: string) => {
    const targetId = rawId.trim();
    const role = parseThreadAgentRole(rawRole);
    if (!role || !participantSet.has(targetId) || targetId === opts.senderAgentId) {
      return whole;
    }
    hadDirective = true;
    if (nextRoles[targetId] !== role) {
      nextRoles[targetId] = role;
      const existing = changes.findIndex((c) => c.agentId === targetId);
      if (existing >= 0) changes[existing] = { agentId: targetId, role };
      else changes.push({ agentId: targetId, role });
    }
    return "";
  });

  if (!hadDirective) {
    return {
      cleanedText: opts.text,
      nextRoles: current,
      changes,
      hadDirective: false,
    };
  }

  const cleanedText = stripped
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    cleanedText,
    nextRoles,
    changes,
    hadDirective: true,
  };
}
