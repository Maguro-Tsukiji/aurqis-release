import test from "node:test";
import assert from "node:assert/strict";
import {
  commitDeliveredCursor,
  commitSeenCursor,
  cursorKey,
  isSendTimeoutError,
  pickLatestMsgTarget,
} from "../src/delivery-cursor.ts";
import {
  pruneOrphanMessagesFromUiState,
  removeChatFromUiState,
} from "../src/chat-cleanup.ts";

test("isSendTimeoutError detects adapter.rs timeout errors only", () => {
  assert.equal(
    isSendTimeoutError("adapter response timeout for session.send: timed out"),
    true,
  );
  assert.equal(isSendTimeoutError(new Error("Adapter Response Timeout")), true);
  assert.equal(isSendTimeoutError("unknown session: s-1"), false);
  assert.equal(isSendTimeoutError("busy: A turn is already pending"), false);
});

test("pickLatestMsgTarget picks newest non-streaming user/agent post including extra", () => {
  const msgs = [
    { id: "m1", chatId: "c1", kind: "user", ts: 100 },
    { id: "m2", chatId: "c1", kind: "system", ts: 200 },
    { id: "m3", chatId: "c1", kind: "agent", ts: 300, streaming: true },
    { id: "m4", chatId: "c2", kind: "user", ts: 400 },
  ];
  assert.deepEqual(pickLatestMsgTarget(msgs, "c1"), { msgId: "m1", ts: 100 });
  assert.deepEqual(
    pickLatestMsgTarget(msgs, "c1", { id: "m5", chatId: "c1", kind: "agent", ts: 350 }),
    { msgId: "m5", ts: 350 },
  );
  assert.equal(pickLatestMsgTarget(msgs, "c-empty"), null);
});

test("commitDeliveredCursor advances monotonically and updates seen cursor", () => {
  const key = cursorKey("c1", "claude-code");
  let cursors = commitDeliveredCursor(
    undefined,
    "c1",
    "claude-code",
    { msgId: "m2", ts: 200 },
    "s-1",
    1000,
  );
  assert.deepEqual(cursors[key], {
    lastDeliveredMsgId: "m2",
    lastDeliveredTs: 200,
    lastSeenMsgId: "m2",
    lastSeenTs: 200,
    sessionId: "s-1",
    updatedAt: 1000,
  });

  // Older target must not regress delivered or seen cursor.
  const same = commitDeliveredCursor(
    cursors,
    "c1",
    "claude-code",
    { msgId: "m1", ts: 100 },
    "s-1",
    2000,
  );
  assert.equal(same, cursors);

  // Newer target advances both delivered and seen.
  cursors = commitDeliveredCursor(
    cursors,
    "c1",
    "claude-code",
    { msgId: "m3", ts: 300 },
    "s-2",
    3000,
  );
  assert.equal(cursors[key].lastDeliveredMsgId, "m3");
  assert.equal(cursors[key].lastSeenMsgId, "m3");
  assert.equal(cursors[key].sessionId, "s-2");
});

test("commitSeenCursor advances only lastSeen without touching lastDelivered", () => {
  const key = cursorKey("c1", "codex");
  let cursors = commitDeliveredCursor(
    undefined,
    "c1",
    "codex",
    { msgId: "m1", ts: 100 },
    "s-1",
    1000,
  );
  cursors = commitSeenCursor(cursors, "c1", "codex", { msgId: "m2", ts: 200 }, 2000);
  assert.equal(cursors[key].lastDeliveredMsgId, "m1");
  assert.equal(cursors[key].lastDeliveredTs, 100);
  assert.equal(cursors[key].lastSeenMsgId, "m2");
  assert.equal(cursors[key].lastSeenTs, 200);
  assert.equal(cursors[key].sessionId, "s-1");
});

test("chat-cleanup prunes and removes deliveryCursors for deleted chats", () => {
  const base = {
    chats: [
      { id: "c1", projectId: null, dmAgent: null },
      { id: "c2", projectId: null, dmAgent: null },
    ],
    messages: [],
    activeChatId: "c1",
    activeWorkspace: "home",
    openTabs: { home: ["c1", "c2"] },
    activeTabByWs: { home: "c1" },
    deliveryCursors: {
      "c1:claude-code": { lastDeliveredMsgId: "m1", updatedAt: 1 },
      "c2:claude-code": { lastDeliveredMsgId: "m2", updatedAt: 2 },
      "c-orphan:codex": { lastDeliveredMsgId: "m3", updatedAt: 3 },
    },
  };

  const pruned = pruneOrphanMessagesFromUiState(base);
  assert.equal(pruned.changed, true);
  assert.deepEqual(Object.keys(pruned.state.deliveryCursors ?? {}).sort(), [
    "c1:claude-code",
    "c2:claude-code",
  ]);

  const removed = removeChatFromUiState(pruned.state, "c1", () => "home");
  assert.deepEqual(Object.keys(removed.deliveryCursors ?? {}), ["c2:claude-code"]);
});
