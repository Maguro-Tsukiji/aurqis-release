import type { UsageTotal } from "../usage";
import type { ThreadAgentRole } from "../thread-roles";
import type { ContextEfficiencyStats } from "../context-efficiency";
export type PeerBindMode = "tailnet" | "all" | "loopback" | "custom";
export type PeerConnStatus = "off" | "connecting" | "online" | "offline" | "auth-error";

export interface PeerAvatarFrame {
  scale: number;
  x: number;
  y: number;
}

export interface TailnetInfo {
  hostName: string;
  os: string;
  tailscaleRunning: boolean;
  tailscaleIps: string[];
  ipv4: string | null;
  dnsName: string | null;
  recommendedHost: string | null;
  defaultPort: number;
}

export interface TailscaleServeStatus {
  available: boolean;
  active: boolean;
  httpsUrl: string | null;
  wssUrl: string | null;
  httpsPort: number | null;
  targetPort: number | null;
  dnsName: string | null;
  error: string | null;
}

export interface PeerHostDevice {
  id: string;
  name: string;
  pairedAt: number;
  lastSeen: number;
  online: boolean;
  push?: boolean; // the phone asked for push notifications
}

export interface PeerHostPairInfo {
  code: string;
  expiresAt: number;
  uri: string;
  wsUrl?: string;
  wssUrl?: string | null;
  hostName?: string;
}

export interface PeerHostStatus {
  running: boolean;
  bindAddr: string | null;
  port: number | null;
  bindMode: string | null;
  hostId: string;
  hostName: string;
  autoPairSameUser?: boolean;
  loopbackProxyReady?: boolean;
  pairInfo: PeerHostPairInfo | null;
  devices: PeerHostDevice[];
}

export interface PeerHostConfig {
  enabled?: boolean;
  bindMode?: "tailnet" | "all" | "loopback";
  port?: number;
  autoPairSameUser?: boolean;
  mobileWebUrl?: string;
}

export interface DiscoveredPeer {
  hostId: string;
  hostName: string;
  dnsName: string | null;
  ipv4: string;
  port: number;
  url: string;
  os: string;
  version: string;
  sameUser: boolean;
  pairingCodeActive: boolean;
  autoPairSameUser: boolean;
}

export interface PeerDiscoverResult {
  tailscaleAvailable: boolean;
  error: string | null;
  peers: DiscoveredPeer[];
  scannedCount: number;
}

