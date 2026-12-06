export interface TerminalScope {
  peerId?: string;
  chatId?: string;
  projectId?: string | null;
  cwd?: string;
}

export const terminalScopeKey = ({ peerId, chatId, projectId }: TerminalScope): string =>
  peerId ? JSON.stringify(["remote", peerId, chatId ? "chat" : "project", chatId ?? projectId ?? null]) : JSON.stringify(["local", chatId]);

export interface TermInstance {
  id: number;
  cwd: string;
  title?: string;
  exited?: boolean;
  unread?: boolean;
}

interface TerminalTabs {
  instances: TermInstance[];
  activeId: number;
  nextId: number;
  split: [number, number] | null;
}

export const emptyTerminalTabs = (): TerminalTabs => ({ instances: [], activeId: 0, nextId: 1, split: null });

type Action =
  | { type: "add" | "ensure" | "split"; cwd: string }
  | { type: "select" | "close"; id: number }
  | { type: "rename"; id: number; title: string }
  | { type: "unread" | "exited"; id: number; value: boolean };

function select(state: TerminalTabs, id: number): TerminalTabs {
  if (id === state.activeId) return state;
  let split = state.split;
  if (split && !split.includes(id)) split = split[0] === state.activeId ? [id, split[1]] : [split[0], id];
  return { ...state, activeId: id, split };
}

export function terminalTabs(state: TerminalTabs, action: Action): TerminalTabs {
  switch (action.type) {
    case "ensure":
      return state.instances.length ? state : terminalTabs(state, { type: "add", cwd: action.cwd });
    case "add": {
      const id = state.nextId;
      return { ...select(state, id), instances: [...state.instances, { id, cwd: action.cwd }], nextId: id + 1 };
    }
    case "split": {
      if (state.split) return { ...state, split: null };
      if (!state.instances.length) return state;
      const other = state.instances.find(term => term.id !== state.activeId);
      const next = other ? state : terminalTabs(state, { type: "add", cwd: action.cwd });
      const right = other?.id ?? next.activeId;
      return { ...next, activeId: right, split: [state.activeId, right] };
    }
    case "select":
      return state.instances.some(term => term.id === action.id) ? select(state, action.id) : state;
    case "close": {
      const index = state.instances.findIndex(term => term.id === action.id);
      if (index < 0) return state;
      const instances = state.instances.filter(term => term.id !== action.id);
      const survivor = state.split?.find(id => id !== action.id);
      const split = state.split?.includes(action.id) ? null : state.split;
      const activeId = state.activeId === action.id ? survivor ?? instances[Math.min(index, instances.length - 1)]?.id ?? 0 : state.activeId;
      return { ...state, instances, split, activeId };
    }
    default: {
      const term = state.instances.find(instance => instance.id === action.id);
      if (!term) return state;
      const key = action.type === "rename" ? "title" : action.type;
      const value = action.type === "rename" ? action.title.trim().slice(0, 80) || undefined : action.value;
      if (term[key] === value) return state;
      return { ...state, instances: state.instances.map(instance => instance === term ? { ...term, [key]: value } : instance) };
    }
  }
}

// Match a complete loopback authority. A suffix such as localhost.example or @another-host is not a local link.
export const terminalLinkPattern = /\bhttps?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?=[/?#\s"'()<>{}\x60]|$)(?:[/?#][^\s"'()<>{}\\\x60]*[^\s"',.!?():<>{}\\\x60]|\/)?/i;

export function terminalLinkUrl(raw: string, peerUrl?: string): string | null {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    if (!/^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/i.test(url.hostname)) return null;
    if (peerUrl !== undefined) {
      const peer = new URL(peerUrl);
      if (!["ws:", "wss:", "http:", "https:"].includes(peer.protocol) || !peer.hostname) return null;
      url.hostname = peer.hostname;
    } else if (url.hostname === "0.0.0.0") url.hostname = "localhost";
    return url.href;
  } catch {
    return null;
  }
}
