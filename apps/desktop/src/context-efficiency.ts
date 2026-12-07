import type { DeliveryCursor } from "./delivery-cursor";
import type { FileChange } from "./types";
import type { ThreadAgentRole, ThreadReviewEntry } from "./thread-roles";

export interface DigestMsgLike {
  id: string;
  chatId: string;
  kind: string;
  text: string;
  ts: number;
  streaming?: boolean;
  agentId?: string;
}

export interface WorktreeStatusLike {
  hasWorktree?: boolean;
  hasChanges?: boolean;
  path?: string;
  files?: string[];
  fileChanges?: FileChange[];
  shortStat?: string;
  ahead?: number;
}

/**
 * Determine whether an agent already has a live session whose cursor matches
 * the current `sessionId`, allowing delta (unread-only) delivery instead of
 * resending the full recent-10 digest every turn.
 */
export function canUseDeltaDelivery(
  cursor: DeliveryCursor | undefined,
  currentSessionId: string | undefined,
): boolean {
  if (!currentSessionId || !cursor) return false;
  if (cursor.sessionId !== currentSessionId) return false;
  return Boolean(cursor.lastDeliveredMsgId || cursor.lastDeliveredTs !== undefined);
}

/**
 * Select only unread messages delivered after `cursor` for `recipientAgentId`,
 * excluding the recipient's own posts (already present in its session history).
 * Falls back safely to `extra` if boundary conditions yield an empty slice.
 */
export function selectDeltaMessages<T extends DigestMsgLike>(opts: {
  messages: readonly T[];
  cursor: DeliveryCursor;
  recipientAgentId: string;
  extra?: T;
}): T[] {
  const { messages, cursor, recipientAgentId, extra } = opts;
  let unread: T[];
  const anchorIdx = cursor.lastDeliveredMsgId
    ? messages.findIndex((m) => m.id === cursor.lastDeliveredMsgId)
    : -1;

  if (anchorIdx >= 0) {
    unread = messages.slice(anchorIdx + 1);
  } else if (cursor.lastDeliveredTs !== undefined) {
    unread = messages.filter((m) => m.ts > cursor.lastDeliveredTs!);
  } else {
    unread = [...messages];
  }

  // Ensure the triggering post itself is included if it wasn't behind the cursor.
  if (extra && !unread.some((m) => m.id === extra.id)) {
    const extraIsBeforeOrAtAnchor =
      (anchorIdx >= 0 && messages.findIndex((m) => m.id === extra.id) <= anchorIdx && messages.some((m) => m.id === extra.id)) ||
      (anchorIdx < 0 && cursor.lastDeliveredTs !== undefined && extra.ts <= cursor.lastDeliveredTs);
    if (!extraIsBeforeOrAtAnchor) {
      unread = [...unread, extra];
    }
  }

  const filtered = unread.filter((m) => !(m.kind === "agent" && m.agentId === recipientAgentId));
  if (filtered.length > 0) return filtered;

  if (extra && !(extra.kind === "agent" && extra.agentId === recipientAgentId)) {
    return [extra];
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!(m.kind === "agent" && m.agentId === recipientAgentId)) return [m];
  }
  return [];
}

/**
 * Compress large fenced code blocks inside older context posts so full-digest
 * turns keep prose and point to the transcript file for verbatim code.
 */
export function compressLongCodeFences(
  text: string,
  msgId: string,
  maxLines = 15,
): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fence = "";
  let fenceHeader = "";
  let buf: string[] = [];

  for (const line of lines) {
    if (fence) {
      const trimmed = line.trimEnd();
      if (trimmed.length >= fence.length && [...trimmed].every((ch) => ch === fence[0])) {
        if (buf.length > maxLines) {
          out.push(`[コード省略: ${buf.length}行 — 全文は transcript の msg:${msgId} を参照]`);
        } else {
          out.push(fenceHeader, ...buf, line);
        }
        fence = "";
        fenceHeader = "";
        buf = [];
      } else {
        buf.push(line);
      }
      continue;
    }
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (open) {
      fence = open[1];
      fenceHeader = line;
      buf = [];
    } else {
      out.push(line);
    }
  }

  // Unclosed fence at end of text.
  if (fence) {
    if (buf.length > maxLines) {
      out.push(`[コード省略: ${buf.length}行 — 全文は transcript の msg:${msgId} を参照]`);
    } else {
      out.push(fenceHeader, ...buf);
    }
  }

  return out.join("\n");
}

/**
 * Format a post body for digest/notification delivery.
 * Latest / unread posts keep up to 3,000 chars; older historical context posts
 * compress large code blocks and cap at 600 chars with a transcript pointer.
 */
