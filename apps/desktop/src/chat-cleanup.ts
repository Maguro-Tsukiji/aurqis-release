export const PENDING_STORE_KEY = "aurqis2-pending-v1";

export interface ChatThreadLike {
  id: string;
  projectId: string | null;
  dmAgent: string | null;
  archived?: boolean;
}

export interface PendingMessageLike {
  id: string;
  chatId: string;
  kind: string;
  approval?: { decision?: string } | null;
  changes?: { decision?: string } | null;
  policy?: { state?: string } | null;
}

export interface PendingDirectEntryLike {
  id: string | null;
  text: string;
  at: number;
  restored?: boolean;
}

export interface PendingNotifyEntryLike {
  triggerId: string | null;
  at: number;
  restored?: boolean;
  bypassGate?: boolean;
  note?: string;
}

export interface PendingQueueStorePayload {
  direct: Record<string, PendingDirectEntryLike[]>;
  notify: Record<string, PendingNotifyEntryLike>;
}

export interface UiCleanableState<
  C extends ChatThreadLike = ChatThreadLike,
  M extends PendingMessageLike = PendingMessageLike,
  R = unknown,
  SP = unknown,
  DC = unknown,
  CE = unknown,
> {
  chats: C[];
  messages: M[];
  activeChatId: string | null;
  activeWorkspace: string;
  openTabs: Record<string, string[]>;
  activeTabByWs: Record<string, string | null>;
  runs?: Record<string, R>;
  sessionPrefs?: Record<string, SP>;
  deliveryCursors?: Record<string, DC>;
  contextEfficiency?: Record<string, CE>;
}

export function isPendingMessage(m: PendingMessageLike): boolean {
  return (
    (m.kind === "approval" && !!m.approval && !m.approval.decision) ||
    (m.kind === "changes" && !!m.changes && !m.changes.decision) ||
    (m.kind === "policy" && !!m.policy && m.policy.state === "pending")
  );
}

/**
 * Group unresolved pending messages by chatId, restricted strictly to chats
 * currently present in `chats` (including archived chats and DMs, excluding
 * orphan messages whose chatId is absent from `chats`).
 */
export function groupPendingByChat<
  C extends { id: string },
  M extends PendingMessageLike,
>(chats: readonly C[], messages: readonly M[]): Map<string, M[]> {
  const validChatIds = new Set(chats.map((c) => c.id));
  const map = new Map<string, M[]>();
  for (const m of messages) {
    if (!validChatIds.has(m.chatId) || !isPendingMessage(m)) continue;
    const list = map.get(m.chatId);
    if (list) list.push(m);
    else map.set(m.chatId, [m]);
  }
  return map;
}

/**
 * Total count of unresolved pending cards across existing chats only.
 * Mirrors `pendingList` membership so orphan messages never inflate badges.
 */
export function countPendingTotal<
  C extends { id: string },
  M extends PendingMessageLike,
>(chats: readonly C[], messages: readonly M[]): number {
  const validChatIds = new Set(chats.map((c) => c.id));
  let total = 0;
  for (const m of messages) {
    if (validChatIds.has(m.chatId) && isPendingMessage(m)) total += 1;
  }
  return total;
}

export function countPendingForChat<
  C extends { id: string },
  M extends PendingMessageLike,
>(chats: readonly C[], messages: readonly M[], chatId: string): number {
  if (!chats.some((c) => c.id === chatId)) return 0;
  let total = 0;
  for (const m of messages) {
    if (m.chatId === chatId && isPendingMessage(m)) total += 1;
  }
  return total;
}

/**
 * Extract `chatId` from a `${chatId}:${agentId}` composite key.
 * Returns null if the key is malformed.
 */
export function extractChatIdFromBusyKey(key: string): string | null {
  const sep = key.lastIndexOf(":");
  if (sep <= 0 || sep >= key.length - 1) return null;
  return key.slice(0, sep);
}

/**
 * Startup migration for UiState: remove only messages (and orphaned run /
 * sessionPref records) whose `chatId` does not exist in `ui.chats`.
 * Archived chats (`chat.archived === true`) and DMs (`chat.dmAgent`) are
 * present in `ui.chats` and are preserved untouched.
 */
