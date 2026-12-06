import { test } from "node:test";
import assert from "node:assert/strict";
import {
  beginTurnSend,
  cancelTurnSend,
  clearTurnSendKeys,
  createTurnSendTracker,
  finishTurnSend,
  handleTerminalTurnEvent,
  noteSessionStartedDuringSend,
} from "../src/turn-delivery.ts";

test("turn.failed from idle timeout or status check flushes immediately when no send is in flight", () => {
  const tracker = createTurnSendTracker();
  const key = "chat-1:codex";

  // Simulate normal running turn after session_send resolved earlier.
  const tok = beginTurnSend(tracker, key);
  assert.equal(finishTurnSend(tracker, key, tok), "keep-busy");

  // Watchdog turn.failed arrives -> clears busy and flushes coalesced pendingNotify immediately.
  assert.equal(handleTerminalTurnEvent(tracker, key), "flush-now");
});

test("post-resume reattach recovery turn.failed before session.started does not prematurely clear busy, turnTrigger, relayMarks, or flush into new turn", () => {
  const tracker = createTurnSendTracker();
  const key = "chat-1:codex";
  const turnTrigger = new Map([[key, { msgId: "m-trig", name: "Claude", excerpt: "hi" }]]);
  const relayMarks = new Set([key]);
  let flushed = 0;

  const onTerminal = () => {
    if (handleTerminalTurnEvent(tracker, key) === "flush-now") {
      relayMarks.delete(key);
      turnTrigger.delete(key);
      flushed += 1;
    }
  };

  // session_send (dispatched as session.resume -> reattach -> start_turn) begins.
  const tok = beginTurnSend(tracker, key);

  // 1. reattach detects previous turn had turn_aborted and emits turn.failed BEFORE session.started.
  onTerminal();
  assert.equal(flushed, 0);
  // Pre-resume turn.failed must NOT clobber t2's turnTrigger or relayMarks!
  assert.equal(turnTrigger.has(key), true);
  assert.equal(relayMarks.has(key), true);

  // 2. reattach emits session.started(resumed=true), resetting pre-resume terminal marker.
  assert.equal(noteSessionStartedDuringSend(tracker, key), true);

  // 3. start_turn launches the new turn and session_send resolves -> keep busy=true!
  assert.equal(finishTurnSend(tracker, key, tok), "keep-busy");
  assert.equal(turnTrigger.has(key), true);
  assert.equal(relayMarks.has(key), true);
  assert.equal(flushed, 0);

  // 4. When the new turn later ends (via turn.failed timeout or turn.completed), cleanup + flush fire!
  onTerminal();
  assert.equal(flushed, 1);
  assert.equal(turnTrigger.has(key), false);
  assert.equal(relayMarks.has(key), false);
});

test("ultra-fast turn completing before session_send resolves (no session.started after) flushes on send resolve", () => {
  const tracker = createTurnSendTracker();
  const key = "chat-2:codex";

  const tok = beginTurnSend(tracker, key);
  // No session.started arrived between terminal event and send resolve.
  assert.equal(handleTerminalTurnEvent(tracker, key), "defer");
  assert.equal(finishTurnSend(tracker, key, tok), "flush-now");
});

test("post-resume start_turn failure after session.started still flushes when session_send returns", () => {
  const tracker = createTurnSendTracker();
  const key = "chat-3:codex";

  const tok = beginTurnSend(tracker, key);
  // Pre-resume recovery closes t1
  assert.equal(handleTerminalTurnEvent(tracker, key), "defer");
  // session.started(resumed=true)
  assert.equal(noteSessionStartedDuringSend(tracker, key), true);
  // start_turn immediately throws AdapterError and emits turn.failed for t2
  assert.equal(handleTerminalTurnEvent(tracker, key), "defer");
  // op_resume returns {} -> finishTurnSend must flush!
  assert.equal(finishTurnSend(tracker, key, tok), "flush-now");
});

test("cancelTurnSend and clearTurnSendKeys clean up aborted sends and respect token ownership", () => {
  const tracker = createTurnSendTracker();
  const tok1 = beginTurnSend(tracker, "chat-4:codex");
  const tok2 = beginTurnSend(tracker, "chat-4:codex");

  // Stale token cannot cancel or finish newer send
  assert.equal(cancelTurnSend(tracker, "chat-4:codex", tok1), false);
  assert.equal(finishTurnSend(tracker, "chat-4:codex", tok1), "keep-busy");
  assert.equal(tracker.inFlight.has("chat-4:codex"), true);

  assert.equal(cancelTurnSend(tracker, "chat-4:codex", tok2), true);
  assert.equal(tracker.inFlight.has("chat-4:codex"), false);

  beginTurnSend(tracker, "chat-del:codex");
  beginTurnSend(tracker, "chat-keep:codex");
  clearTurnSendKeys(tracker, (k) => k.startsWith("chat-del:"));
  assert.equal(tracker.inFlight.has("chat-del:codex"), false);
  assert.equal(tracker.inFlight.has("chat-keep:codex"), true);
});
