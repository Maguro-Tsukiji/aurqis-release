import { restoreRightPane } from "./right-tabs";
import type { ComposerAttachment } from "./composer-attachments";
import { setAsideDamagedState } from "./persist";
import { pruneOrphanMessagesFromUiState } from "./chat-cleanup";
import type { ChatThread, LegacySecrets, Msg, ResolvedComposerAttachmentPayload, UiState } from "./types";
import { HOME_WS, LEGACY_KEY, STORE_KEY, USER_MARKER, attachmentUrlCache, defaultState, wsOfChat } from "./helpers";

export function toComposerAttachment(res: ResolvedComposerAttachmentPayload): ComposerAttachment {
  if (res.kind === "image" && res.id && res.dataUrl) {
    attachmentUrlCache.set(res.id, res.dataUrl);
    return {
      key: `img:${res.path || res.id}`,
      kind: "image",
      id: res.id,
      name: res.name,
      mime: res.mime ?? "image/png",
      path: res.path,
      dataUrl: res.dataUrl,
    };
  }
  return {
    key: `file:${res.path}`,
    kind: "file",
    name: res.name,
    path: res.path,
    ext: res.ext,
    isDir: res.isDir,
  };
}

export function readBlobAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("failed to read clipboard binary"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("failed to read clipboard binary"));
    reader.readAsDataURL(file);
  });
}

export function formatMsgBodyForAgent(m: Msg): string {
  const text = m.text.trim();
  const lines: string[] = [];
  if (m.attachments?.length) {
    for (const a of m.attachments) {
      lines.push(a.path ? `- [画像] ${a.name}: ${a.path}` : `- [画像] ${a.name}`);
    }
  }
  if (m.files?.length) {
    for (const f of m.files) {
      lines.push(`- [${f.isDir ? "フォルダ" : "ファイル"}] ${f.name}: ${f.path}`);
    }
  }
  if (lines.length === 0) return m.text;
  const block = `【添付ファイル】\n${lines.join("\n")}`;
  return text ? `${text}\n\n${block}` : block;
}

export const CHAT_MSG_CAP = 300;
export const CHAT_ACTIVITY_CAP = 120;
export function capMessages(msgs: Msg[]): Msg[] {
  if (msgs.length <= CHAT_MSG_CAP + CHAT_ACTIVITY_CAP) return msgs;
  const convo = new Map<string, number>();
  const act = new Map<string, number>();
  const keep = new Set<string>();
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    const isAct = m.kind === "activity";
    const map = isAct ? act : convo;
    const cap = isAct ? CHAT_ACTIVITY_CAP : CHAT_MSG_CAP;
    const n = (map.get(m.chatId) ?? 0) + 1;
    map.set(m.chatId, n);
    if (n <= cap) keep.add(m.id);
  }
  return msgs.filter((m) => keep.has(m.id));
}

// Item 109: parse a thread transcript file (the format
// transcriptEntry writes) back into messages, to restore posts
// the retention cap evicted. Author ids come from the file's
// own participants line when present, else from the
// caller-provided display-name map. Duplicate ids in the file
// (a known item 90 migration artifact) collapse to one post.
// The local user's display name. Renamable in Settings >
// Account; the historical default is baked into old

export function parseTranscript(text: string, chatId: string, nameToId: Map<string, string>, userNames: string[]): Msg[] {
  const map = new Map(nameToId);
  const partLine = text.match(/^参加者: (.+)$/m);
  if (partLine) {
    for (const m of partLine[1].matchAll(/([^、]+)（@([a-z0-9-]+)）/g)) map.set(m[1].trim(), m[2]);
  }
  const out: Msg[] = [];
  const seen = new Set<string>();
  // Two header forms: current (with a <!-- msg:id --> marker)
  // and legacy (pre-item-90 files have no marker). Legacy posts
  // get a stable synthetic id hashed from time + author + body,
  // so re-restoring never duplicates them.
  const re = /^## \[(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})\] (?:(.+?) <!-- msg:([A-Za-z0-9-]+) -->|(.+?))\n\n/gm;
  let match: RegExpExecArray | null;
  let prev: { ts: number; author: string; id: string | null; bodyStart: number } | null = null;
  const flush = (bodyEnd: number) => {
    if (!prev) return;
    let body = text.slice(prev.bodyStart, bodyEnd).replace(/\s+$/, "");
    body = body.replace(/\n\n（画像添付: [^）]*）$/, "");
    const author = prev.author.replace(/（.+への返信）$/, "");
    let id = prev.id;
    if (!id) {
      let h = 5381;
      const seed = `${prev.ts}|${author}|${body}`;
      for (let i = 0; i < seed.length; i++) h = ((h * 33) ^ seed.charCodeAt(i)) >>> 0;
      id = `restored-${h.toString(36)}`;
    }
    if (seen.has(id)) { prev = null; return; }
    seen.add(id);
    if (author === USER_MARKER || userNames.includes(author)) {
      out.push({ id, chatId, kind: "user", text: body, ts: prev.ts });
    } else {
      const agentId = map.get(author);
      if (agentId) out.push({ id, chatId, kind: "agent", text: body, ts: prev.ts, agentId });
    }
    prev = null;
  };
  while ((match = re.exec(text)) !== null) {
    flush(match.index);
    const [, y, mo, d, h, mi, s, authorMarked, id, authorLegacy] = match;
    prev = { ts: new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime(), author: authorMarked ?? authorLegacy, id: id ?? null, bodyStart: match.index + match[0].length };
  }
  flush(text.length);
  return out;
}

