import { test } from "node:test";
import assert from "node:assert/strict";
import {
  countPendingForChat,
  countPendingTotal,
  deleteChatFromPendingMaps,
  deleteChatKeysFromMap,
  deleteChatKeysFromSet,
  extractChatIdFromBusyKey,
  groupPendingByChat,
  isPendingMessage,
  pruneOrphanMessagesFromUiState,
  prunePendingQueuePayload,
  removeChatFromPendingPayload,
  removeChatFromUiState,
} from "../src/chat-cleanup.ts";

const wsOfChat = (c) => c.projectId ?? "home";

test("deleting a chat with unresolved cards cleans messages, queues, runtime keys, and drops pendingTotal to 0", () => {
  const ui = {
    chats: [
      { id: "c-del", projectId: "proj-1", dmAgent: null, archived: false },
      { id: "c-keep", projectId: null, dmAgent: null, archived: false },
    ],
    messages: [
      { id: "m1", chatId: "c-del", kind: "user", text: "run cmd" },
      {
        id: "m2",
        chatId: "c-del",
        kind: "approval",
        approval: { approvalId: "ap1", kind: "tool", summary: "command ls" },
      },
      {
        id: "m3",
        chatId: "c-del",
        kind: "changes",
        changes: { sessionId: "s1", files: ["a.ts"] },
      },
      {
        id: "m4",
        chatId: "c-del",
        kind: "policy",
        policy: { runId: "r1", approach: "plan", tasks: [], state: "pending" },
      },
      { id: "m5", chatId: "c-keep", kind: "agent", text: "hello" },
    ],
    activeChatId: "c-del",
    activeWorkspace: "proj-1",
    openTabs: { "proj-1": ["c-del"], home: ["c-keep"] },
    activeTabByWs: { "proj-1": "c-del", home: "c-keep" },
    runs: { "c-del": { id: "r1" }, "c-keep": { id: "r2" } },
    sessionPrefs: { "c-del:codex": { model: "gpt-5" }, "c-keep:claude-code": { effort: "high" } },
    usageTotals: { "c-del:codex": { in: 100, out: 50, cache: 0 } },
  };

  assert.equal(countPendingTotal(ui.chats, ui.messages), 3);

  const pendingDirect = new Map([
    ["c-del:codex", [{ id: "m1", text: "hi", at: 100 }]],
    ["c-keep:codex", [{ id: "m5", text: "keep", at: 200 }]],
  ]);
  const pendingNotify = new Map([
    ["c-del:claude-code", { triggerId: "m1", at: 101 }],
    ["c-keep:claude-code", { triggerId: "m5", at: 201 }],
  ]);

  const relayMarks = new Set(["c-del:codex", "c-keep:codex"]);
  const digestCache = new Map([
    ["c-del:m1", Promise.resolve("x")],
    ["c-keep:m5", Promise.resolve("y")],
  ]);

  const nextUi = removeChatFromUiState(ui, "c-del", wsOfChat);
  deleteChatFromPendingMaps(pendingDirect, pendingNotify, "c-del");
  deleteChatKeysFromSet(relayMarks, "c-del");
  deleteChatKeysFromMap(digestCache, "c-del");

  assert.deepEqual(nextUi.chats.map((c) => c.id), ["c-keep"]);
  assert.deepEqual(nextUi.messages.map((m) => m.id), ["m5"]);
  assert.equal(nextUi.activeChatId, null);
  assert.deepEqual(nextUi.openTabs["proj-1"], []);
  assert.equal(nextUi.activeTabByWs["proj-1"], null);
  assert.deepEqual(nextUi.runs, { "c-keep": { id: "r2" } });
  assert.deepEqual(nextUi.sessionPrefs, { "c-keep:claude-code": { effort: "high" } });
  // Cumulative usageTotals are preserved across thread deletion.
  assert.deepEqual(nextUi.usageTotals, { "c-del:codex": { in: 100, out: 50, cache: 0 } });

  assert.equal(countPendingTotal(nextUi.chats, nextUi.messages), 0);
  assert.equal(pendingDirect.has("c-del:codex"), false);
  assert.equal(pendingNotify.has("c-del:claude-code"), false);
  assert.equal(pendingDirect.has("c-keep:codex"), true);
  assert.equal(pendingNotify.has("c-keep:claude-code"), true);
  assert.equal(relayMarks.has("c-del:codex"), false);
  assert.equal(relayMarks.has("c-keep:codex"), true);
  assert.equal(digestCache.has("c-del:m1"), false);
  assert.equal(digestCache.has("c-keep:m5"), true);
});

