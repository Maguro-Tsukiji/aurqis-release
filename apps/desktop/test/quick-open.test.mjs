import assert from "node:assert/strict";
import { test } from "node:test";
import { buildQuickOpenEntries, quickOpenShortcut, searchQuickOpen } from "../src/components/QuickOpenData.ts";

const projects = [{ id: "p", name: "Orion", folder: "/work/orion" }];
const chats = [
  { id: "c", title: "Logs", projectId: "p", dmAgent: null },
  { id: "dm", title: "Code review", projectId: null, dmAgent: "agent-1" },
];
const source = {
  lang: "ja", projects, chats, localAgentName: () => "Claude",
  peers: [{ id: "win", label: "Lab PC" }, { id: "empty", label: "Empty host" }],
  remoteStates: {
    win: { hostInfo: { name: "Dawn" }, status: "offline", summary: {
      projects: [{ ...projects[0], folder: "D:\\work\\orion", archived: true }], chats,
      agents: [{ id: "agent-1", name: "Atlas" }],
    } },
    empty: { status: "offline" },
    removed: { status: "online", summary: { projects, chats, agents: [] } },
  },
};

test("identical host-relative IDs retain separate chat, project and DM destinations", () => {
  const entries = buildQuickOpenEntries(source);
  assert.equal(new Set(entries.map((entry) => entry.key)).size, entries.length);
  assert.deepEqual(searchQuickOpen(entries, "ＬＯＧＳ").map((e) => e.target), [
    { kind: "chat", peerId: null, chatId: "c" }, { kind: "chat", peerId: "win", chatId: "c" },
  ]);
  const [project] = searchQuickOpen(entries, "project LAB d:\\work");
  assert.deepEqual(project.target, { kind: "project", peerId: "win", projectId: "p" });
  assert.match(project.detail, /Lab PC.*オフライン.*アーカイブ/);
  assert.deepEqual(searchQuickOpen(entries, "atlas dawn dm").map((e) => e.target),
    [{ kind: "chat", peerId: "win", chatId: "dm" }]);
  assert.deepEqual(searchQuickOpen(entries, "claude DM").map((e) => e.target),
    [{ kind: "chat", peerId: null, chatId: "dm" }]);
  assert.deepEqual(searchQuickOpen(entries, "empty host"), []);
});

test("matches names before path/host context and requires every query word", () => {
  const entries = buildQuickOpenEntries({
    ...source, lang: "en",
    chats: [...chats, { id: "2", title: "Orion migration", projectId: "p" }],
  });
  const hits = searchQuickOpen(entries, "orion");
  assert.equal(hits[0].target.kind, "project");
  assert.equal(hits[1].target.kind, "project");
  assert.equal(hits[2].target.chatId, "2");
  assert.equal(hits.at(-1).title, "Logs");
  assert.deepEqual(searchQuickOpen(entries, "orion unknown"), []);
  assert.equal(searchQuickOpen(entries, "    "), entries);
});

test("bilingual command aliases and actions remain usable without a remote connection", () => {
  const entries = buildQuickOpenEntries({ ...source, canNewThread: false, lang: "en" });
  assert.deepEqual(searchQuickOpen(entries, "テーマ")[0].target, { kind: "action", action: "theme" });
  assert.equal(searchQuickOpen(entries, "preferences")[0].title, "Open settings");
  assert.equal(searchQuickOpen(entries, "new chat").length, 0);
  const [create] = searchQuickOpen(buildQuickOpenEntries(source), "NEW CHAT");
  assert.deepEqual(create.target, { kind: "action", action: "newThread" });
});

test("recognizes the platform shortcuts while leaving Japanese IME and other modifiers alone", () => {
  const base = { key: "k", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 75 };
  assert.ok(quickOpenShortcut({ ...base, metaKey: true }));
  assert.ok(quickOpenShortcut({ ...base, ctrlKey: true, key: "K" }));
  assert.equal(quickOpenShortcut(base), false);
  for (const change of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }, { shiftKey: true }, { key: "a" }]) {
    assert.equal(quickOpenShortcut({ ...base, ctrlKey: true, ...change }), false);
  }
});
