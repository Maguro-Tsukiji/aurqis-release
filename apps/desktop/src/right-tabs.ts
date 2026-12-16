import { normalizeExternalHttpUrl } from "@aurqis2/ui/chat-links";
import type { AppTabState, BrowserRightTabId, BrowserTabState, ClosedRightTab, FileTabState, FixedRightTabKind, RightTabKind, UiState } from "./types";

export const DEFAULT_BROWSER_URL = "https://www.google.com/";
const HISTORY_LIMIT = 50;
export const DEFAULT_RIGHT_TABS: FixedRightTabKind[] = ["tasks", "diff", "usage", "github"];
const FIXED_TABS: FixedRightTabKind[] = [...DEFAULT_RIGHT_TABS, "issues", "activity", "info", "project-files", "artifacts"];
export const supportsBrowserPane = typeof window !== "undefined"
  && Boolean(window.webkit?.messageHandlers?.probe || window.__AURQIS_WINDOWS_UNDERLAY__);
export const ALL_RIGHT_TABS: RightTabKind[] = supportsBrowserPane ? [...FIXED_TABS, "browser"] : [...FIXED_TABS];

export function isBrowserRightTab(tab: RightTabKind | null | undefined): tab is "browser" | BrowserRightTabId {
  return tab === "browser" || (typeof tab === "string" && tab.startsWith("browser:"));
}

export function browserTabIdOf(tab: RightTabKind): string | null {
  if (tab === "browser") return "default";
  return isBrowserRightTab(tab) ? tab.slice("browser:".length) || null : null;
}

export function isBrowserUnderlayActive(
  rightOpen: boolean,
  activeRightTab: RightTabKind | null,
  browserTabs?: Record<string, BrowserTabState>,
  supported = supportsBrowserPane,
): boolean {
  if (!supported || !rightOpen || !activeRightTab) return false;
  const id = browserTabIdOf(activeRightTab);
  return Boolean(id && browserTabs?.[id]);
}

export function makeBrowserRightTab(id: string): BrowserRightTabId {
  return `browser:${id}`;
}

export function normalizeRightTab(value: unknown, supported = supportsBrowserPane): RightTabKind | null {
  if (value === "files") return "diff";
  if (typeof value !== "string") return null;
  if (FIXED_TABS.includes(value as FixedRightTabKind)) return value as FixedRightTabKind;
  if (/^(?:newtab|file|app):[a-zA-Z0-9_-]+$/.test(value)) return value as RightTabKind;
  if (!supported) return null;
  if (value === "browser") return "browser:default";
  if (value.startsWith("browser:") && value.slice("browser:".length).trim()) return value as BrowserRightTabId;
  return null;
}

export function sanitizeRightTabs(raw: unknown, supported = supportsBrowserPane): RightTabKind[] {
  if (!Array.isArray(raw)) return [...DEFAULT_RIGHT_TABS];
  const tabs = new Set<RightTabKind>();
  for (const item of raw) {
    const tab = normalizeRightTab(item, supported);
    if (tab) tabs.add(tab);
  }
  return [...tabs];
}

export function resolveActiveRightTab(tabs: RightTabKind[], rawActive: unknown, supported = supportsBrowserPane): RightTabKind | null {
  const active = normalizeRightTab(rawActive, supported);
  if (active && tabs.includes(active)) return active;
  if (rawActive === undefined && tabs.includes("diff")) return "diff";
  return tabs.find((tab) => supported || !isBrowserRightTab(tab)) ?? null;
}

function initialBrowserTab(id: string, url = DEFAULT_BROWSER_URL): BrowserTabState {
  return { id, url, history: [url], historyIndex: 0 };
}

function normalizeBrowserTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Match whole Unicode code points so a long title cannot end in half an emoji.
  return value.trim().replace(/\s+/gu, " ").match(/^.{1,256}/u)?.[0].trimEnd();
}

function restoreBrowserTab(id: string, raw: unknown): BrowserTabState {
  const saved = raw && typeof raw === "object" ? raw as Partial<BrowserTabState> : {};
  const current = typeof saved.url === "string" ? normalizeExternalHttpUrl(saved.url) : null;
  const initial = initialBrowserTab(id, current ?? DEFAULT_BROWSER_URL);
  const title = current && normalizeBrowserTitle(saved.title);
  if (title) initial.title = title;
  if (!Array.isArray(saved.history)) return initial;

  const history: string[] = [];
  const savedIndex = Number.isInteger(saved.historyIndex) ? Math.max(0, saved.historyIndex!) : saved.history.length - 1;
  let index = 0;
  for (const [position, entry] of saved.history.entries()) {
    const url = typeof entry === "string" ? normalizeExternalHttpUrl(entry) : null;
    if (!url) continue;
    if (history.at(-1) !== url) history.push(url);
    if (position <= savedIndex) index = history.length - 1;
  }
  if (current && history[index] !== current) {
    index = history.lastIndexOf(current);
    if (index === -1) { history.push(current); index = history.length - 1; }
  }
  if (!history.length) return initial;
  // Retain the selected entry even if an oversized forward history was saved.
  const start = Math.min(index, Math.max(0, history.length - HISTORY_LIMIT));
  return { ...initial, url: history[index], history: history.slice(start, start + HISTORY_LIMIT), historyIndex: index - start };
}