export function pruneOrphanMessagesFromUiState<T extends UiCleanableState>(
  ui: T,
): { state: T; removedMessages: number; changed: boolean } {
  const validChatIds = new Set(ui.chats.map((c) => c.id));
  const rawMessages = Array.isArray(ui.messages) ? ui.messages : [];
  const keptMessages = rawMessages.filter((m) => m && validChatIds.has(m.chatId));
  const removedMessages = rawMessages.length - keptMessages.length;

  let nextRuns = ui.runs;
  let runsChanged = false;
  if (ui.runs) {
    for (const cid of Object.keys(ui.runs)) {
      if (!validChatIds.has(cid)) {
        runsChanged = true;
        break;
      }
    }
    if (runsChanged) {
      nextRuns = {};
      for (const [cid, run] of Object.entries(ui.runs)) {
        if (validChatIds.has(cid)) nextRuns[cid] = run;
      }
    }
  }

  let nextSessionPrefs = ui.sessionPrefs;
  let prefsChanged = false;
  if (ui.sessionPrefs) {
    for (const k of Object.keys(ui.sessionPrefs)) {
      const cid = extractChatIdFromBusyKey(k);
      if (!cid || !validChatIds.has(cid)) {
        prefsChanged = true;
        break;
      }
    }
    if (prefsChanged) {
      nextSessionPrefs = {};
      for (const [k, pref] of Object.entries(ui.sessionPrefs)) {
        const cid = extractChatIdFromBusyKey(k);
        if (cid && validChatIds.has(cid)) nextSessionPrefs[k] = pref;
      }
    }
  }

  let nextDeliveryCursors = ui.deliveryCursors;
  let cursorsChanged = false;
  if (ui.deliveryCursors) {
    for (const k of Object.keys(ui.deliveryCursors)) {
      const cid = extractChatIdFromBusyKey(k);
      if (!cid || !validChatIds.has(cid)) {
        cursorsChanged = true;
        break;
      }
    }
    if (cursorsChanged) {
      nextDeliveryCursors = {};
      for (const [k, cur] of Object.entries(ui.deliveryCursors)) {
        const cid = extractChatIdFromBusyKey(k);
        if (cid && validChatIds.has(cid)) nextDeliveryCursors[k] = cur;
      }
    }
  }

  const messagesChanged = !Array.isArray(ui.messages) || removedMessages > 0;
  const changed = messagesChanged || runsChanged || prefsChanged || cursorsChanged;
  if (!changed) {
    return { state: ui, removedMessages: 0, changed: false };
  }

  return {
    state: {
      ...ui,
      messages: keptMessages,
      ...(runsChanged ? { runs: nextRuns } : {}),
      ...(prefsChanged ? { sessionPrefs: nextSessionPrefs } : {}),
      ...(cursorsChanged ? { deliveryCursors: nextDeliveryCursors } : {}),
    },
    removedMessages,
    changed: true,
  };
}

/**
 * Atomically remove a deleted chat, its messages, its open tab references,
 * and its per-chat run / sessionPref state from UiState.
 */
