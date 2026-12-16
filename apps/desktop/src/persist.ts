import { isPendingMessage } from "./chat-cleanup.ts";
import type { Msg, UiState } from "./types";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type PersistResult = "ok" | "trimmed" | "failed";

// Newest rows kept per chat when the full state no longer fits. Each step is
// tried only after the previous one was refused by the browser storage.
const FALLBACK_CAPS = [{ posts: 120, activity: 20 }, { posts: 40, activity: 0 }, { posts: 10, activity: 0 }];

export function trimMessages(messages: Msg[], caps: { posts: number; activity: number }): Msg[] {
  const counts = new Map<string, number>();
  const kept: Msg[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const activity = m.kind === "activity";
    const key = `${activity ? "a" : "p"}:${m.chatId}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n <= (activity ? caps.activity : caps.posts) || isPendingMessage(m)) kept.push(m);
  }
  return kept.reverse();
}

// Writes the UI state, shedding old posts rather than losing every later change
// when the storage quota is exhausted. The in-memory state is left untouched.
export function persistState(store: Store, key: string, state: UiState): PersistResult {
  try {
    store.setItem(key, JSON.stringify(state));
    return "ok";
  } catch { /* quota exceeded: retry with fewer posts */ }
  for (const caps of FALLBACK_CAPS) {
    try {
      store.setItem(key, JSON.stringify({ ...state, messages: trimMessages(state.messages, caps) }));
      return "trimmed";
    } catch { /* still too large */ }
  }
  return "failed";
}

export const damagedKey = (key: string): string => `${key}-damaged`;

// Moves an unreadable state aside so the next save cannot overwrite it.
export function setAsideDamagedState(store: Store, key: string): void {
  const raw = store.getItem(key);
  if (raw === null) return;
  try {
    store.setItem(damagedKey(key), raw);
  } catch {
    // Both copies may not fit at once: free the original first, and put it back if that fails too.
    store.removeItem(key);
    try { store.setItem(damagedKey(key), raw); } catch { store.setItem(key, raw); }
  }
}