export function compressDigestBody(
  body: string,
  opts: {
    isLatest: boolean;
    msgId: string;
    maxLatestChars?: number;
    maxOlderChars?: number;
    maxOlderFenceLines?: number;
  },
): string {
  const maxLatest = opts.maxLatestChars ?? 3000;
  const maxOlder = opts.maxOlderChars ?? 600;
  const maxFenceLines = opts.maxOlderFenceLines ?? 15;

  if (opts.isLatest) {
    return body.length > maxLatest
      ? `${body.slice(0, maxLatest)}\n（…長文のため以下省略。全文が必要ならその旨を返信してください）`
      : body;
  }

  const compact = compressLongCodeFences(body, opts.msgId, maxFenceLines);
  if (compact.length <= maxOlder) return compact;
  return `${compact.slice(0, maxOlder)}\n（…過去発言のため省略。全文は transcript の msg:${opts.msgId} を参照）`;
}

/**
 * Stable signature of thread role / review / auto-merge state for a session.
 * Compact delta notifications omit the repetitive `[Role状況]` + `[連携タグ]`
 * boilerplate whenever this signature has not changed since the last send.
 */
export function buildSessionRoleSignature(opts: {
  participants: readonly string[];
  roles?: Record<string, ThreadAgentRole> | null;
  reviews?: readonly ThreadReviewEntry[];
  autoMergeToMain?: boolean;
}): string {
  const rolePart = opts.participants.map((id) => `${id}=${opts.roles?.[id] ?? ""}`).join(",");
  const reviewPart = (opts.reviews ?? [])
    .map((r) => `${r.executorId}:${r.status}:${r.sessionId ?? ""}`)
    .sort()
    .join(",");
  return `${rolePart}|${reviewPart}|autoMerge=${opts.autoMergeToMain ? "1" : "0"}`;
}

/**
 * Format worktree metadata (`worktree_status`) attached to `[[task-done]]`
 * notifications so the Reviewer can jump straight to changed files without
 * burning tool turns searching the repo.
 */