test("removeChatFromPendingPayload removes deleted chat entries from stored aurqis2-pending-v1 without disturbing other chats", () => {
  const stored = {
    direct: {
      "c-del:codex": [{ id: "m1", text: "dm", at: 10 }],
      "c-keep:codex": [{ id: "m2", text: "keep", at: 20 }],
    },
    notify: {
      "c-del:claude-code": { triggerId: "m1", at: 11 },
      "c-keep:claude-code": { triggerId: "m2", at: 21 },
    },
  };

  const { payload, changed } = removeChatFromPendingPayload(stored, "c-del");
  assert.equal(changed, true);
  assert.deepEqual(payload, {
    direct: {
      "c-keep:codex": [{ id: "m2", text: "keep", at: 20 }],
    },
    notify: {
      "c-keep:claude-code": { triggerId: "m2", at: 21 },
    },
  });
});

test("startup migration prunes orphan messages while preserving active, archived, and DM chats", () => {
  const ui = {
    chats: [
      { id: "c-active", projectId: "p1", dmAgent: null, archived: false },
      { id: "c-archived", projectId: "p1", dmAgent: null, archived: true },
      { id: "c-dm", projectId: null, dmAgent: "codex", archived: false },
      { id: "c-dm-archived", projectId: null, dmAgent: "claude-code", archived: true },
    ],
    messages: [
      { id: "m-active", chatId: "c-active", kind: "user", text: "active msg" },
      {
        id: "m-archived",
        chatId: "c-archived",
        kind: "approval",
        approval: { approvalId: "ap-arch", kind: "tool", summary: "cmd" },
      },
      { id: "m-dm", chatId: "c-dm", kind: "agent", text: "dm reply" },
      { id: "m-dm-arch", chatId: "c-dm-archived", kind: "user", text: "archived dm" },
      {
        id: "m-orphan-approval",
        chatId: "c-deleted-1",
        kind: "approval",
        approval: { approvalId: "ap-dead", kind: "tool", summary: "stuck" },
      },
      {
        id: "m-orphan-changes",
        chatId: "c-deleted-2",
        kind: "changes",
        changes: { sessionId: "s-dead", files: ["x.ts"] },
      },
      {
        id: "m-orphan-policy",
        chatId: "c-deleted-2",
        kind: "policy",
        policy: { runId: "r-dead", approach: "x", tasks: [], state: "pending" },
      },
      { id: "m-orphan-text", chatId: "c-deleted-1", kind: "agent", text: "ghost" },
    ],
    activeChatId: "c-active",
    activeWorkspace: "p1",
    openTabs: { p1: ["c-active"] },
    activeTabByWs: { p1: "c-active" },
    runs: { "c-active": { id: "r-ok" }, "c-deleted-2": { id: "r-dead" } },
    sessionPrefs: { "c-dm:codex": { model: "gpt-5" }, "c-deleted-1:codex": { effort: "low" } },
  };

  const first = pruneOrphanMessagesFromUiState(ui);
  assert.equal(first.changed, true);
  assert.equal(first.removedMessages, 4);
  assert.deepEqual(
    first.state.messages.map((m) => m.id),
    ["m-active", "m-archived", "m-dm", "m-dm-arch"],
  );
  assert.deepEqual(first.state.runs, { "c-active": { id: "r-ok" } });
  assert.deepEqual(first.state.sessionPrefs, { "c-dm:codex": { model: "gpt-5" } });

  // Idempotent on second pass
  const second = pruneOrphanMessagesFromUiState(first.state);
  assert.equal(second.changed, false);
  assert.equal(second.removedMessages, 0);
  assert.equal(second.state, first.state);
});