export interface RemotePeerConfig {
  id: string;
  label: string;
  url: string;
  enabled: boolean;
  collapsed?: boolean;
  collapsedProjects?: Record<string, boolean>;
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

export interface PeerRateLimitWindow {
  key: string;
  remaining: number;
  resetsAt?: number | null;
}

export interface PeerRateLimits {
  windows: PeerRateLimitWindow[];
  at?: number;
}

export type PeerUsageTotal = UsageTotal;

export interface PeerAgentCredential {
  key: string;
  label: string;
  secret?: boolean;
  set: boolean;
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
  credentials?: PeerAgentCredential[];
  solo: boolean;
  rateLimits: PeerRateLimits | null;
}

export interface PeerProject {
  id: string;
  name: string;
  folder: string;
  archived?: boolean;
}

export interface PeerChatStatus {
  k: string;
  d?: string;
}

export interface PeerChat {
  id: string;
  title: string;
  projectId: string | null;
  dmAgent: string | null;
  cwd: string;
  role: string;
  participants: string[];
  participantRoles?: Record<string, ThreadAgentRole>;
  decisionLog?: string[];
  awaitingDecision?: { byAgentId: string; summary: string; at: number } | null;
  sessionAgents: string[];
  pinned?: boolean;
  archived?: boolean;
  createdAt: number;
  pending: number;
  status: PeerChatStatus;
  busyAgents: string[];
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

export interface PeerApprovalState {
  approvalId: string;
  kind: string;
  summary: string;
  detail?: string;
  choices: string[];
  decision?: string;
}

export interface PeerChangesState {
  fileChanges?: import("../types").FileChange[];
  worktreePath?: string;
  sessionId: string;
  files: string[];
  stat: string;
  shortStat: string;
  ahead: number;
  decision?: "merged" | "discarded";
  prUrl?: string;
  test?: { state: "running" | "pass" | "fail" | "none"; label: string; tail?: string };
}

export interface PeerPolicyState {
  runId: string;
  approach: string;
  tasks: PeerPolicyTask[];
  state: "pending" | "running" | "done" | "cancelled";
}

export interface PeerMsgAttachment {
  id: string;
  name: string;
  mime: string;
  dataUrl?: string;
}

export interface PeerMsgFile {
  name: string;
  path: string;
  isDir?: boolean;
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
  turnId?: string; changedFiles?: string[];
  approval?: PeerApprovalState;
  changes?: PeerChangesState;
  policy?: PeerPolicyState;
  toolStatus?: string;
  targets?: string[];
  replyTo?: { msgId: string; agentId?: string; name: string; excerpt: string };
  reactions?: Record<string, string[]>;
  attachments?: PeerMsgAttachment[];
  files?: PeerMsgFile[];
}

export interface PeerSummary {
  projects: PeerProject[];
  chats: PeerChat[];
  agents: PeerAgent[];
  runs?: Record<string, PeerThreadRun>;
  usageTotals?: Record<string, PeerUsageTotal>;
  contextEfficiency?: Record<string, ContextEfficiencyStats>;
  rateLimits?: Record<string, { windows: PeerRateLimitWindow[]; at: number }>;
  sessionPrefs?: Record<string, { model?: string; effort?: string }>;
}

export interface RemotePeerRuntime {
  status: PeerConnStatus;
  error?: string;
  hostInfo?: PeerHostInfo;
  summary?: PeerSummary;
  messagesByChat: Record<string, PeerMsg[]>;
  avatars: Record<string, string>;
  avatarFrames: Record<string, PeerAvatarFrame>;
}

export interface RemoteChatSeed {
  onCreated?: (chatId: string) => void;
  title: string;
  cwd: string;
  prompt: string;
}

export interface RemoteTarget {
  peerId: string;
  chatId: string;
}

export interface RemoteWorkspaceTarget {
  peerId: string;
  projectId: string | null;
}

export function makeRemoteWsKey(peerId: string, projectId: string | null): string {
  return `peer-ws:${peerId}:${projectId ?? "__home__"}`;
}

export interface PeerHostCommandEvent {
  connId: string;
  deviceId: string;
  deviceName: string;
  command: Record<string, unknown>;
}

export interface PeerHostClientsChangedEvent {
  devices: PeerHostDevice[];
}

export interface PeerClientStatusEvent {
  peerId: string;
  status: PeerConnStatus;
  error?: string;
  host?: PeerHostInfo;
}

export interface PeerClientFrameEvent {
  peerId: string;
  frame: Record<string, unknown>;
}

export interface PeerClientCachedFramesEntry {
  summary?: PeerSummary;
  avatars?: Record<string, string>;
  frames?: Record<string, PeerAvatarFrame>;
}

export interface ParsedPairInput {
  url: string;
  code: string | null;
  name: string | null;
}

export interface PeerClientPairResult {
  peerId: string;
  url: string;
  deviceId: string;
  host: PeerHostInfo;
}

export function createEmptyRemoteRuntime(status: PeerConnStatus = "off"): RemotePeerRuntime {
  return {
    status,
    messagesByChat: {},
    avatars: {},
    avatarFrames: {},
  };
}

export function peerStatusLabel(status: PeerConnStatus, enabled: boolean, t: (s: string) => string): string {
  if (!enabled) return t("無効");
  if (status === "online") return t("接続中");
  if (status === "connecting") return t("接続中…");
  if (status === "auth-error") return t("認証エラー");
  return t("オフライン");
}

export function hasRemoteSearchMatch(
  peers: RemotePeerConfig[],
  states: Record<string, RemotePeerRuntime>,
  rawQuery: string,
): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return false;
  for (const peer of peers) {
    if (peer.label.toLowerCase().includes(q)) return true;
    const summary = states[peer.id]?.summary;
    if (!summary) continue;
    if (summary.projects.some((p) => !p.archived && (p.name.toLowerCase().includes(q) || p.folder.toLowerCase().includes(q)))) {
      return true;
    }
    if (summary.chats.some((c) => !c.archived && !c.dmAgent && c.title.toLowerCase().includes(q))) {
      return true;
    }
  }
  return false;
}