export function removeChatFromUiState<T extends UiCleanableState>(
  ui: T,
  chatId: string,
  wsOfChat: (c: T["chats"][number]) => string,
): T {
  const targetChat = ui.chats.find((c) => c.id === chatId);
  let openTabs = ui.openTabs;
  let activeTabByWs = ui.activeTabByWs;
  let activeChatId = ui.activeChatId;

  if (targetChat) {
    const ws = wsOfChat(targetChat);
    const prevTabs = ui.openTabs[ws] ?? [];
    const nextTabs = prevTabs.filter((t) => t !== chatId);
    if (nextTabs.length !== prevTabs.length) {
      openTabs = { ...openTabs, [ws]: nextTabs };
    }
    let nextActiveTab = ui.activeTabByWs[ws] ?? null;
    if (nextActiveTab === chatId) {
      const idx = prevTabs.indexOf(chatId);
      nextActiveTab = nextTabs[Math.min(Math.max(idx, 0), nextTabs.length - 1)] ?? null;
      activeTabByWs = { ...activeTabByWs, [ws]: nextActiveTab };
      if (ui.activeWorkspace === ws) activeChatId = nextActiveTab;
    }
  }

  // Defensively scrub any stale tab references to chatId across other workspaces.
  for (const [ws, list] of Object.entries(openTabs)) {
    if (!Array.isArray(list) || !list.includes(chatId)) continue;
    const filtered = list.filter((t) => t !== chatId);
    if (openTabs === ui.openTabs) openTabs = { ...openTabs };
    openTabs[ws] = filtered;
    if (activeTabByWs[ws] === chatId) {
      const idx = list.indexOf(chatId);
      const fallback = filtered[Math.min(Math.max(idx, 0), filtered.length - 1)] ?? null;
      if (activeTabByWs === ui.activeTabByWs) activeTabByWs = { ...activeTabByWs };
      activeTabByWs[ws] = fallback;
      if (ui.activeWorkspace === ws) activeChatId = fallback;
    }
  }

  if (activeChatId === chatId) {
    activeChatId = activeTabByWs[ui.activeWorkspace] ?? null;
  }

  const nextChats = ui.chats.filter((c) => c.id !== chatId);
  const nextMessages = ui.messages.filter((m) => m.chatId !== chatId);

  let nextRuns = ui.runs;
  if (ui.runs && chatId in ui.runs) {
    nextRuns = { ...ui.runs };
    delete nextRuns[chatId];
  }

  let nextSessionPrefs = ui.sessionPrefs;
  if (ui.sessionPrefs) {
    const hasChatPref = Object.keys(ui.sessionPrefs).some(
      (k) => extractChatIdFromBusyKey(k) === chatId,
    );
    if (hasChatPref) {
      nextSessionPrefs = {};
      for (const [k, v] of Object.entries(ui.sessionPrefs)) {
        if (extractChatIdFromBusyKey(k) !== chatId) nextSessionPrefs[k] = v;
      }
    }
  }

  let nextDeliveryCursors = ui.deliveryCursors;
  if (ui.deliveryCursors) {
    const hasChatCursor = Object.keys(ui.deliveryCursors).some(
      (k) => extractChatIdFromBusyKey(k) === chatId,
    );
    if (hasChatCursor) {
      nextDeliveryCursors = {};
      for (const [k, v] of Object.entries(ui.deliveryCursors)) {
        if (extractChatIdFromBusyKey(k) !== chatId) nextDeliveryCursors[k] = v;
      }
    }
  }

  let nextContextEfficiency = ui.contextEfficiency;
  if (ui.contextEfficiency && chatId in ui.contextEfficiency) {
    nextContextEfficiency = { ...ui.contextEfficiency };
    delete nextContextEfficiency[chatId];
  }

  return {
    ...ui,
    chats: nextChats,
    messages: nextMessages,
    activeChatId,
    openTabs,
    activeTabByWs,
    ...(nextRuns !== ui.runs ? { runs: nextRuns } : {}),
    ...(nextSessionPrefs !== ui.sessionPrefs ? { sessionPrefs: nextSessionPrefs } : {}),
    ...(nextDeliveryCursors !== ui.deliveryCursors ? { deliveryCursors: nextDeliveryCursors } : {}),
    ...(nextContextEfficiency !== ui.contextEfficiency ? { contextEfficiency: nextContextEfficiency } : {}),
  };
}

export function deleteChatFromPendingMaps<D, N>(
  pendingDirect: Map<string, D[]>,
  pendingNotify: Map<string, N>,
  chatId: string,
): boolean {
  let removed = false;
  for (const key of [...pendingDirect.keys()]) {
    if (extractChatIdFromBusyKey(key) === chatId) {
      pendingDirect.delete(key);
      removed = true;
    }
  }
  for (const key of [...pendingNotify.keys()]) {
    if (extractChatIdFromBusyKey(key) === chatId) {
      pendingNotify.delete(key);
      removed = true;
    }
  }
  return removed;
}

/**
 * Prune a parsed `aurqis2-pending-v1` payload to retain only entries whose
 * `chatId` exists in `validChatIds` while preserving full schema compatibility.
 */