test("prunePendingQueuePayload prunes orphan and malformed entries while preserving archived and DM chats", () => {
  const validChatIds = new Set(["c-active", "c-archived", "c-dm"]);
  const rawStore = {
    direct: {
      "c-active:codex": [{ id: "m1", text: "hello", at: 100 }],
      "c-archived:codex": [{ id: "m2", text: "arch dm", at: 101 }],
      "c-dm:codex": [{ id: null, text: "dm msg", at: 102, restored: true }],
      "c-orphan:codex": [{ id: "m3", text: "stale", at: 103 }],
      "c-active:empty": [],
      malformed: [{ id: null, text: "bad", at: 104 }],
    },
    notify: {
      "c-active:claude-code": { triggerId: "m1", at: 200 },
      "c-archived:claude-code": { triggerId: "m2", at: 201 },
      "c-orphan:claude-code": { triggerId: "m3", at: 202 },
    },
  };

  const { payload, changed } = prunePendingQueuePayload(rawStore, validChatIds, 999);
  assert.equal(changed, true);
  assert.deepEqual(payload, {
    direct: {
      "c-active:codex": [{ id: "m1", text: "hello", at: 100 }],
      "c-archived:codex": [{ id: "m2", text: "arch dm", at: 101 }],
      "c-dm:codex": [{ id: null, text: "dm msg", at: 102, restored: true }],
    },
    notify: {
      "c-active:claude-code": { triggerId: "m1", at: 200 },
      "c-archived:claude-code": { triggerId: "m2", at: 201 },
    },
  });

  const cleanPass = prunePendingQueuePayload(payload, validChatIds, 999);
  assert.equal(cleanPass.changed, false);
  assert.deepEqual(cleanPass.payload, payload);
});

test("pendingTotal, groupPendingByChat, and countPendingForChat ignore orphan messages even on unmigrated UiState", () => {
  const chats = [
    { id: "c-active", projectId: "p1", dmAgent: null, archived: false },
    { id: "c-archived", projectId: "p1", dmAgent: null, archived: true },
    { id: "c-dm", projectId: null, dmAgent: "codex", archived: false },
  ];
  const messages = [
    // Counted (existing chats, unresolved)
    {
      id: "m1",
      chatId: "c-active",
      kind: "approval",
      approval: { approvalId: "a1", kind: "tool", summary: "run" },
    },
    {
      id: "m2",
      chatId: "c-archived",
      kind: "changes",
      changes: { sessionId: "s2", files: ["a.ts"] },
    },
    {
      id: "m3",
      chatId: "c-dm",
      kind: "policy",
      policy: { runId: "r3", approach: "go", tasks: [], state: "pending" },
    },
    // Ignored (resolved cards in existing chats)
    {
      id: "m4",
      chatId: "c-active",
      kind: "approval",
      approval: { approvalId: "a4", kind: "tool", summary: "done", decision: "allow" },
    },
    {
      id: "m5",
      chatId: "c-active",
      kind: "changes",
      changes: { sessionId: "s5", files: ["b.ts"], decision: "merged" },
    },
    {
      id: "m6",
      chatId: "c-active",
      kind: "policy",
      policy: { runId: "r6", approach: "done", tasks: [], state: "done" },
    },
    // Ignored (orphan pending cards from deleted chats)
    {
      id: "m7",
      chatId: "c-deleted",
      kind: "approval",
      approval: { approvalId: "a7", kind: "tool", summary: "ghost" },
    },
    {
      id: "m8",
      chatId: "c-deleted",
      kind: "changes",
      changes: { sessionId: "s8", files: ["ghost.ts"] },
    },
    {
      id: "m9",
      chatId: "c-deleted",
      kind: "policy",
      policy: { runId: "r9", approach: "ghost", tasks: [], state: "pending" },
    },
  ];

  assert.equal(isPendingMessage(messages[0]), true);
  assert.equal(isPendingMessage(messages[3]), false);

  const grouped = groupPendingByChat(chats, messages);
  assert.deepEqual([...grouped.keys()], ["c-active", "c-archived", "c-dm"]);
  assert.equal(countPendingTotal(chats, messages), 3);
  assert.equal(countPendingForChat(chats, messages, "c-active"), 1);
  assert.equal(countPendingForChat(chats, messages, "c-archived"), 1);
  assert.equal(countPendingForChat(chats, messages, "c-dm"), 1);
  assert.equal(countPendingForChat(chats, messages, "c-deleted"), 0);
});

test("extractChatIdFromBusyKey handles standard keys and rejects malformed keys", () => {
  assert.equal(extractChatIdFromBusyKey("c-123:codex"), "c-123");
  assert.equal(extractChatIdFromBusyKey("c:with:colons:claude-code"), "c:with:colons");
  assert.equal(extractChatIdFromBusyKey("no-colon"), null);
  assert.equal(extractChatIdFromBusyKey(":codex"), null);
  assert.equal(extractChatIdFromBusyKey("c-123:"), null);
});
