import { t } from "../i18n.ts";
import type { Project, UiState } from "../types";

export type ProjectCommand =
  | { type: "create-project"; name: string; folder: string }
  | { type: "rename-project"; projectId: string; name: string }
  | { type: "archive-project"; projectId: string; archived: boolean }
  | { type: "delete-project"; projectId: string };

type ProjectUpdate = { state: UiState; projectId: string } | { state: UiState; error: string };

function folderKey(folder: string): string {
  const windowsPath = /^(?:[a-z]:[\\/]|\\\\)/i.test(folder);
  const path = windowsPath ? folder.replace(/\\/g, "/").toLowerCase() : folder;
  return path.replace(/\/+$/, "") || "/";
}

export function updatePeerProject(state: UiState, cmd: Record<string, unknown>, newId: string): ProjectUpdate {
  const name = typeof cmd.name === "string" ? cmd.name.trim() : "";
  if (cmd.type === "create-project") {
    const folder = typeof cmd.folder === "string" ? cmd.folder.trim() : "";
    if (!folder || !name) return { state, error: t("名前とフォルダを指定してください") };
    if (state.projects.some((p) => folderKey(p.folder) === folderKey(folder))) {
      return { state, error: t("このフォルダは登録済みです") };
    }
    const project: Project = { id: newId, folder, name, archived: false, collapsed: false };
    return { state: { ...state, projects: [...state.projects, project] }, projectId: newId };
  }
  const project = state.projects.find((p) => p.id === cmd.projectId);
  if (!project) return { state, error: t("プロジェクトが見つかりません") };
  const projectId = project.id;
  if (cmd.type === "delete-project") {
    const { [projectId]: oldTabs = [], ...openTabs } = state.openTabs;
    const { [projectId]: oldActive, ...activeTabByWs } = state.activeTabByWs;
    if (oldTabs.length) openTabs.home = [...new Set([...(openTabs.home ?? []), ...oldTabs])];
    const wasActive = state.activeWorkspace === projectId;
    if (wasActive) activeTabByWs.home = oldActive ?? state.activeChatId;
    return {
      projectId,
      state: {
        ...state, openTabs, activeTabByWs, activeWorkspace: wasActive ? "home" : state.activeWorkspace,
        projects: state.projects.filter((p) => p.id !== projectId),
        chats: state.chats.map((c) => c.projectId === projectId ? { ...c, projectId: null } : c),
      },
    };
  }
  let patch: Partial<Project>;
  if (cmd.type === "rename-project" && name) patch = { name };
  else if (cmd.type === "archive-project" && typeof cmd.archived === "boolean") patch = { archived: cmd.archived };
  else return { state, error: t("プロジェクトの変更内容が無効です") };
  return { state: { ...state, projects: state.projects.map((p) => p.id === projectId ? { ...p, ...patch } : p) }, projectId };
}
