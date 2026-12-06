import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTerminalTabs, terminalLinkPattern, terminalLinkUrl, terminalScopeKey, terminalTabs } from "../src/terminal-tabs.ts";

const initial = () => terminalTabs(emptyTerminalTabs(), { type: "ensure", cwd: "/one" });
const add = (state, cwd = "/two") => terminalTabs(state, { type: "add", cwd });
const split = state => terminalTabs(state, { type: "split", cwd: "/split" });
const select = (state, id) => terminalTabs(state, { type: "select", id });
const close = (state, id) => terminalTabs(state, { type: "close", id });

test("thread, peer, project and home shell scopes remain distinct even for overlapping IDs", () => {
  const scopes = [{ chatId: "x" }, { peerId: "a", chatId: "x" }, { peerId: "b", chatId: "x" },
    { peerId: "a", projectId: "x" }, { peerId: "a", projectId: null }, { peerId: 'a","chat",', projectId: "x" }];
  assert.equal(new Set(scopes.map(terminalScopeKey)).size, scopes.length);
  assert.equal(terminalScopeKey(scopes[1]), terminalScopeKey({ ...scopes[1], projectId: "different", cwd: "/new" }));
});

test("switching and closing preserve other shells, names and per-instance working directories", () => {
  let state = add(initial());
  state = terminalTabs(state, { type: "rename", id: 1, title: "  dev server  " });
  state = terminalTabs(state, { type: "unread", id: 1, value: true });
  state = terminalTabs(state, { type: "exited", id: 2, value: true });
  assert.equal(terminalTabs(state, { type: "ensure", cwd: "/other" }), state);
  assert.deepEqual(select(state, 1).instances, [{ id: 1, cwd: "/one", title: "dev server", unread: true }, { id: 2, cwd: "/two", exited: true }]);
  assert.equal(close(state, 2).activeId, 1);
  assert.equal(close(close(state, 2), 1).instances.length, 0);
  assert.equal(add(close(close(state, 2), 1)).activeId, 3);
});

test("split reuses an existing shell or creates a sibling; replacing one slot keeps the other running", () => {
  let state = split(initial());
  assert.deepEqual(state.split, [1,2]);
  state = add(state, "/three");
  assert.deepEqual(state.split, [1,3]);
  assert.deepEqual(select(state, 2).split, [1,2]);
  assert.deepEqual(select(state, 1).split, [1,3]);
  assert.deepEqual(select(select(state, 1), 2).split, [2,3]);
  const closedBackground = close(state, 2);
  assert.deepEqual(closedBackground.split, [1,3]);
  assert.equal(close(state, 3).activeId, 1);
  assert.equal(close(state, 1).activeId, 3);
  assert.equal(close(state, 1).split, null);
  const unsplit = split(state);
  assert.equal(unsplit.split, null);
  assert.equal(unsplit.instances, state.instances);
  assert.equal(split(unsplit).instances, state.instances);
});

test("terminal links accept complete loopback web URLs and preserve the port, path and query on the selected remote", () => {
  assert.equal(terminalLinkUrl("http://localhost:3000/foo?q=1#top"), "http://localhost:3000/foo?q=1#top");
  assert.equal(terminalLinkUrl("http://0.0.0.0:5173/"), "http://localhost:5173/");
  assert.equal(terminalLinkUrl("http://[::1]:5000/a", "wss://peer.example:18420/ws"), "http://peer.example:5000/a");
  assert.equal(terminalLinkUrl("https://127.0.0.3:8080/q?x=2", "ws://[fd00::1]:7/ws"), "https://[fd00::1]:8080/q?x=2");
  assert.equal(terminalLinkUrl("http://localhost:5000", "invalid"), null);
  for (const value of ["https://localhost.evil.com/a", "http://localhost@other.invalid:90", "file://localhost/"]) {
    assert.equal(terminalLinkUrl(value), null);
    assert.equal(terminalLinkPattern.test(value), false);
  }
  const output = "Local: http://localhost:5173/test?q=1 and http://[::1]:3000/";
  assert.deepEqual([...output.matchAll(new RegExp(terminalLinkPattern.source, "gi"))].map(match => match[0]),
    ["http://localhost:5173/test?q=1", "http://[::1]:3000/"]);
});
