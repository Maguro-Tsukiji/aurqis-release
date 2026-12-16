import { tr } from "./i18n";
/* Multi-host Tailnet direct WebSocket manager for AURQIS Mobile PWA.
   Each enabled SavedHost maintains an independent concurrent WebSocket
   connection to its desktop's peer_host server (directly or via Tailscale
   Serve wss://). Legacy Cloudflare phone-relay connections are shelved. */

export const HOSTS_STORAGE_KEY = "aurqis2-mobile-hosts-v2";
const LEGACY_LINK_KEY = "aurqis2-mobile-link";
const LEGACY_DISMISSED_KEY = "aurqis2-mobile-legacy-dismissed";
const BACKOFF_MS = [2000, 4000, 8000, 15000] as const;
const PING_INTERVAL_MS = 20_000;
const PAIR_TIMEOUT_MS = 12_000;
const CONNECT_TIMEOUT_MS = 12_000;

export interface SavedHost {
  id: string;
  name: string;
  wsUrl: string;
  deviceId: string;
  token: string;
  deviceName: string;
  hostId?: string;
  os?: string;
  enabled: boolean;
}

export type HostConnStatus =
  | "disabled"
  | "connecting"
  | "online"
  | "offline"
  | "kicked"
  | "auth-error";

export interface PeerAvatarFrame {
  scale: number;
  x: number;
  y: number;
}

export interface PeerHostInfo {
  id: string;
  name: string;
  os?: string;
  version?: string;
  defaultRoot?: string;
}

export interface PeerModelInfo {
  id: string;
  label?: string;
  efforts?: string[];
  defaultEffort?: string | null;
  isDefault?: boolean;
}

export interface PeerCredentialInfo {
  key: string;
  label: string;
  secret?: boolean;
  set: boolean;
}

export interface PeerRateLimitWindow {
  key: string;
  remaining: number;
  resetsAt?: number | null;
}

export interface PeerAgent {
  id: string;
  adapterId?: string;
  name: string;
  baseName: string;
  off: boolean;
  model: string | null;
  effort: string | null;
  approval: string;
  execAllow: boolean;
  models: PeerModelInfo[];
  credentials?: PeerCredentialInfo[];
  solo: boolean;
  rateLimits: { windows: PeerRateLimitWindow[] } | null;
}

export interface PeerProject {
  id: string;
  name: string;
  folder: string;
  archived?: boolean;
}

export interface PeerChat {
  id: string;
  title: string;
  projectId: string | null;
  dmAgent: string | null;
  cwd: string;
  role: string;
  participants: string[];
  sessionAgents: string[];
  pinned?: boolean;
  archived?: boolean;
  createdAt: number;
  pending: number;
  status: { k: string; d?: string };
  busyAgents: string[];
  decisionLog?: string[];
  awaitingDecision?: { byAgentId: string; summary: string; at: number } | null;
  lastMessage?: { text: string; ts: number; agentId?: string | null };
}

export interface PeerPolicyTask {
  title: string;
  agentId: string;
  dependsOn: number[];
}

export interface PeerRunTask {
  title: string;
  agentId: string;
  dependsOn: number[];
  status: "queued" | "running" | "done" | "failed";
  sessionId?: string;
  log: string[];
}

export interface PeerThreadRun {
  id: string;
  chatId: string;
  coordinatorId: string;
  request: string;
  approach?: string;
  phase: "triage" | "propose" | "deliberate" | "synthesize" | "policy" | "executing" | "done";
  awaiting: string[];
  proposals: Record<string, string>;
  opinions: Record<string, string>;
  tasks: PeerRunTask[];
  createdAt: number;
}

export interface PeerMsg {
  id: string;
  chatId: string;
  kind: "user" | "agent" | "activity" | "approval" | "system" | "changes" | "policy";
  text: string;
  ts: number;
  streaming?: boolean;
  agentId?: string;
  sessionId?: string;
  approval?: {
    approvalId: string;
    kind: string;
    summary: string;
    detail?: string;
    choices: string[];
    decision?: string;
  };
  changes?: {
    sessionId: string;
    files: string[];
    stat: string;
    shortStat: string;
    ahead: number;
    decision?: string;
    prUrl?: string;
  };
  policy?: {
    runId: string;
    approach: string;
    tasks: PeerPolicyTask[];
    state: "pending" | "running" | "done" | "cancelled";
  };
  attachments?: {
    id?: string;
    name: string;
    mime?: string;
    dataUrl?: string;
  }[];
  replyTo?: {
    msgId: string;
    agentId?: string;
    name: string;
    excerpt: string;
  };
  reactions?: Record<string, string[]>;
}

