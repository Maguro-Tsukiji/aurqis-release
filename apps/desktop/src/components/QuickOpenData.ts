import type { Lang } from "../i18n";
import type { RemotePeerConfig, RemotePeerRuntime, PeerChat, PeerProject } from "../remote/types";

export type QuickOpenTarget =
  | { kind: "chat"; peerId: string | null; chatId: string }
  | { kind: "project"; peerId: string | null; projectId: string }
  | { kind: "action"; action: "newThread" | "settings" | "theme" };

type Chat = Pick<PeerChat, "id" | "title" | "projectId" | "dmAgent" | "archived">;
type Project = Pick<PeerProject, "id" | "name" | "folder" | "archived">;

export interface QuickOpenSource {
  lang: Lang;
  chats: Chat[];
  projects: Project[];
  localAgentName: (id: string) => string;
  peers: RemotePeerConfig[];
  remoteStates: Record<string, RemotePeerRuntime>;
  canNewThread?: boolean;
}

export const quickOpenText = {
  ja: {
    title: "クイックオープン", search: "スレッド、プロジェクト、コマンドを検索",
    close: "閉じる", results: "検索結果", empty: "一致する項目がありません",
    local: "このマシン", thread: "スレッド", dm: "DM", project: "プロジェクト",
    action: "コマンド", newThread: "新規スレッド", settings: "設定を開く", theme: "テーマを選択",
    offline: "オフライン", archived: "アーカイブ", untitled: "無題のスレッド",
    move: "選択", open: "開く",
  },
  en: {
    title: "Quick open", search: "Search threads, projects, and commands",
    close: "Close", results: "Search results", empty: "No matching results",
    local: "This machine", thread: "Thread", dm: "DM", project: "Project",
    action: "Command", newThread: "New thread", settings: "Open settings", theme: "Choose theme",
    offline: "Offline", archived: "Archived", untitled: "Untitled thread",
    move: "Select", open: "Open",
  },
};

interface QuickOpenEntry {
  key: string;
  target: QuickOpenTarget;
  title: string;
  category: string;
  detail: string;
  titleKey: string;
  searchKey: string;
}

export const normalizeSearchText = (text: string) => text.normalize("NFKC").trim().toLowerCase();

export function buildQuickOpenEntries(source: QuickOpenSource): QuickOpenEntry[] {
  const words = quickOpenText[source.lang];
  const entries: QuickOpenEntry[] = [];
  function add(target: QuickOpenTarget, title: string, category: string, detail: string, aliases: string[]) {
    entries.push({
      key: JSON.stringify(target), target, title, category, detail, titleKey: normalizeSearchText(title),
      searchKey: normalizeSearchText([title, category, detail, ...aliases].join(" ")),
    });
  }
  for (const action of ["newThread", "settings", "theme"] as const) {
    if (action === "newThread" && source.canNewThread === false) continue;
    add({ kind: "action", action }, words[action], words.action, "", [
      quickOpenText.en[action], quickOpenText.ja[action],
      action === "newThread" ? "新しいスレッド new chat" : action === "theme" ? "appearance dark light テーマ" : "preferences 設定",
    ]);
  }
  function addWorkspace(
    peerId: string | null, host: string, hostAlias: string, offline: boolean,
    projects: Project[], chats: Chat[], agentName: (id: string) => string,
  ) {
    const projectById = new Map(projects.map((project) => [project.id, project]));
    function detail(place: string, archived?: boolean) {
      return [host, place, offline && words.offline, archived && words.archived].filter(Boolean).join(" · ");
    }
    for (const chat of chats) {
      const project = chat.projectId ? projectById.get(chat.projectId) : undefined;
      const agent = chat.dmAgent ? agentName(chat.dmAgent) : "";
      const title = chat.title || agent || words.untitled;
      // A DM's stored title may have been customized or still contain the agent's old name.
      const place = [agent && !title.includes(agent) && agent, project?.name].filter(Boolean).join(" · ");
      add({ kind: "chat", peerId, chatId: chat.id }, title,
        chat.dmAgent ? words.dm : words.thread, detail(place, chat.archived || project?.archived),
        [hostAlias, chat.dmAgent || "", agent, project?.folder || "", chat.dmAgent ? "direct message 個別" : "thread スレッド"]);
    }
    for (const project of projects) {
      add({ kind: "project", peerId, projectId: project.id }, project.name, words.project,
        detail(project.folder, project.archived), [hostAlias, "project プロジェクト"]);
    }
  }
  addWorkspace(null, words.local, "local ローカル", false, source.projects, source.chats, source.localAgentName);
  for (const peer of source.peers) {
    const runtime = source.remoteStates[peer.id];
    if (!runtime?.summary) continue;
    const { projects, chats, agents } = runtime.summary;
    const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
    const hostName = runtime.hostInfo?.name || "";
    addWorkspace(peer.id, peer.label || hostName || peer.id, hostName, runtime.status !== "online",
      projects, chats, (id) => agentNames.get(id) || id);
  }
  return entries;
}

export function searchQuickOpen<Entry extends { titleKey: string; searchKey: string }>(entries: Entry[], query: string): Entry[] {
  const text = normalizeSearchText(query);
  if (!text) return entries;
  const tokens = text.split(/\s+/);
  // Prefer names over host/path matches and preserve input order within each tier.
  const exact: Entry[] = [];
  const prefix: Entry[] = [];
  const title: Entry[] = [];
  const other: Entry[] = [];
  for (const entry of entries) {
    if (!tokens.every((token) => entry.searchKey.includes(token))) continue;
    if (entry.titleKey === text) exact.push(entry);
    else if (entry.titleKey.startsWith(text)) prefix.push(entry);
    else if (tokens.every((token) => entry.titleKey.includes(token))) title.push(entry);
    else other.push(entry);
  }
  return [...exact, ...prefix, ...title, ...other];
}

export function quickOpenShortcut(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode">) {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !event.isComposing
    && event.keyCode !== 229 && event.key.toLowerCase() === "k";
}
