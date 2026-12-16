import { extractChatIdFromBusyKey } from "./chat-cleanup.ts";

// Decides which desktop notifications a state change deserves. Delivery (and the
// "only while the window is in the background" rule) lives on the host side.
export interface NotifySnapshot {
  // chat id -> ids of the cards waiting for the user
  pending: ReadonlyMap<string, readonly string[]>;
  // chats with at least one agent responding
  busyChats: ReadonlySet<string>;
}

export interface NotifyChanges {
  waiting: { chatId: string; messageId: string }[];
  finished: string[];
}

export function notifyChanges(prev: NotifySnapshot, next: NotifySnapshot): NotifyChanges {
  const waiting: NotifyChanges["waiting"] = [];
  for (const [chatId, ids] of next.pending) {
    const known = new Set(prev.pending.get(chatId) ?? []);
    // One notification per chat, for its newest card.
    const fresh = ids.filter((id) => !known.has(id)).at(-1);
    if (fresh) waiting.push({ chatId, messageId: fresh });
  }
  return { waiting, finished: [...prev.busyChats].filter((id) => !next.busyChats.has(id)) };
}

export function busyChatIds(busy: Record<string, boolean>): Set<string> {
  return new Set(Object.entries(busy).filter(([, on]) => on).map(([key]) => extractChatIdFromBusyKey(key)).filter((id) => id !== null));
}
