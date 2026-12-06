import assert from "node:assert/strict";
import { test } from "node:test";
import { updatePeerProject } from "../src/remote/projects.ts";

const state = {
  projects: [{ id: "old", name: "Existing", folder: "C:\\Work\\Repo", collapsed: true }],
  chats: [{ id: "thread", projectId: "old", cwd: "C:\\Work\\Repo", sessions: { agent: "session" } },
    { id: "other", projectId: null }],
  openTabs: { home: ["other"], old: ["thread"] },
  activeTabByWs: { home: "other", old: "thread" },
  activeWorkspace: "old", activeChatId: "thread",
};
const update = (cmd, from = state) => updatePeerProject(from, cmd, "new");

test("project creation validates identity, trims inputs, and retains existing projects", () => {
  for (const [name, folder] of [[" ", "/new"], ["new", ""], ["another", "c:/work/repo/"]]) {
    const result = update({ type: "create-project", name, folder });
    assert.ok(result.error);
    assert.equal(result.state, state);
  }
  const { projectId, state: result } = update({ type: "create-project", name: " Existing ", folder: " /other/repo " });
  assert.equal(projectId, "new");
  assert.equal(result.projects[0], state.projects[0]);
  assert.deepEqual(result.projects[1], { id: "new", name: "Existing", folder: "/other/repo", archived: false, collapsed: false });
});

test("renaming and archiving preserve legacy metadata, restoring and malformed requests", () => {
  const cmd = { type: "archive-project", projectId: "old", archived: true };
  const renamed = update({ type: "rename-project", projectId: "old", name: " Board " }).state;
  assert.deepEqual(renamed.projects[0], { ...state.projects[0], name: "Board" });
  const archived = update(cmd, renamed).state;
  assert.equal(archived.projects[0].archived, true);
  const restored = update({ ...cmd, archived: false }, archived).state;
  assert.equal(restored.projects[0].archived, false);
  assert.equal(restored.chats, state.chats);
  for (const invalid of [{ ...cmd, archived: "false" }, { type: "rename-project", projectId: "old", name: " " },
    { type: "delete-project", projectId: "missing" }]) {
    assert.ok(update(invalid).error);
    assert.equal(update(invalid).state, state);
  }
});

test("deleting a project retains conversations, sessions, active tab and other workspaces", () => {
  const { state: result } = update({ type: "delete-project", projectId: "old" });
  assert.deepEqual(result.projects, []);
  assert.deepEqual(result.chats[0], { ...state.chats[0], projectId: null });
  assert.equal(result.chats[1], state.chats[1]);
  assert.equal(result.activeWorkspace, "home");
  assert.equal(result.activeChatId, "thread");
  assert.deepEqual(result.activeTabByWs, { home: "thread" });
  assert.deepEqual(result.openTabs, { home: ["other", "thread"] });
  const inactive = update({ type: "delete-project", projectId: "old" }, {
    ...state, activeWorkspace: "home", activeChatId: "other",
  }).state;
  assert.equal(inactive.activeChatId, "other");
  assert.deepEqual(inactive.activeTabByWs, { home: "other" });
});