export interface PeerContextEfficiencyStats {
  deltaDeliveries: number;
  fullDeliveries: number;
  deltaCharsSent: number;
  estimatedFullChars: number;
  savedChars: number;
  compactRoleOmissions: number;
  updatedAt: number;
}

export interface PeerSummary {
  projects: PeerProject[];
  chats: PeerChat[];
  agents: PeerAgent[];
  runs?: Record<string, PeerThreadRun>;
  usageTotals?: Record<string, { in: number; out: number; cache: number }>;
  contextEfficiency?: Record<string, PeerContextEfficiencyStats>;
  rateLimits?: Record<string, { windows: PeerRateLimitWindow[]; at: number }>;
  sessionPrefs?: Record<string, { model?: string; effort?: string }>;
}

export interface HostRuntime {
  status: HostConnStatus;
  error?: string;
  hostInfo?: PeerHostInfo;
  summary?: PeerSummary;
  messagesByChat: Record<string, PeerMsg[]>;
  avatars: Record<string, string>;
  avatarFrames: Record<string, PeerAvatarFrame>;
  lastUpdatedAt?: number;
}

export interface HostSelection {
  hostId: string;
  chatId: string;
}

export interface ParsedPairInput {
  wsUrl: string;
  code: string | null;
  name: string | null;
  mixedContent: boolean;
  error: string | null;
}

export interface HashPairPrefill {
  wsUrl: string;
  code: string;
  name: string;
}

export interface ChatCreatedEvent {
  hostId: string;
  chatId: string;
  projectId?: string | null;
  requestId?: string;
}

export function isHttpsOrigin(): boolean {
  return typeof location !== "undefined" && location.protocol === "https:";
}

export function isMixedContentWs(wsUrl: string): boolean {
  return isHttpsOrigin() && wsUrl.trim().toLowerCase().startsWith("ws://");
}

export function mixedContentWarningMessage(): string {
  return tr("現在このページは HTTPS で開かれているため、暗号化されていない ws:// には接続できません。デスクトップの「設定 → 共有とリモート」で Tailscale Serve（HTTPS / wss://）を有効にし、wss:// の URL を使用してください。");
}

function makeHostId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `host-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Normalize user-supplied or pairing-link WebSocket URLs.
 *  Accepts wss://, ws://, https://, http://, aurqiss://, aurqis://, or bare host[:port]. */
export function normalizeWsUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  let candidate: string;
  if (/^aurqiss:\/\//i.test(trimmed)) {
    candidate = `wss://${trimmed.slice("aurqiss://".length)}`;
  } else if (/^aurqis:\/\//i.test(trimmed)) {
    candidate = `ws://${trimmed.slice("aurqis://".length)}`;
  } else if (/^https:\/\//i.test(trimmed)) {
    candidate = `wss://${trimmed.slice("https://".length)}`;
  } else if (/^http:\/\//i.test(trimmed)) {
    candidate = `ws://${trimmed.slice("http://".length)}`;
  } else if (/^wss?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    // Reject unsupported schemes (e.g. ftp://, file://).
    return "";
  } else {
    // Bare MagicDNS hostname without explicit port defaults to wss:// (Tailscale Serve).
    const hostPart = trimmed.split("/")[0]?.split("?")[0] ?? "";
    const looksLikeTsNetNoPort = /\.ts\.net\.?$/i.test(hostPart) && !hostPart.includes(":");
    candidate = `${looksLikeTsNetNoPort ? "wss" : "ws"}://${trimmed}`;
  }

  try {
    const u = new URL(candidate);
    if (u.protocol !== "ws:" && u.protocol !== "wss:") return "";
    if (u.username || u.password || !u.hostname) return "";
    if (!u.pathname || u.pathname === "/") u.pathname = "/ws";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return "";
  }
}

