import assert from "node:assert/strict";
import { test } from "node:test";
import { damagedKey, persistState, setAsideDamagedState, trimMessages } from "../src/persist.ts";
import { busyChatIds, notifyChanges } from "../src/desktop-notify.ts";
import { MESSAGE_RESULT_LIMIT, searchMessages } from "../src/components/QuickOpenData.ts";

function quotaStore(limit, initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    removeItem: (k) => { data.delete(k); },
    setItem(k, v) {
      const others = [...data].reduce((n, [key, value]) => n + (key === k ? 0 : value.length), 0);
      if (others + v.length > limit) throw new Error("QuotaExceededError");
      data.set(k, v);
    },
  };
}
const post = (chatId, i, extra = {}) => ({ id: `${chatId}-${i}`, chatId, kind: "agent", text: "x".repeat(100), ts: i, ...extra });
const posts = (chatId, n) => Array.from({ length: n }, (_, i) => post(chatId, i));

test("a full storage sheds the oldest posts but still saves settings and waiting cards", () => {
  const waiting = post("a", -1, { kind: "approval", approval: { approvalId: "1", kind: "exec", summary: "", choices: [] } });
  const state = { theme: "dark", messages: [waiting, ...posts("a", 300), ...posts("b", 5)] };
  const store = quotaStore(20000);
  assert.equal(persistState(store, "k", state), "trimmed");
  const saved = JSON.parse(store.data.get("k"));
  assert.equal(saved.theme, "dark");
  assert.equal(saved.messages[0].id, "a--1");
  assert.equal(saved.messages.filter((m) => m.chatId === "b").length, 5);
  assert.equal(saved.messages.filter((m) => m.chatId === "a").at(-1).id, "a-299");
  assert.equal(state.messages.length, 306);
  assert.equal(persistState(quotaStore(1e6), "k", state), "ok");
});

test("a save that cannot fit at all keeps the previous copy and reports failure", () => {
  const store = quotaStore(100, { k: "previous" });
  assert.equal(persistState(store, "k", { messages: posts("a", 20) }), "failed");
  assert.equal(store.data.get("k"), "previous");
});

test("unreadable state is moved aside even when both copies do not fit", () => {
  for (const limit of [1000, 12]) {
    const store = quotaStore(limit, { k: "{broken" });
    setAsideDamagedState(store, "k");
    assert.equal(store.data.get(damagedKey("k")), "{broken");
  }
  const empty = quotaStore(100);
  setAsideDamagedState(empty, "k");
  assert.equal(empty.data.size, 0);
});

test("trimming keeps order and counts activity separately", () => {
  const rows = [post("a", 0), post("a", 1, { kind: "activity" }), post("a", 2), post("a", 3, { kind: "activity" })];
  assert.deepEqual(trimMessages(rows, { posts: 1, activity: 1 }).map((m) => m.ts), [2, 3]);
});

test("notifies once per chat for new cards and for chats that went idle", () => {
  const snap = (pending, busy) => ({ pending: new Map(Object.entries(pending)), busyChats: busyChatIds(busy) });
  const prev = snap({ a: ["1"] }, { "a:x": true, "b:x": true, "b:y": true });
  const next = snap({ a: ["1", "2", "3"], c: ["9"] }, { "a:x": false, "b:x": false, "b:y": true });
  assert.deepEqual(notifyChanges(prev, next), {
    waiting: [{ chatId: "a", messageId: "3" }, { chatId: "c", messageId: "9" }], finished: ["a"],
  });
  assert.deepEqual(notifyChanges(next, next), { waiting: [], finished: [] });
});

test("message search finds posts newest first, skips non-posts and deleted chats, and caps results", () => {
  const chats = [{ id: "a", title: "Parser", projectId: null, dmAgent: null }];
  const find = (messages, query) => searchMessages(messages, chats, query, "ja", () => "Claude");
  const messages = [
    { id: "1", chatId: "a", kind: "user", text: "空文字で parse が落ちる" },
    { id: "2", chatId: "a", kind: "agent", agentId: "c", text: `${"長い前置き。".repeat(20)}ＰＡＲＳＥ を直しました parse` },
    { id: "3", chatId: "a", kind: "activity", text: "parse" },
    { id: "4", chatId: "gone", kind: "user", text: "parse" },
  ];
  const found = find(messages, "Parse");
  assert.deepEqual(found.map((e) => e.target.messageId), ["2", "1"]);
  assert.match(found[0].title, /^….*parse/);
  assert.equal(found[0].detail, "Parser · Claude");
  assert.deepEqual(find(messages, "parse 落ちる").map((e) => e.target.messageId), ["1"]);
  assert.deepEqual(find(messages, "p"), []);
  assert.equal(find(Array.from({ length: 100 }, (_, i) => ({ id: `${i}`, chatId: "a", kind: "user", text: "parse" })), "parse").length, MESSAGE_RESULT_LIMIT);
});