export function prunePendingQueuePayload(
  raw: unknown,
  validChatIds: ReadonlySet<string>,
  nowFallback = Date.now(),
): { payload: PendingQueueStorePayload; changed: boolean } {
  const direct: Record<string, PendingDirectEntryLike[]> = {};
  const notify: Record<string, PendingNotifyEntryLike> = {};
  let changed = false;

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      payload: { direct, notify },
      changed: raw !== null && raw !== undefined,
    };
  }

  const obj = raw as Record<string, unknown>;
  const rawDirect = obj.direct;
  if (rawDirect && typeof rawDirect === "object" && !Array.isArray(rawDirect)) {
    for (const [key, arr] of Object.entries(rawDirect as Record<string, unknown>)) {
      const cid = extractChatIdFromBusyKey(key);
      if (!cid || !validChatIds.has(cid) || !Array.isArray(arr)) {
        changed = true;
        continue;
      }
      const validEntries: PendingDirectEntryLike[] = [];
      for (const item of arr) {
        if (
          !item ||
          typeof item !== "object" ||
          typeof (item as { text?: unknown }).text !== "string"
        ) {
          changed = true;
          continue;
        }
        const rec = item as Record<string, unknown>;
        validEntries.push({
          id: typeof rec.id === "string" ? rec.id : null,
          text: rec.text as string,
          at: typeof rec.at === "number" ? rec.at : nowFallback,
          ...(typeof rec.restored === "boolean" ? { restored: rec.restored } : {}),
        });
      }
      if (validEntries.length > 0) direct[key] = validEntries;
      else changed = true;
    }
  } else if (rawDirect !== undefined) {
    changed = true;
  }

  const rawNotify = obj.notify;
  if (rawNotify && typeof rawNotify === "object" && !Array.isArray(rawNotify)) {
    for (const [key, val] of Object.entries(rawNotify as Record<string, unknown>)) {
      const cid = extractChatIdFromBusyKey(key);
      if (!cid || !validChatIds.has(cid) || !val || typeof val !== "object" || Array.isArray(val)) {
        changed = true;
        continue;
      }
      const rec = val as Record<string, unknown>;
      notify[key] = {
        triggerId: typeof rec.triggerId === "string" ? rec.triggerId : null,
        at: typeof rec.at === "number" ? rec.at : nowFallback,
        ...(typeof rec.restored === "boolean" ? { restored: rec.restored } : {}),
        ...(typeof rec.bypassGate === "boolean" ? { bypassGate: rec.bypassGate } : {}),
        ...(typeof rec.note === "string" && rec.note ? { note: rec.note } : {}),
      };
    }
  } else if (rawNotify !== undefined) {
    changed = true;
  }

  return { payload: { direct, notify }, changed };
}

/**
 * Remove a specific `chatId` from a parsed `aurqis2-pending-v1` payload
 * (used when deleting a chat before startup queue restoration has populated
 * in-memory Maps).
 */
export function removeChatFromPendingPayload(
  raw: unknown,
  chatId: string,
): { payload: PendingQueueStorePayload; changed: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { payload: { direct: {}, notify: {} }, changed: false };
  }
  const obj = raw as Record<string, unknown>;
  const rawDirect =
    obj.direct && typeof obj.direct === "object" && !Array.isArray(obj.direct)
      ? (obj.direct as Record<string, PendingDirectEntryLike[]>)
      : {};
  const rawNotify =
    obj.notify && typeof obj.notify === "object" && !Array.isArray(obj.notify)
      ? (obj.notify as Record<string, PendingNotifyEntryLike>)
      : {};

  const direct: Record<string, PendingDirectEntryLike[]> = {};
  const notify: Record<string, PendingNotifyEntryLike> = {};
  let changed = false;

  for (const [key, entries] of Object.entries(rawDirect)) {
    if (extractChatIdFromBusyKey(key) === chatId) {
      changed = true;
      continue;
    }
    direct[key] = entries;
  }
  for (const [key, entry] of Object.entries(rawNotify)) {
    if (extractChatIdFromBusyKey(key) === chatId) {
      changed = true;
      continue;
    }
    notify[key] = entry;
  }
  return { payload: { direct, notify }, changed };
}

export function deleteChatKeysFromMap<V>(map: Map<string, V>, chatId: string): void {
  for (const key of [...map.keys()]) {
    if (extractChatIdFromBusyKey(key) === chatId) {
      map.delete(key);
    }
  }
}

export function deleteChatKeysFromSet(set: Set<string>, chatId: string): void {
  for (const key of [...set]) {
    if (extractChatIdFromBusyKey(key) === chatId) {
      set.delete(key);
    }
  }
}