/** Parse either a raw URL, aurqis:// / aurqiss:// pairing URI, or a full mobile #u=...&c=...&n=... link. */
export function parsePairInput(raw: string): ParsedPairInput {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { wsUrl: "", code: null, name: null, mixedContent: false, error: null };
  }

  // Handle pasted full mobile pairing URL containing #u=...&c=...&n=...
  if (/^https?:\/\//i.test(trimmed) && trimmed.includes("#")) {
    try {
      const full = new URL(trimmed);
      const hp = new URLSearchParams(full.hash.replace(/^#/, ""));
      const rawU = hp.get("u")?.trim() ?? "";
      const rawC = hp.get("c")?.replace(/\D/g, "").slice(0, 6) ?? "";
      const rawN = hp.get("n")?.trim() ?? "";
      if (rawU || rawC || rawN) {
        const wsUrl = normalizeWsUrl(rawU);
        if (!wsUrl) {
          return {
            wsUrl: "",
            code: rawC || null,
            name: rawN || null,
            mixedContent: false,
            error: tr("リンク内の接続先 URL を認識できませんでした"),
          };
        }
        return {
          wsUrl,
          code: rawC || null,
          name: rawN || null,
          mixedContent: isMixedContentWs(wsUrl),
          error: null,
        };
      }
    } catch { /* fall through to normal parsing */ }
  }

  let probe = trimmed;
  if (/^aurqiss:\/\//i.test(trimmed)) probe = `wss://${trimmed.slice("aurqiss://".length)}`;
  else if (/^aurqis:\/\//i.test(trimmed)) probe = `ws://${trimmed.slice("aurqis://".length)}`;
  else if (/^https:\/\//i.test(trimmed)) probe = `wss://${trimmed.slice("https://".length)}`;
  else if (/^http:\/\//i.test(trimmed)) probe = `ws://${trimmed.slice("http://".length)}`;
  else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    const hostPart = trimmed.split("/")[0]?.split("?")[0] ?? "";
    const looksLikeTsNetNoPort = /\.ts\.net\.?$/i.test(hostPart) && !hostPart.includes(":");
    probe = `${looksLikeTsNetNoPort ? "wss" : "ws"}://${trimmed}`;
  }

  let code: string | null = null;
  let name: string | null = null;
  try {
    const parsed = new URL(probe);
    const qCode = parsed.searchParams.get("code")?.replace(/\D/g, "").slice(0, 6) ?? "";
    const qName = parsed.searchParams.get("name")?.trim() ?? "";
    if (qCode) code = qCode;
    if (qName) name = qName;
  } catch { /* handled by normalizeWsUrl */ }

  const wsUrl = normalizeWsUrl(trimmed);
  if (!wsUrl) {
    return {
      wsUrl: "",
      code,
      name,
      mixedContent: false,
      error: tr("有効な接続先 URL（例: wss://mac.tail.ts.net/ws）を入力してください"),
    };
  }
  return {
    wsUrl,
    code,
    name,
    mixedContent: isMixedContentWs(wsUrl),
    error: null,
  };
}

/** Read and clear #u=<wsUrl>&c=<code>&n=<name> from the current URL hash. */
export function extractHashPairPrefill(): HashPairPrefill | null {
  if (typeof location === "undefined") return null;
  const rawHash = location.hash.replace(/^#/, "");
  if (!rawHash) return null;
  const params = new URLSearchParams(rawHash);
  const rawU = params.get("u")?.trim() ?? "";
  const rawC = params.get("c")?.replace(/\D/g, "").slice(0, 6) ?? "";
  const rawN = params.get("n")?.trim() ?? "";
  if (!rawU && !rawC && !rawN) return null;
  try {
    history.replaceState(null, "", location.pathname + location.search);
  } catch { /* noop */ }
  const normalized = normalizeWsUrl(rawU);
  return {
    wsUrl: normalized || rawU,
    code: rawC,
    name: rawN,
  };
}

export function loadSavedHosts(): SavedHost[] {
  try {
    const raw = localStorage.getItem(HOSTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: SavedHost[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const wsUrl = typeof r.wsUrl === "string" ? normalizeWsUrl(r.wsUrl) : "";
      const deviceId = typeof r.deviceId === "string" ? r.deviceId.trim() : "";
      const token = typeof r.token === "string" ? r.token.trim() : "";
      if (!wsUrl || !deviceId || !token) continue;
      out.push({
        id: typeof r.id === "string" && r.id.trim() ? r.id.trim() : makeHostId(),
        name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : fallbackNameFromUrl(wsUrl),
        wsUrl,
        deviceId,
        token,
        deviceName: typeof r.deviceName === "string" && r.deviceName.trim() ? r.deviceName.trim() : tr("スマホ"),
        ...(typeof r.hostId === "string" && r.hostId.trim() ? { hostId: r.hostId.trim() } : {}),
        ...(typeof r.os === "string" && r.os.trim() ? { os: r.os.trim() } : {}),
        enabled: r.enabled !== false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function saveHosts(hosts: SavedHost[]): void {
  try {
    localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(hosts));
  } catch { /* storage unavailable */ }
}

export function hasLegacyRelayCreds(): boolean {
  try {
    if (localStorage.getItem(LEGACY_DISMISSED_KEY) === "1") return false;
    const raw = localStorage.getItem(LEGACY_LINK_KEY);
    return Boolean(raw && raw.trim());
  } catch {
    return false;
  }
}

export function dismissLegacyRelayNotice(): void {
  try {
    localStorage.setItem(LEGACY_DISMISSED_KEY, "1");
  } catch { /* noop */ }
}

export function fallbackNameFromUrl(wsUrl: string): string {
  try {
    const u = new URL(wsUrl);
    return u.hostname.replace(/\.ts\.net$/i, "") || u.hostname;
  } catch {
    return tr("デスクトップ");
  }
}

export function formatOsLabel(os?: string): string {
  if (!os) return "";
  const lower = os.toLowerCase();
  if (lower === "macos" || lower === "darwin") return "macOS";
  if (lower === "windows" || lower === "win32") return "Windows";
  if (lower === "linux") return "Linux";
  return os;
}

export function createEmptyRuntime(status: HostConnStatus = "offline"): HostRuntime {
  return {
    status,
    messagesByChat: {},
    avatars: {},
    avatarFrames: {},
  };
}

export function hostStatusLabel(status: HostConnStatus): string {
  switch (status) {
    case "online": return tr("接続中");
    case "connecting": return tr("接続中…");
    case "offline": return tr("オフライン");
    case "kicked": return tr("切断");
    case "auth-error": return tr("認証エラー");
    case "disabled": return tr("無効");
  }
}

interface ManagedConn {
  hostId: string;
  wsUrl: string;
  ws: WebSocket | null;
  pingTimer: number | null;
  reconnectTimer: number | null;
  connectTimer: number | null;
  attempt: number;
  authed: boolean;
  stoppedPermanently: boolean;
  kickedReason: "disconnected" | "revoked" | null;
  authErrorReason: string | null;
  disposed: boolean;
}

export interface MultiHostSnapshot {
  hosts: SavedHost[];
  runtimes: Record<string, HostRuntime>;
}

export interface PushResultEvent {
  hostId: string;
  ok: boolean;
  test: boolean;
  error?: string;
}

export class MultiHostManager {
  private hosts: SavedHost[];
  private runtimes: Record<string, HostRuntime> = {};
  private conns = new Map<string, ManagedConn>();
  private listeners = new Set<() => void>();
  private pushResultListeners = new Set<(ev: PushResultEvent) => void>();
  private authedListeners = new Set<(hostId: string) => void>();
  private chatCreatedListeners = new Set<(ev: ChatCreatedEvent) => void>();
  private activeChat: HostSelection | null = null;
  private snapshot: MultiHostSnapshot;
  private started = false;
  private onBrowserOnline = () => this.kickReconnectOffline();
  private onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      this.kickReconnectOffline();
    }
  };

  constructor() {
    this.hosts = loadSavedHosts();
    for (const h of this.hosts) {
      this.runtimes[h.id] = createEmptyRuntime(h.enabled ? "connecting" : "disabled");
    }
    this.snapshot = { hosts: [...this.hosts], runtimes: { ...this.runtimes } };
  }

  getSnapshot = (): MultiHostSnapshot => this.snapshot;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  onChatCreated = (fn: (ev: ChatCreatedEvent) => void): (() => void) => {
    this.chatCreatedListeners.add(fn);
    return () => { this.chatCreatedListeners.delete(fn); };
  };

  onPushResult = (fn: (ev: PushResultEvent) => void): (() => void) => {
    this.pushResultListeners.add(fn);
    return () => { this.pushResultListeners.delete(fn); };
  };

  onAuthed = (fn: (hostId: string) => void): (() => void) => {
    this.authedListeners.add(fn);
    return () => { this.authedListeners.delete(fn); };
  };

  private emit(): void {
    this.snapshot = { hosts: [...this.hosts], runtimes: { ...this.runtimes } };
    for (const fn of this.listeners) fn();
  }

  private updateRuntime(hostId: string, updater: (prev: HostRuntime) => HostRuntime): void {
    const prev = this.runtimes[hostId] ?? createEmptyRuntime("offline");
    this.runtimes = { ...this.runtimes, [hostId]: updater(prev) };
    this.emit();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.onBrowserOnline);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
    for (const h of this.hosts) {
      if (h.enabled) this.connectHost(h);
    }
  }

  destroy(): void {
    this.started = false;
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onBrowserOnline);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    for (const id of [...this.conns.keys()]) {
      this.teardownConn(id);
    }
  }

  private kickReconnectOffline(): void {
    for (const h of this.hosts) {
      if (!h.enabled) continue;
      const rt = this.runtimes[h.id];
      const conn = this.conns.get(h.id);
      if (rt?.status === "offline" && conn && !conn.stoppedPermanently && !conn.ws) {
        if (conn.reconnectTimer !== null) {
          window.clearTimeout(conn.reconnectTimer);
          conn.reconnectTimer = null;
        }
        conn.attempt = 0;
        this.openSocket(h, conn);
      }
    }
  }

  setActiveChat(selection: HostSelection | null): void {
    const prev = this.activeChat;
    if (prev && prev.hostId === selection?.hostId && prev.chatId === selection?.chatId) return;
    if (prev) {
      this.send(prev.hostId, { type: "chat.unsubscribe", chatId: prev.chatId });
    }
    this.activeChat = selection ? { ...selection } : null;
    if (selection) {
      this.send(selection.hostId, { type: "chat.subscribe", chatId: selection.chatId });
    }
  }

  send(hostId: string, frame: Record<string, unknown>): boolean {
    const conn = this.conns.get(hostId);
    if (!conn || !conn.authed || !conn.ws || conn.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      conn.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  reconnectHost(hostId: string): void {
    const host = this.hosts.find((h) => h.id === hostId);
    if (!host) return;
    if (!host.enabled) {
      this.hosts = this.hosts.map((h) => (h.id === hostId ? { ...h, enabled: true } : h));
      saveHosts(this.hosts);
    }
    this.teardownConn(hostId);
    this.connectHost({ ...host, enabled: true });
  }

  setHostEnabled(hostId: string, enabled: boolean): void {
    const target = this.hosts.find((h) => h.id === hostId);
    if (!target) return;
    this.hosts = this.hosts.map((h) => (h.id === hostId ? { ...h, enabled } : h));
    saveHosts(this.hosts);
    if (!enabled) {
      this.teardownConn(hostId);
      this.updateRuntime(hostId, (prev) => ({ ...prev, status: "disabled", error: undefined }));
    } else {
      this.teardownConn(hostId);
      this.connectHost({ ...target, enabled: true });
    }
  }

  renameHost(hostId: string, name: string): void {
    const clean = name.trim();
    if (!clean) return;
    this.hosts = this.hosts.map((h) => (h.id === hostId ? { ...h, name: clean } : h));
    saveHosts(this.hosts);
    this.emit();
  }

  removeHost(hostId: string): void {
    if (this.activeChat?.hostId === hostId) {
      this.activeChat = null;
    }
    this.teardownConn(hostId);
    this.hosts = this.hosts.filter((h) => h.id !== hostId);
    saveHosts(this.hosts);
    const nextRuntimes = { ...this.runtimes };
    delete nextRuntimes[hostId];
    this.runtimes = nextRuntimes;
    this.emit();
  }

  async pairHost(opts: {
    rawUrl: string;
    code: string;
    deviceName: string;
    customName?: string;
  }): Promise<SavedHost> {
    const wsUrl = normalizeWsUrl(opts.rawUrl);
    if (!wsUrl) {
      throw new Error(tr("有効な接続先 URL（例: wss://mac.tail.ts.net/ws）を入力してください"));
    }
    if (isMixedContentWs(wsUrl)) {
      throw new Error(mixedContentWarningMessage());
    }
    const pin = opts.code.replace(/\D/g, "");
    if (!/^\d{6}$/.test(pin)) {
      throw new Error(tr("6桁のペアリングコードを入力してください"));
    }
    const devName = opts.deviceName.trim() || tr("スマホ");

    const authOk = await new Promise<{
      deviceId: string;
      token: string;
      host?: PeerHostInfo;
    }>((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        reject(new Error(tr("WebSocket を開けませんでした（URL または HTTPS 混在コンテンツ設定を確認してください）")));
        return;
      }

      let settled = false;
      const finish = (err?: Error, ok?: { deviceId: string; token: string; host?: PeerHostInfo }) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        try { ws.close(1000); } catch { /* noop */ }
        if (err) reject(err);
        else if (ok) resolve(ok);
      };

      const timer = window.setTimeout(() => {
        finish(new Error(tr("接続がタイムアウトしました。デスクトップの起動状態と Tailscale 接続を確認してください。")));
      }, PAIR_TIMEOUT_MS);

      ws.onopen = () => {
        try {
          ws.send(JSON.stringify({
            type: "auth",
            role: "pair",
            code: pin,
            deviceName: devName,
          }));
        } catch {
          finish(new Error(tr("認証フレームの送信に失敗しました")));
        }
      };

      ws.onmessage = (ev) => {
        let f: Record<string, unknown>;
        try { f = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
        if (f.type === "auth-ok" && typeof f.deviceId === "string" && typeof f.token === "string") {
          const hostObj = f.host && typeof f.host === "object" ? (f.host as PeerHostInfo) : undefined;
          finish(undefined, { deviceId: f.deviceId, token: f.token, host: hostObj });
        } else if (f.type === "auth-error") {
          const reason = typeof f.reason === "string" ? f.reason : "";
          const msg =
            reason === "wrong code" ? tr("コードが違います")
              : reason === "no active pairing code" ? tr("コードが発行されていないか、期限切れです")
                : reason || tr("ペアリングに失敗しました");
          finish(new Error(msg));
        }
      };

      ws.onerror = () => {
        finish(new Error(tr("デスクトップに接続できませんでした。URL・Tailscale・ホストの起動状態を確認してください。")));
      };

      ws.onclose = () => {
        finish(new Error(tr("ペアリング完了前に接続が閉じられました")));
      };
    });

    const remoteHostId = authOk.host?.id?.trim() || undefined;
    const remoteOs = authOk.host?.os?.trim() || undefined;
    const remoteHostName = authOk.host?.name?.trim() || "";
    const existing = this.hosts.find(
      (h) => (remoteHostId && h.hostId === remoteHostId) || normalizeWsUrl(h.wsUrl) === wsUrl,
    );

    const saved: SavedHost = existing
      ? {
          ...existing,
          name: opts.customName?.trim() || existing.name || remoteHostName || fallbackNameFromUrl(wsUrl),
          wsUrl,
          deviceId: authOk.deviceId,
          token: authOk.token,
          deviceName: devName,
          hostId: remoteHostId ?? existing.hostId,
          os: remoteOs ?? existing.os,
          enabled: true,
        }
      : {
          id: makeHostId(),
          name: opts.customName?.trim() || remoteHostName || fallbackNameFromUrl(wsUrl),
          wsUrl,
          deviceId: authOk.deviceId,
          token: authOk.token,
          deviceName: devName,
          ...(remoteHostId ? { hostId: remoteHostId } : {}),
          ...(remoteOs ? { os: remoteOs } : {}),
          enabled: true,
        };

    if (existing) {
      this.hosts = this.hosts.map((h) => (h.id === existing.id ? saved : h));
    } else {
      this.hosts = [...this.hosts, saved];
    }
    saveHosts(this.hosts);

    this.teardownConn(saved.id);
    if (!this.runtimes[saved.id]) {
      this.runtimes = { ...this.runtimes, [saved.id]: createEmptyRuntime("connecting") };
    }
    this.emit();
    if (this.started) {
      this.connectHost(saved);
    }
    return saved;
  }

  private teardownConn(hostId: string): void {
    const conn = this.conns.get(hostId);
    if (!conn) return;
    conn.disposed = true;
    conn.authed = false;
    if (conn.pingTimer !== null) window.clearInterval(conn.pingTimer);
    if (conn.reconnectTimer !== null) window.clearTimeout(conn.reconnectTimer);
    if (conn.connectTimer !== null) window.clearTimeout(conn.connectTimer);
    conn.pingTimer = null;
    conn.reconnectTimer = null;
    conn.connectTimer = null;
    try { conn.ws?.close(1000); } catch { /* noop */ }
    conn.ws = null;
    this.conns.delete(hostId);
  }

  private connectHost(host: SavedHost): void {
    if (!host.enabled) {
      this.updateRuntime(host.id, (prev) => ({ ...prev, status: "disabled", error: undefined }));
      return;
    }
    if (isMixedContentWs(host.wsUrl)) {
      this.updateRuntime(host.id, (prev) => ({
        ...prev,
        status: "offline",
        error: mixedContentWarningMessage(),
      }));
      return;
    }

    const conn: ManagedConn = {
      hostId: host.id,
      wsUrl: host.wsUrl,
      ws: null,
      pingTimer: null,
      reconnectTimer: null,
      connectTimer: null,
      attempt: 0,
      authed: false,
      stoppedPermanently: false,
      kickedReason: null,
      authErrorReason: null,
      disposed: false,
    };
    this.conns.set(host.id, conn);
    this.openSocket(host, conn);
  }

  private openSocket(host: SavedHost, conn: ManagedConn): void {
    if (conn.disposed || conn.stoppedPermanently) return;

    this.updateRuntime(host.id, (prev) => ({
      ...prev,
      status: "connecting",
      error: undefined,
    }));

    let ws: WebSocket;
    try {
      ws = new WebSocket(host.wsUrl);
    } catch {
      this.updateRuntime(host.id, (prev) => ({
        ...prev,
        status: "offline",
        error: isMixedContentWs(host.wsUrl) ? mixedContentWarningMessage() : tr("WebSocket を開けませんでした"),
      }));
      if (!isMixedContentWs(host.wsUrl)) {
        this.scheduleReconnect(host, conn);
      }
      return;
    }

    conn.ws = ws;
    conn.authed = false;
    conn.kickedReason = null;
    conn.authErrorReason = null;

    if (conn.connectTimer !== null) window.clearTimeout(conn.connectTimer);
    conn.connectTimer = window.setTimeout(() => {
      if (conn.disposed || conn.ws !== ws || conn.authed) return;
      try { ws.close(); } catch { /* noop */ }
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (conn.disposed || conn.ws !== ws) return;
      try {
        ws.send(JSON.stringify({
          type: "auth",
          role: "peer",
          deviceId: host.deviceId,
          token: host.token,
        }));
      } catch {
        try { ws.close(); } catch { /* noop */ }
      }
    };

    ws.onmessage = (ev) => {
      if (conn.disposed || conn.ws !== ws) return;
      let f: Record<string, unknown>;
      try { f = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
      const kind = typeof f.type === "string" ? f.type : "";

      if (kind === "auth-ok") {
        if (conn.connectTimer !== null) {
          window.clearTimeout(conn.connectTimer);
          conn.connectTimer = null;
        }
        conn.authed = true;
        conn.attempt = 0;

        const hostInfo = f.host && typeof f.host === "object" ? (f.host as PeerHostInfo) : undefined;
        if (hostInfo) {
          let metaChanged = false;
          const nextHosts = this.hosts.map((h) => {
            if (h.id !== host.id) return h;
            const nextHostId = hostInfo.id?.trim() || h.hostId;
            const nextOs = hostInfo.os?.trim() || h.os;
            if (nextHostId !== h.hostId || nextOs !== h.os) {
              metaChanged = true;
              return { ...h, hostId: nextHostId, os: nextOs };
            }
            return h;
          });
          if (metaChanged) {
            this.hosts = nextHosts;
            saveHosts(this.hosts);
          }
        }

        if (conn.pingTimer !== null) window.clearInterval(conn.pingTimer);
        conn.pingTimer = window.setInterval(() => {
          if (conn.disposed || conn.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          try { ws.send(JSON.stringify({ type: "ping", ts: Date.now() })); } catch { /* noop */ }
        }, PING_INTERVAL_MS);

        this.updateRuntime(host.id, (prev) => ({
          ...prev,
          status: "online",
          error: undefined,
          hostInfo: hostInfo ?? prev.hostInfo,
        }));

        try { ws.send(JSON.stringify({ type: "sync" })); } catch { /* noop */ }
        if (this.activeChat?.hostId === host.id) {
          try {
            ws.send(JSON.stringify({ type: "chat.subscribe", chatId: this.activeChat.chatId }));
          } catch { /* noop */ }
        }
        for (const fn of this.authedListeners) fn(host.id);
        return;
      }

      if (kind === "push.result") {
        const ev = { hostId: host.id, ok: f.ok === true, test: f.test === true, error: typeof f.error === "string" ? f.error : undefined };
        for (const fn of this.pushResultListeners) fn(ev);
        return;
      }

      if (kind === "auth-error") {
        conn.stoppedPermanently = true;
        conn.authErrorReason = typeof f.reason === "string" && f.reason.trim()
          ? f.reason.trim()
          : tr("認証に失敗しました。再度ペアリングしてください。");
        this.updateRuntime(host.id, (prev) => ({
          ...prev,
          status: "auth-error",
          error: conn.authErrorReason ?? undefined,
        }));
        try { ws.close(); } catch { /* noop */ }
        return;
      }

      if (kind === "kicked") {
        conn.stoppedPermanently = true;
        const reason = f.reason === "revoked" ? "revoked" : "disconnected";
        conn.kickedReason = reason;
        this.updateRuntime(host.id, (prev) => ({
          ...prev,
          status: reason === "revoked" ? "auth-error" : "kicked",
          error: reason === "revoked"
            ? tr("この端末のペアリングがデスクトップ側で取り消されました。再ペアリングしてください。")
            : tr("デスクトップ側から接続が切断されました。"),
        }));
        try { ws.close(); } catch { /* noop */ }
        return;
      }

      if (kind === "pong") return;

      if (kind === "state.summary" && f.summary && typeof f.summary === "object") {
        const summary = f.summary as PeerSummary;
        this.updateRuntime(host.id, (prev) => ({
          ...prev,
          status: "online",
          error: undefined,
          summary,
          lastUpdatedAt: Date.now(),
        }));
        return;
      }

      if (kind === "avatars.data") {
        const avatars = (f.avatars && typeof f.avatars === "object" ? f.avatars : {}) as Record<string, string>;
        const avatarFrames = (f.frames && typeof f.frames === "object" ? f.frames : {}) as Record<string, PeerAvatarFrame>;
        this.updateRuntime(host.id, (prev) => ({
          ...prev,
          avatars,
          avatarFrames,
        }));
        return;
      }

      if (kind === "chat.messages" && typeof f.chatId === "string" && Array.isArray(f.messages)) {
        const chatId = f.chatId;
        const incoming = f.messages as PeerMsg[];
        this.updateRuntime(host.id, (prev) => {
          const prevMsgs = prev.messagesByChat[chatId];
          let messages = incoming;
          if (prevMsgs && prevMsgs.length > 0) {
            const cachedUrls = new Map<string, string>();
            for (const pm of prevMsgs) {
              if (!pm.attachments) continue;
              for (const a of pm.attachments) {
                if (a.id && a.dataUrl) cachedUrls.set(a.id, a.dataUrl);
              }
            }
            if (cachedUrls.size > 0) {
              messages = incoming.map((m) => {
                if (!m.attachments?.some((a) => a.id && !a.dataUrl && cachedUrls.has(a.id))) return m;
                return {
                  ...m,
                  attachments: m.attachments.map((a) =>
                    a.dataUrl ? a : (a.id && cachedUrls.has(a.id) ? { ...a, dataUrl: cachedUrls.get(a.id) } : a),
                  ),
                };
              });
            }
          }
          return {
            ...prev,
            messagesByChat: {
              ...prev.messagesByChat,
              [chatId]: messages,
            },
            lastUpdatedAt: Date.now(),
          };
        });
        return;
      }

      if (kind === "chat.message.upsert" && typeof f.chatId === "string" && f.message && typeof f.message === "object") {
        const chatId = f.chatId;
        const rawMsg = f.message as PeerMsg;
        this.updateRuntime(host.id, (prev) => {
          const prevMsgs = prev.messagesByChat[chatId] ?? [];
          let msg = rawMsg;
          if (rawMsg.attachments?.some((a) => a.id && !a.dataUrl)) {
            const cachedUrls = new Map<string, string>();
            for (const pm of prevMsgs) {
              if (!pm.attachments) continue;
              for (const a of pm.attachments) {
                if (a.id && a.dataUrl) cachedUrls.set(a.id, a.dataUrl);
              }
            }
            if (cachedUrls.size > 0) {
              msg = {
                ...rawMsg,
                attachments: rawMsg.attachments.map((a) =>
                  a.dataUrl ? a : (a.id && cachedUrls.has(a.id) ? { ...a, dataUrl: cachedUrls.get(a.id) } : a),
                ),
              };
            }
          }
          const idx = prevMsgs.findIndex((m) => m.id === msg.id);
          const nextMsgs = idx >= 0
            ? prevMsgs.map((m, i) => (i === idx ? msg : m))
            : [...prevMsgs, msg];
          return {
            ...prev,
            messagesByChat: {
              ...prev.messagesByChat,
              [chatId]: nextMsgs,
            },
            lastUpdatedAt: Date.now(),
          };
        });
        return;
      }

      if (kind === "chat.created" && typeof f.chatId === "string") {
        const ev: ChatCreatedEvent = {
          hostId: host.id,
          chatId: f.chatId,
          projectId: typeof f.projectId === "string" ? f.projectId : null,
          requestId: typeof f.requestId === "string" ? f.requestId : undefined,
        };
        for (const cb of this.chatCreatedListeners) cb(ev);
      }
    };

    ws.onerror = () => {
      if (conn.disposed || conn.ws !== ws) return;
      try { ws.close(); } catch { /* noop */ }
    };

    ws.onclose = () => {
      if (conn.disposed || conn.ws !== ws) return;
      conn.ws = null;
      conn.authed = false;
      if (conn.pingTimer !== null) {
        window.clearInterval(conn.pingTimer);
        conn.pingTimer = null;
      }
      if (conn.connectTimer !== null) {
        window.clearTimeout(conn.connectTimer);
        conn.connectTimer = null;
      }

      if (conn.stoppedPermanently || conn.kickedReason || conn.authErrorReason) {
        return;
      }

      this.updateRuntime(host.id, (prev) => ({
        ...prev,
        status: "offline",
      }));
      this.scheduleReconnect(host, conn);
    };
  }

  private scheduleReconnect(host: SavedHost, conn: ManagedConn): void {
    if (conn.disposed || conn.stoppedPermanently) return;
    const latest = this.hosts.find((h) => h.id === host.id);
    if (!latest || !latest.enabled) return;

    const delay = BACKOFF_MS[Math.min(conn.attempt, BACKOFF_MS.length - 1)];
    conn.attempt += 1;
    if (conn.reconnectTimer !== null) window.clearTimeout(conn.reconnectTimer);
    conn.reconnectTimer = window.setTimeout(() => {
      conn.reconnectTimer = null;
      const current = this.hosts.find((h) => h.id === host.id);
      if (!current || !current.enabled || conn.disposed || conn.stoppedPermanently) return;
      this.openSocket(current, conn);
    }, delay);
  }
}
