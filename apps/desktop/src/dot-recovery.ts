/** Display-only reconciliation. No transport, commands, approvals or run transitions. */
export interface RecoveryMessage {
  id: string; chatId: string; kind: string; text: string; sessionId?: string;
  turnId?: string; eventSeq?: number; streaming?: boolean;
}
export interface RecoveredReply { text: string; turnId?: string; eventSeq: number; at?: string }
export function restoreDotMessages<T extends RecoveryMessage>(
  messages: T[], events: unknown[], chatId: string, sessionId: string,
  make: (reply: RecoveredReply) => T,
): { messages: T[]; terminal: boolean } {
  const sorted = events.filter((e): e is Record<string, unknown> => !!e && typeof e === "object"
    && (e as Record<string, unknown>).sessionId === sessionId
    && Number.isSafeInteger((e as Record<string, unknown>).seq) && Number((e as Record<string, unknown>).seq) > 0)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  const next = [...messages]; let terminal = false;
  for (const e of sorted) {
    if (e.type === "turn.started") terminal = false;
    if (["turn.completed", "turn.failed", "session.failed", "session.completed"].includes(String(e.type))) terminal = true;
    const text = e.type === "message.completed" ? e.text : e.type === "turn.completed" ? e.finalText : undefined;
    if (typeof text !== "string" || !text || text.length > 10000) continue;
    const turnId = typeof e.turnId === "string" ? e.turnId : undefined, seq = Number(e.seq);
    const match = next.findIndex(m => m.chatId === chatId && m.sessionId === sessionId && m.kind === "agent" && !m.streaming
      && ((turnId && m.turnId === turnId) || m.eventSeq === seq
        || (!m.turnId && !m.eventSeq && !m.streaming && m.text === text)));
    if (match >= 0) {
      next[match] = { ...next[match], turnId, eventSeq: next[match].eventSeq ?? seq, streaming: false };
      continue;
    }
    const streaming = next.findIndex(m => m.chatId === chatId && m.sessionId === sessionId && m.kind === "agent" && m.streaming
      && !!turnId && m.turnId === turnId);
    const reply = make({ text, turnId, eventSeq: seq, at: typeof e.at === "string" ? e.at : undefined });
    if (streaming >= 0) next[streaming] = { ...reply, id: next[streaming].id, streaming: false };
    else next.push(reply);
  }
  return { messages: next, terminal };
}

/** Old terminal events alone never establish that the current turn is idle. */
export function dotReplayIsIdle(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return Object.prototype.hasOwnProperty.call(v, "activeTurnId") && v.activeTurnId === null && typeof v.closed === "boolean";
}

/** Synchronous deduplication before React commits, shared by live and recovery paths. */
export function markDotCompletion(seen: Set<string>, sessionId: string, turnId: string): boolean {
  const key = JSON.stringify([sessionId, turnId]);
  if (seen.has(key)) return false;
  seen.add(key); return true;
}