function validProjectFile(file: FileTabState | undefined): file is FileTabState {
  if (!file || typeof file.root !== "string" || file.root.includes("\0") ||
      !/^(?:\/|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(file.root)) return false;
  if (file.peerId !== null && (typeof file.peerId !== "string" || !file.peerId.trim())) return false;
  if (typeof file.path !== "string" || /[\\\0]/.test(file.path) || /^[a-z]:[\\/]/i.test(file.path)) return false;
  return file.path.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function fileTarget(file: FileTabState): string {
  return JSON.stringify([file.peerId, file.root, file.path]);
}

export function restoreRightPane(ui: UiState, supported = supportsBrowserPane): UiState {
  // Keep browser history on disk when the same profile is used without a native host.
  // The UI separately derives its visible tabs with the current capability.
  const fileTabs: Record<string, FileTabState> = Object.create(null);
  const targets = new Map<string,string>();
  const canonical = new Map<RightTabKind, RightTabKind>();
  const rightTabs = sanitizeRightTabs(ui.rightTabs, true).filter(tab => {
    if (tab.startsWith("app:")) return false; // App resources are scoped to this runtime.
    if (!tab.startsWith("file:")) return true;
    const id = tab.slice(5);
    const file = ui.fileTabs?.[id];
    if (!validProjectFile(file)) return false;
    const target = fileTarget(file);
    const existing = targets.get(target);
    if (existing) {
      canonical.set(tab, `file:${existing}`);
      return false;
    }
    targets.set(target,id);
    fileTabs[id] = {id, root:file.root, path:file.path, peerId:file.peerId};
    return true;
  });
  const visible = supported ? rightTabs : rightTabs.filter((tab) => !isBrowserRightTab(tab));
  const entries: [string, BrowserTabState][] = [];
  for (const tab of rightTabs) {
    const id = browserTabIdOf(tab);
    if (id !== null) entries.push([id, restoreBrowserTab(id, ui.browserTabs?.[id])]);
  }
  const pins = new Set(Array.isArray(ui.pinnedRightTabs) ? ui.pinnedRightTabs.map(tab => canonical.get(tab) ?? tab) : []);
  const preview = ui.previewFileId ? canonical.get(`file:${ui.previewFileId}`)?.slice(5) ?? ui.previewFileId : null;
  const active = ui.activeRightTab ? canonical.get(ui.activeRightTab) ?? ui.activeRightTab : ui.activeRightTab;
  return {
    ...ui, rightTabs, activeRightTab: resolveActiveRightTab(rightTabs, active, true),
    browserTabs: Object.fromEntries(entries), fileTabs,
    pinnedRightTabs: rightTabs.filter(tab => pins.has(tab)),
    previewFileId: preview && fileTabs[preview] && !pins.has(`file:${preview}`) ? preview : null,
    closedRightTabs: [], appTabs: {},
    rightExpanded: ui.rightOpen && visible.length > 0 && ui.rightExpanded === true,
  };
}

export type RightTabAction =
  | { type: "new-browser"; id: string; url?: string }
  | { type: "file"; file: FileTabState; permanent: boolean }
  | { type: "app"; id: string; view: AppTabState }
  | { type: "reopen" }
  | { type: "reorder"; tab: RightTabKind; target: RightTabKind }
  | { type: "pin"; tab: RightTabKind }
  | { type: "open"; tab: RightTabKind; ensureOpen?: boolean; fromLauncher?: boolean }
  | { type: "close" | "close-others" | "close-left" | "close-right"; tab: RightTabKind }
  | { type: "hide" }
  | { type: "title"; id: string; url: string; title: string }
  | { type: "navigate"; id: string; url: string }
  | { type: "history"; id: string; delta: -1 | 1 };

function updateBrowserHistory(tab: BrowserTabState, action: Extract<RightTabAction, { type: "navigate" | "history" }>): BrowserTabState {
  if (action.type === "history") {
    const index = tab.historyIndex + action.delta;
    if (index < 0 || index >= tab.history.length) return tab;
    return { ...tab, historyIndex: index, url: tab.history[index] };
  }
  const url = normalizeExternalHttpUrl(action.url);
  if (!url) return tab;
  if (url === tab.url && tab.historyIndex === tab.history.length - 1) return tab;
  const history = tab.history.slice(0, tab.historyIndex + 1);
  if (history.at(-1) !== url) history.push(url);
  const capped = history.slice(-HISTORY_LIMIT);
  return { ...tab, url, history: capped, historyIndex: capped.length - 1 };
}

function updateBrowserTitle(tab: BrowserTabState, url: string, value: string): BrowserTabState {
  if (tab.url !== url) return tab;
  const title = normalizeBrowserTitle(value);
  if (tab.title === title) return tab;
  const next = { ...tab };
  if (title) next.title = title;
  else delete next.title;
  return next;
}

export function reduceRightTabs(ui: UiState, action: RightTabAction, supported = supportsBrowserPane): UiState {
  if (action.type === "hide") return { ...ui, rightOpen: false, rightExpanded: false };
  const tabs = sanitizeRightTabs(ui.rightTabs, true);
  const browserTabs = ui.browserTabs ?? {};
  if (action.type === "history" || action.type === "navigate" || action.type === "title") {
    if (!supported || !tabs.includes(makeBrowserRightTab(action.id)) || !Object.hasOwn(browserTabs, action.id)) return ui;
    const tab = browserTabs[action.id];
    const next = action.type === "title" ? updateBrowserTitle(tab, action.url, action.title) : updateBrowserHistory(tab, action);
    if (next.url !== tab.url) delete next.title;
    return next === tab ? ui : { ...ui, browserTabs: { ...browserTabs, [action.id]: next } };
  }
  if (action.type === "reopen") return reopenRightTab(ui, tabs, supported);
  if (action.type === "file" || action.type === "app" || action.type === "new-browser" || action.type === "open") {
    return openRightPaneTab(ui, action, tabs, supported);
  }
  const tab = normalizeRightTab(action.tab, supported);
  if (!tab || !tabs.includes(tab)) return ui;
  if (action.type === "pin") {
    const pins = ui.pinnedRightTabs ?? [];
    return { ...ui, pinnedRightTabs: pins.includes(tab) ? pins.filter(item => item !== tab) : [...pins, tab],
      previewFileId: tab === `file:${ui.previewFileId}` ? null : ui.previewFileId };
  }
  if (action.type === "reorder") {
    const target = tabs.indexOf(action.target);
    if (target < 0 || tab === action.target) return ui;
    const rightTabs = tabs.filter(t => t !== tab);
    rightTabs.splice(target, 0, tab);
    return { ...ui, rightTabs };
  }
  return closeRightPaneTabs(ui, action, tabs, tab, supported);
}

function reopenRightTab(ui: UiState, tabs: RightTabKind[], supported: boolean): UiState {
  const history = ui.closedRightTabs ?? [];
  let index = history.length - 1;
  while (index >= 0 && (tabs.includes(history[index].tab) || !normalizeRightTab(history[index].tab, supported))) index--;
  if (index === -1) return ui;
  const item = history[index];
  const rightTabs = [...tabs];
  rightTabs.splice(Math.min(item.index, tabs.length), 0, item.tab);
  return { ...ui, rightTabs, activeRightTab: item.tab, rightOpen: true,
    browserTabs: item.browser ? { ...ui.browserTabs, [item.browser.id]: item.browser } : ui.browserTabs,
    fileTabs: item.file ? { ...ui.fileTabs, [item.file.id]: item.file } : ui.fileTabs,
    previewFileId: item.preview && item.file ? item.file.id : ui.previewFileId,
    appTabs: item.app ? { ...ui.appTabs, [item.tab.slice(4)]: item.app } : ui.appTabs,
    closedRightTabs: history.filter((_, i) => i !== index) };
}

type OpenTabAction = Extract<RightTabAction, {type: "file" | "app" | "new-browser" | "open"}>;

function openRightPaneTab(ui: UiState, action: OpenTabAction, tabs: RightTabKind[], supported: boolean): UiState {
  const files = ui.fileTabs ?? {}, browserTabs = ui.browserTabs ?? {}, apps = ui.appTabs ?? {};
  const active = ui.activeRightTab;
  let tab: RightTabKind;
  let nextFiles = files, nextBrowsers = browserTabs, nextApps = apps;
  let closedRightTabs = ui.closedRightTabs;
  let preview = ui.previewFileId;
  let replace: RightTabKind | undefined;
  if (action.type === "file") {
    if (!validProjectFile(action.file)) return ui;
    const target = fileTarget(action.file);
    const file = Object.values(files).find(f => fileTarget(f) === target);
    if (closedRightTabs?.length) closedRightTabs = closedRightTabs.filter(item => !item.file || fileTarget(item.file) !== target);
    tab = `file:${file?.id ?? action.file.id}`;
    if (!file) {
      nextFiles = { ...files };
      if (!action.permanent && preview) {
        replace = `file:${preview}`;
        delete nextFiles[preview];
      }
      nextFiles[action.file.id] = action.file;
      if (!action.permanent) preview = action.file.id;
    } else if (action.permanent && preview === file.id) preview = null;
  } else if (action.type === "app") {
    tab = `app:${action.id}`;
    nextApps = { ...apps, [action.id]: action.view };
  } else {
    const normalized = normalizeRightTab(action.type === "open" ? action.tab : makeBrowserRightTab(action.id), supported);
    if (!normalized) return ui;
    tab = normalized;
    if (action.type === "open" && tab === active && tabs.includes(tab) && (!action.ensureOpen || ui.rightOpen)) return ui;
    const id = browserTabIdOf(tab);
    if (id && !Object.hasOwn(browserTabs, id)) {
      const url = action.type === "new-browser" && action.url ? normalizeExternalHttpUrl(action.url) : DEFAULT_BROWSER_URL;
      if (!url) return ui;
      nextBrowsers = { ...browserTabs, [id]: initialBrowserTab(id, url) };
    }
  }
  // A selection made on the launcher uses its slot, like an address bar in a new tab.
  const launcher = (action.type !== "open" || action.fromLauncher) && active?.startsWith("newtab:") && !ui.pinnedRightTabs?.includes(active) && !tab.startsWith("newtab:") ? active : null;
  const slot = tabs.indexOf(replace ?? launcher ?? tab);
  const rightTabs = tabs.filter(t => t !== replace && t !== launcher);
  if (!rightTabs.includes(tab)) rightTabs.splice(slot < 0 ? rightTabs.length : Math.min(slot, rightTabs.length), 0, tab);
  return { ...ui, rightTabs, activeRightTab: tab, rightOpen: action.type !== "open" || action.ensureOpen || ui.rightOpen,
    browserTabs: nextBrowsers, fileTabs: nextFiles, previewFileId: preview, appTabs: nextApps, closedRightTabs };
}

function closeRightPaneTabs(ui: UiState, action: Extract<RightTabAction, {type: "close" | "close-left" | "close-right" | "close-others"}>, tabs: RightTabKind[], tab: RightTabKind, supported: boolean): UiState {
  const visible = supported ? tabs : tabs.filter(entry => !isBrowserRightTab(entry));
  const index = tabs.indexOf(tab);
  const protectedTabs = new Set(ui.pinnedRightTabs);
  const removed = new Set<RightTabKind>();
  tabs.forEach((entry, position) => {
    if (protectedTabs.has(entry) || (!supported && isBrowserRightTab(entry))) return;
    switch (action.type) {
      case "close": if (entry === tab) removed.add(entry); break;
      case "close-others": if (entry !== tab) removed.add(entry); break;
      case "close-left": if (position < index) removed.add(entry); break;
      case "close-right": if (position > index) removed.add(entry); break;
    }
  });
  if (!removed.size) return ui;
  const rightTabs = tabs.filter(entry => !removed.has(entry));
  const remaining = supported ? rightTabs : rightTabs.filter(entry => !isBrowserRightTab(entry));
  const oldActive = resolveActiveRightTab(visible, ui.activeRightTab, supported);
  const nextBrowsers = { ...ui.browserTabs }, nextFiles = { ...ui.fileTabs }, nextApps = { ...ui.appTabs };
  const closed: ClosedRightTab[] = [];
  tabs.forEach((entry, position) => {
    if (!removed.has(entry)) return;
    const item: ClosedRightTab = { tab: entry, index: position };
    const id = browserTabIdOf(entry);
    if (id) { item.browser = nextBrowsers[id]; delete nextBrowsers[id]; }
    if (entry.startsWith("file:")) {
      const fileId = entry.slice(5);
      item.file = nextFiles[fileId];
      if (fileId === ui.previewFileId) item.preview = true;
      delete nextFiles[fileId];
    }
    if (entry.startsWith("app:")) { item.app = nextApps[entry.slice(4)]; delete nextApps[entry.slice(4)]; }
    closed.push(item);
  });
  return { ...ui, rightTabs, browserTabs: nextBrowsers, fileTabs: nextFiles, appTabs: nextApps,
    previewFileId: ui.previewFileId && nextFiles[ui.previewFileId] ? ui.previewFileId : null,
    closedRightTabs: [...(ui.closedRightTabs ?? []), ...closed.reverse()].slice(-20),
    activeRightTab: action.type !== "close" ? tab : oldActive && remaining.includes(oldActive) ? oldActive
      : remaining[Math.min(visible.indexOf(oldActive ?? tab), remaining.length - 1)] ?? remaining[0] ?? null,
    rightOpen: ui.rightOpen && remaining.length > 0,
    rightExpanded: Boolean(ui.rightExpanded && ui.rightOpen && remaining.length),
  };
}
