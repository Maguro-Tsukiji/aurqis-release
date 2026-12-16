import assert from "node:assert/strict";
import { test } from "node:test";
import { checkpointBefore, forkMessages } from "../src/thread-history.ts";

const msg = (id, kind, extra = {}) => ({ id, chatId: "c1", kind, text: id, ts: 1, ...extra });

test("the checkpoint for a reply is the one taken when its turn began", () => {
  const points = [{ id: 100, kind: "turn" }, { id: 200, kind: "turn" }, { id: 300, kind: "restore" }];
  assert.equal(checkpointBefore(points, 250).id, 200);
  assert.equal(checkpointBefore(points, 200).id, 200);
  assert.equal(checkpointBefore(points, 99), undefined);
  assert.equal(checkpointBefore([], 500), undefined);
});

test("a fork keeps the posts up to the chosen one and nothing tied to the old sessions", () => {
  let n = 0;
  const copy = forkMessages([
    msg("u1", "user"),
    msg("other", "user", { chatId: "c2" }),
    msg("act", "activity"),
    msg("a1", "agent", { agentId: "codex", sessionId: "s1", reactions: { "👍": ["user"] }, replyTo: { msgId: "u1", name: "me", excerpt: "u1" } }),
    msg("card", "approval", { approval: { approvalId: "x", kind: "exec", summary: "", choices: [] } }),
    msg("a2", "agent", { agentId: "codex", replyTo: { msgId: "gone", name: "me", excerpt: "" } }),
    msg("u2", "user"),
  ], { chatId: "c1", untilId: "a2" }, "c9", () => `n${++n}`);
  assert.deepEqual(copy.map((m) => [m.id, m.text, m.chatId]), [["n1", "u1", "c9"], ["n2", "a1", "c9"], ["n3", "a2", "c9"]]);
  assert.equal(copy[1].replyTo.msgId, "n1");
  assert.equal("sessionId" in copy[1] || "reactions" in copy[1] || "replyTo" in copy[2], false);
});

test("a fork from an unknown post copies nothing", () => {
  assert.deepEqual(forkMessages([msg("u1", "user")], { chatId: "c1", untilId: "zz" }, "c9", () => "n"), []);
});
