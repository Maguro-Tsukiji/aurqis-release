export interface DeliveryCursor {
  lastDeliveredMsgId?: string;
  lastDeliveredTs?: number;
  lastSeenMsgId?: string;
  lastSeenTs?: number;
  sessionId?: string;
  updatedAt: number;
}

export interface PendingCursorTarget {
  msgId: string;
  ts: number;
}

export interface CursorMsgLike {
  id: string;
  chatId: string;
  kind: string;
  ts: number;
  streaming?: boolean;
}

export function cursorKey(chatId: string, agentId: string): string {
  return `${chatId}:${agentId}`;
}

/**
 * Detect whether a `session_send` / `session_resume` error was a host-side
 * RPC response timeout (adapter.rs 960 s cap). Timed-out sessions are
 * discarded so a subsequent retry cannot collide with a late completion from
 * the timed-out turn on the same sessionId.
 */
export function isSendTimeoutError(err: unknown): boolean {
  return /adapter response timeout/i.test(String(err));
}

/**
 * Snapshot the latest finalized user/agent post in `chatId` (including an
 * optional newly-appended `extra` post) as the target cursor for a turn.
 */
export function pickLatestMsgTarget(
  messages: readonly CursorMsgLike[],
  chatId: string,
  extra?: CursorMsgLike | null,
): PendingCursorTarget | null {
  let latest: PendingCursorTarget | null = null;
  for (const m of messages) {
    if (m.chatId !== chatId) continue;
    if ((m.kind !== "user" && m.kind !== "agent") || m.streaming) continue;
    if (!latest || m.ts >= latest.ts) {
      latest = { msgId: m.id, ts: m.ts };
    }
  }
  if (
    extra &&
    extra.chatId === chatId &&
    (extra.kind === "user" || extra.kind === "agent") &&
    (!latest || extra.ts >= latest.ts)
  ) {
    latest = { msgId: extra.id, ts: extra.ts };
  }
  return latest;
}

/**
 * Shadow-commit a delivered cursor when a turn finishes (`message.completed`
 * or `turn.completed`). Monotonic by timestamp so out-of-order events never
 * regress the cursor. Also advances `lastSeen` when behind.
 */
export function commitDeliveredCursor(
  cursors: Record<string, DeliveryCursor> | undefined,
  chatId: string,
  agentId: string,
  target: PendingCursorTarget,
  sessionId?: string,
  now = Date.now(),
): Record<string, DeliveryCursor> {
  const key = cursorKey(chatId, agentId);
  const prev = cursors?.[key];
  const advanceDelivered =
    !prev?.lastDeliveredTs || target.ts >= prev.lastDeliveredTs;
  const advanceSeen = !prev?.lastSeenTs || target.ts >= prev.lastSeenTs;
  if (!advanceDelivered && !advanceSeen && (!sessionId || prev?.sessionId === sessionId)) {
    return cursors ?? {};
  }
  const nextEntry: DeliveryCursor = {
    ...(prev ?? { updatedAt: now }),
    ...(advanceDelivered
      ? { lastDeliveredMsgId: target.msgId, lastDeliveredTs: target.ts }
      : {}),
    ...(advanceSeen
      ? { lastSeenMsgId: target.msgId, lastSeenTs: target.ts }
      : {}),
    ...(sessionId ? { sessionId } : {}),
    updatedAt: now,
  };
  return { ...(cursors ?? {}), [key]: nextEntry };
}

/**
 * Shadow-commit only `lastSeen` (e.g. when the decision gate skips a post and
 * leaves a 👀 mark without dispatching a turn to the session).
 */
export function commitSeenCursor(
  cursors: Record<string, DeliveryCursor> | undefined,
  chatId: string,
  agentId: string,
  target: PendingCursorTarget,
  now = Date.now(),
): Record<string, DeliveryCursor> {
  const key = cursorKey(chatId, agentId);
  const prev = cursors?.[key];
  if (prev?.lastSeenTs && target.ts < prev.lastSeenTs) {
    return cursors ?? {};
  }
  if (prev?.lastSeenMsgId === target.msgId && prev?.lastSeenTs === target.ts) {
    return cursors ?? {};
  }
  const nextEntry: DeliveryCursor = {
    ...(prev ?? { updatedAt: now }),
    lastSeenMsgId: target.msgId,
    lastSeenTs: target.ts,
    updatedAt: now,
  };
  return { ...(cursors ?? {}), [key]: nextEntry };
}
