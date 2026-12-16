import type { Msg } from "./types";

export interface Checkpoint { id: number; kind: string }

/**
 * The checkpoint holding the files as they were before the turn that posted
 * `ts`. One is recorded at the start of every turn (its id is the epoch
 * milliseconds), so the newest one not later than the post is that turn's.
 */
export function checkpointBefore(checkpoints: readonly Checkpoint[], ts: number): Checkpoint | undefined {
  return checkpoints.findLast((c) => c.id <= ts);
}

/**
 * Copy a conversation up to and including `untilId` into another thread.
 * Only the posts themselves carry over: cards, tool activity and session ids
 * belong to the original thread's sessions and cannot be acted on elsewhere.
 */
export function forkMessages(messages: readonly Msg[], source: { chatId: string; untilId: string }, targetChatId: string, newId: () => string): Msg[] {
  const thread = messages.filter((m) => m.chatId === source.chatId);
  const end = thread.findIndex((m) => m.id === source.untilId);
  if (end < 0) return [];
  const ids = new Map<string, string>();
  return thread.slice(0, end + 1)
    .filter((m) => (m.kind === "user" || m.kind === "agent") && !m.streaming)
    .map((m) => {
      const id = newId();
      ids.set(m.id, id);
      const copy: Msg = { ...m, id, chatId: targetChatId };
      delete copy.sessionId;
      delete copy.turnId;
      delete copy.reactions;
      const repliedTo = m.replyTo && ids.get(m.replyTo.msgId);
      if (m.replyTo && repliedTo) copy.replyTo = { ...m.replyTo, msgId: repliedTo };
      else delete copy.replyTo;
      return copy;
    });
}