export function formatWorktreeReviewContext(opts: {
  executorLabel: string;
  status: WorktreeStatusLike | null | undefined;
  maxFiles?: number;
}): string {
  const st = opts.status;
  if (!st || !st.hasWorktree) return "";
  const lines: string[] = [`[レビュー対象 worktree（${opts.executorLabel}）]`];
  if (st.path) lines.push(`パス: ${st.path}`);
  const summaryParts: string[] = [];
  if (st.shortStat?.trim()) summaryParts.push(st.shortStat.trim());
  if (typeof st.ahead === "number" && st.ahead > 0) summaryParts.push(`ahead: ${st.ahead} commit`);
  if (summaryParts.length > 0) lines.push(`変更サマリ: ${summaryParts.join(" / ")}`);

  const maxFiles = opts.maxFiles ?? 20;
  if (st.fileChanges && st.fileChanges.length > 0) {
    lines.push("変更ファイル:");
    for (const fc of st.fileChanges.slice(0, maxFiles)) {
      const stat = fc.removed
        ? "deleted"
        : (fc.added !== null || fc.deleted !== null)
          ? `+${fc.added ?? 0} / -${fc.deleted ?? 0}`
          : "modified";
      lines.push(`- ${fc.path} (${stat})`);
    }
    if (st.fileChanges.length > maxFiles) {
      lines.push(`- …他 ${st.fileChanges.length - maxFiles} 件`);
    }
  } else if (st.files && st.files.length > 0) {
    lines.push("変更ファイル:");
    for (const f of st.files.slice(0, maxFiles)) {
      lines.push(`- ${f}`);
    }
    if (st.files.length > maxFiles) {
      lines.push(`- …他 ${st.files.length - maxFiles} 件`);
    }
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

/**
 * Append a normalized, bounded decision note to a thread's rolling decision log.
 */
export function appendDecisionLog(
  current: readonly string[] | undefined,
  rawEntry: string,
  cap = 20,
  maxEntryChars = 180,
): string[] {
  const cleaned = rawEntry.replace(/\s+/g, " ").trim();
  if (!cleaned) return [...(current ?? [])];
  const clipped = cleaned.length > maxEntryChars ? `${cleaned.slice(0, maxEntryChars)}…` : cleaned;
  const list = [...(current ?? [])];
  if (list[list.length - 1] === clipped) return list;
  list.push(clipped);
  return list.length > cap ? list.slice(-cap) : list;
}

/**
 * Render a thread's rolling decision log for injection into fresh session
 * `threadContext`, so rotated/restarted sessions inherit decisions without
 * reading the entire transcript.
 */
export function formatDecisionLogBlock(decisionLog: readonly string[] | undefined): string {
  if (!decisionLog || decisionLog.length === 0) return "";
  const lines = decisionLog.map((d, i) => `${i + 1}. ${d}`).join("\n");
  return `\n[確定事項（Decision Log）]\n${lines}\n`;
}

/**
 * Normalize a rolling thread summary maintained by the Observer (Librarian).
 */
export function normalizeThreadSummary(raw: string | undefined, maxChars = 600): string {
  if (!raw) return "";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

/**
 * Render a thread's rolling summary for injection into fresh/reset sessions.
 */
export function formatThreadSummaryBlock(threadSummary: string | undefined): string {
  const normalized = normalizeThreadSummary(threadSummary);
  if (!normalized) return "";
  return `\n[スレッド要約（司書メモリ）]\n${normalized}\n`;
}

/**
 * Apply structured memory mutations (in-place updates, index removals, and new
 * pins) emitted by an Observer or Conductor in a single turn.
 * Updates run first, removals run in descending index order so indices stay
 * aligned, and new pins are appended last.
 */
export function applyDecisionLogMutations(
  current: readonly string[] | undefined,
  ops: {
    updates?: ReadonlyArray<{ index: number; text: string }>;
    unpins?: readonly number[];
    pins?: readonly string[];
  },
  cap = 20,
  maxEntryChars = 180,
): string[] {
  let list = [...(current ?? [])];
  if (ops.updates?.length) {
    for (const u of ops.updates) {
      list = updateDecisionLogEntry(list, u.index, u.text, maxEntryChars);
    }
  }
  if (ops.unpins?.length) {
    const descUnique = [...new Set(ops.unpins)].sort((a, b) => b - a);
    for (const idx of descUnique) {
      list = removeDecisionLogEntry(list, idx);
    }
  }
  if (ops.pins?.length) {
    for (const item of ops.pins) {
      list = appendDecisionLog(list, item, cap, maxEntryChars);
    }
  }
  return list;
}

/**
 * Update an existing decision log entry by index (normalized and length-bounded).
 */
export function updateDecisionLogEntry(
  current: readonly string[] | undefined,
  index: number,
  rawText: string,
  maxEntryChars = 180,
): string[] {
  const list = [...(current ?? [])];
  if (index < 0 || index >= list.length) return list;
  const cleaned = rawText.replace(/\s+/g, " ").trim();
  if (!cleaned) return list;
  list[index] = cleaned.length > maxEntryChars ? `${cleaned.slice(0, maxEntryChars)}…` : cleaned;
  return list;
}

/**
 * Remove a decision log entry by index.
 */
export function removeDecisionLogEntry(
  current: readonly string[] | undefined,
  index: number,
): string[] {
  const list = [...(current ?? [])];
  if (index < 0 || index >= list.length) return list;
  list.splice(index, 1);
  return list;
}

export interface ContextEfficiencyStats {
  deltaDeliveries: number;
  fullDeliveries: number;
  deltaCharsSent: number;
  estimatedFullChars: number;
  savedChars: number;
  compactRoleOmissions: number;
  updatedAt: number;
}

export function createEmptyContextEfficiencyStats(now = 0): ContextEfficiencyStats {
  return {
    deltaDeliveries: 0,
    fullDeliveries: 0,
    deltaCharsSent: 0,
    estimatedFullChars: 0,
    savedChars: 0,
    compactRoleOmissions: 0,
    updatedAt: now,
  };
}

/**
 * Record one shared-thread delivery into per-chat context efficiency stats.
 */
export function recordDeliveryEfficiency(
  prev: ContextEfficiencyStats | undefined,
  sample: {
    mode: "delta" | "full";
    sentChars: number;
    estimatedFullChars?: number;
    roleOmitted?: boolean;
    now?: number;
  },
): ContextEfficiencyStats {
  const base = prev ?? createEmptyContextEfficiencyStats(sample.now ?? Date.now());
  const now = sample.now ?? Date.now();
  const sent = Math.max(0, Math.round(sample.sentChars));
  if (sample.mode === "full") {
    return {
      ...base,
      fullDeliveries: base.fullDeliveries + 1,
      updatedAt: now,
    };
  }
  const estFull = Math.max(sent, Math.round(sample.estimatedFullChars ?? sent));
  return {
    ...base,
    deltaDeliveries: base.deltaDeliveries + 1,
    deltaCharsSent: base.deltaCharsSent + sent,
    estimatedFullChars: base.estimatedFullChars + estFull,
    savedChars: base.savedChars + Math.max(0, estFull - sent),
    compactRoleOmissions: base.compactRoleOmissions + (sample.roleOmitted ? 1 : 0),
    updatedAt: now,
  };
}

export function summarizeContextEfficiency(stats: ContextEfficiencyStats | undefined): {
  totalDeliveries: number;
  deltaDeliveries: number;
  fullDeliveries: number;
  deltaRate: number | null;
  savedChars: number;
  savedRate: number | null;
  compactRoleOmissions: number;
} {
  if (!stats) {
    return {
      totalDeliveries: 0,
      deltaDeliveries: 0,
      fullDeliveries: 0,
      deltaRate: null,
      savedChars: 0,
      savedRate: null,
      compactRoleOmissions: 0,
    };
  }
  const totalDeliveries = stats.deltaDeliveries + stats.fullDeliveries;
  const deltaRate = totalDeliveries > 0 ? stats.deltaDeliveries / totalDeliveries : null;
  const savedRate = stats.estimatedFullChars > 0 ? stats.savedChars / stats.estimatedFullChars : null;
  return {
    totalDeliveries,
    deltaDeliveries: stats.deltaDeliveries,
    fullDeliveries: stats.fullDeliveries,
    deltaRate,
    savedChars: stats.savedChars,
    savedRate,
    compactRoleOmissions: stats.compactRoleOmissions,
  };
}