export function sanitizeUiForStorage(ui: UiState): UiState {
  const { decisionCreds: _dropCreds, appTabs: _appViews, closedRightTabs: _closedTabs, ...rest } = ui as UiState & { decisionCreds?: unknown };
  if (rest.mobileRelay && "homeSecret" in rest.mobileRelay) {
    const { homeSecret: _dropSecret, ...cleanRelay } = rest.mobileRelay as NonNullable<UiState["mobileRelay"]> & { homeSecret?: unknown };
    return { ...rest, mobileRelay: cleanRelay };
  }
  return rest;
}

export function extractLegacySecrets(obj: unknown): { decisionCreds?: Record<string, Record<string, string>>; homeSecret?: string } {
  if (!obj || typeof obj !== "object") return {};
  const rec = obj as Record<string, unknown>;
  let decisionCreds: Record<string, Record<string, string>> | undefined;
  if (rec.decisionCreds && typeof rec.decisionCreds === "object") {
    const cleaned: Record<string, Record<string, string>> = {};
    for (const [adapterId, map] of Object.entries(rec.decisionCreds as Record<string, unknown>)) {
      const id = adapterId.trim();
      if (!id || !map || typeof map !== "object") continue;
      const entries: Record<string, string> = {};
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        const key = k.trim();
        if (key && typeof v === "string" && v.trim()) entries[key] = v.trim();
      }
      if (Object.keys(entries).length > 0) cleaned[id] = entries;
    }
    if (Object.keys(cleaned).length > 0) decisionCreds = cleaned;
  }
  let homeSecret: string | undefined;
  if (rec.mobileRelay && typeof rec.mobileRelay === "object") {
    const hs = (rec.mobileRelay as Record<string, unknown>).homeSecret;
    if (typeof hs === "string" && hs.trim()) homeSecret = hs.trim();
  }
  return { decisionCreds, homeSecret };
}

export function loadInitialState(): { ui: UiState; legacySecrets: LegacySecrets; damaged?: boolean } {
  let hasLegacyKey = false;
  try { hasLegacyKey = localStorage.getItem(LEGACY_KEY) !== null; } catch { /* ignore */ }
  let damaged = false;
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      damaged = true;
      const p = JSON.parse(raw) as UiState;
      if (Array.isArray(p.projects) && Array.isArray(p.chats)) {
        const legacySecrets: LegacySecrets = { ...extractLegacySecrets(p), hasLegacyKey };
        const merged = sanitizeUiForStorage({ ...defaultState(), lang: "ja", ...p });
        const migrated = pruneOrphanMessagesFromUiState(merged).state;
        if (Array.isArray(migrated.messages)) migrated.messages = capMessages(migrated.messages);
        return { ui: restoreRightPane(migrated), legacySecrets };
      }
    }
  } catch { /* fall through to LEGACY_KEY */ }
  if (damaged) {
    try { setAsideDamagedState(localStorage, STORE_KEY); } catch { /* storage unavailable */ }
  }
  try {
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy) {
      const p = JSON.parse(legacy) as Partial<UiState> & { chats?: ChatThread[] };
      const legacySecrets: LegacySecrets = { ...extractLegacySecrets(p), hasLegacyKey: true };
      const base: UiState = { ...defaultState(), lang: "ja" };
      if (Array.isArray(p.projects) && p.projects.length) base.projects = p.projects;
      if (Array.isArray(p.chats)) base.chats = p.chats;
      if (Array.isArray(p.messages)) base.messages = p.messages;
      if (p.theme) base.theme = p.theme;
      if (p.activeChatId) {
        base.activeChatId = p.activeChatId;
        const chat = base.chats.find((c) => c.id === p.activeChatId);
        const ws = chat ? wsOfChat(chat) : HOME_WS;
        base.activeWorkspace = ws;
        base.openTabs = { [ws]: [p.activeChatId] };
        base.activeTabByWs = { [ws]: p.activeChatId };
      }
      const migrated = pruneOrphanMessagesFromUiState(sanitizeUiForStorage(base)).state;
      if (Array.isArray(migrated.messages)) migrated.messages = capMessages(migrated.messages);
      return { ui: restoreRightPane(migrated), legacySecrets, damaged };
    }
  } catch { /* fall through */ }
  return { ui: restoreRightPane(defaultState()), legacySecrets: { hasLegacyKey: false }, damaged };
}
