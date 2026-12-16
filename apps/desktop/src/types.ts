import type { UsageTotal } from "./usage";
import type { CustomThemeColors, SavedCustomTheme } from "./theme";
import type { PeerHostConfig, RemotePeerConfig } from "./remote/types";
import type { DeliveryCursor } from "./delivery-cursor";
import type { ContextEfficiencyStats } from "./context-efficiency";
import type { ThreadAgentRole, ThreadReviewEntry } from "./thread-roles";
import type { Automation } from "./automations";

export type SettingsSection = "general" | "theme" | "account" | "agents" | "plugins" | "remote" | "mcp" | "automations" | "data" | "shortcuts" | "about";
export type UpdaterStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "installing"
  | "unconfigured"
  | "error";
export interface UpdaterSnapshot {
  currentVersion: string;
  configured: boolean;
  status: UpdaterStatus;
  availableVersion: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  lastCheckedAt: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  error: string | null;
}

export interface AdapterInfo { id: string; name: string; credentials?: { key: string; label: string; secret?: boolean }[]; pluginToggle?: boolean; cliSelectable?: boolean; custom?: boolean }
export interface ModelInfo { id: string; label?: string; efforts?: string[]; defaultEffort?: string; isDefault?: boolean }
export interface DescribeResult {
  adapter?: { id: string; name: string };
  capabilities?: Record<string, boolean>;
  models?: ModelInfo[];
  limits?: Record<string, unknown>;
}
// Adapters declare their model list either at describe.models or nested
// in capabilities.models (both shipped adapters do the latter). Lift it
// to the top level so every consumer reads the same shape.

export interface Project { id: string; name: string; folder: string; archived: boolean; collapsed: boolean }
// Harness/agent split: an adapter (the plugin side) provides the
// connection; an agent is an instance the user runs on it. Only
// added instances are stored here — every adapter also has an
// implicit default instance whose id IS the adapter id, so all
// pre-split state (chats, prefs, names, sessions) keeps matching.
export interface AgentInstance { id: string; adapterId: string; name?: string }

export interface ChatThread {
  id: string; title: string; projectId: string | null; dmAgent: string | null;
  cwd: string; responder: string; sessions: Record<string, string>;
  role: string; model: string; effort: string; createdAt: number;
  pinned?: boolean; archived?: boolean;
  // Agents taking part in this shared thread. Undefined = everyone.
  participants?: string[];
  // Per-agent roles (Conductor / Executor / Reviewer) in multi-agent threads.
  participantRoles?: Record<string, ThreadAgentRole>;
  // Rolling summary of owner decisions and pinned thread policies (injected into new sessions).
  decisionLog?: string[];
  // Set when an agent emits [[decision]]; cleared when the owner replies (capturing the answer into decisionLog).
  awaitingDecision?: { byAgentId: string; summary: string; at: number } | null;
  // Persisted Executor -> Reviewer tracking entries so app restarts do not lose review state.
  pendingReviews?: ThreadReviewEntry[];
}
export interface ApprovalState { approvalId: string; kind: string; summary: string; detail?: string; choices: string[]; decision?: string; hostTool?: { callId: string; name: string; args: Record<string, unknown>; outOfScope?: boolean } }
export interface FileChange { path: string; added: number | null; deleted: number | null; removed: boolean }
export interface ChangesState { fileChanges?: FileChange[]; worktreePath?: string; sessionId: string; files: string[]; stat: string; shortStat: string; ahead: number; decision?: "merged" | "discarded"; prUrl?: string; test?: { state: "running" | "pass" | "fail" | "none"; label: string; tail?: string } }
export interface GitHubPr {
  number: number; title: string; state: string; isDraft: boolean;
  author: string; headRefName: string; baseRefName: string;
  url: string; updatedAt: string; checksState: "pass" | "fail" | "pending" | "none";
}
export interface GitHubIssue {
  number: number; title: string; state: string; author: string;
  labels: string[]; url: string; updatedAt: string; body: string;
}
export interface GitHubOverview {
  forge?: "gitlab"; // absent for GitHub and from older hosts
  isGitRepo: boolean; branch: string | null; upstream: string | null;
  ahead: number; behind: number; remoteUrl: string | null;
  webUrl: string | null; repoSlug: string | null;
  ghAvailable: boolean; ghAuthed: boolean; ghError: string | null;
  prs: GitHubPr[]; issues: GitHubIssue[];
}
export interface GitHubRepo {
  nameWithOwner: string; name: string; description: string;
  url: string; isPrivate: boolean; updatedAt: string;
}

export interface PolicyTask { title: string; agentId: string; dependsOn: number[] }
export interface PolicyState { runId: string; approach: string; tasks: PolicyTask[]; state: "pending" | "running" | "done" | "cancelled" }
export interface RunTask { title: string; agentId: string; dependsOn: number[]; status: "queued" | "running" | "done" | "failed"; sessionId?: string; log: string[] }
export interface ThreadRun {
  id: string; chatId: string; coordinatorId: string; request: string; approach?: string;
  phase: "triage" | "propose" | "deliberate" | "synthesize" | "policy" | "executing" | "done";
  awaiting: string[]; proposals: Record<string, string>; opinions: Record<string, string>;
  tasks: RunTask[]; createdAt: number;
}
export interface Msg {
  id: string; chatId: string; kind: "user" | "agent" | "activity" | "approval" | "system" | "changes" | "policy";
  text: string; ts: number; streaming?: boolean; agentId?: string; sessionId?: string;
  turnId?: string; changedFiles?: string[];
  appView?: { turnId: string; callId: string; title: string };
  approval?: ApprovalState; changes?: ChangesState; policy?: PolicyState; toolStatus?: string; targets?: string[];
  replyTo?: { msgId: string; agentId?: string; name: string; excerpt: string };
  reactions?: Record<string, string[]>;
  attachments?: MsgAttachment[]; // images attached by agent or user, stored host-side
  files?: MsgFileAttachment[]; // local file links/files attached by user
}

// An image attached to a message. The bytes live in the host's
// attachment store; the message only carries the reference (plus an
// optional local path and dataUrl when received over remote peer WS).
export type MsgAttachment = { id: string; name: string; mime: string; dataUrl?: string; path?: string };
export type MsgFileAttachment = { name: string; path: string; isDir?: boolean };

export interface ResolvedComposerAttachmentPayload {
  kind: "image" | "file";
  id?: string | null;
  name: string;
  mime?: string | null;
  path: string;
  ext: string;
  isDir: boolean;
  dataUrl?: string | null;
}

export type FixedRightTabKind = "tasks" | "diff" | "usage" | "github" | "issues" | "activity" | "info" | "project-files" | "artifacts";
export type BrowserRightTabId = `browser:${string}`;
export type RightTabKind = FixedRightTabKind | "browser" | BrowserRightTabId | "newtab" | `newtab:${string}` | `file:${string}` | `app:${string}`;
export interface FileTabState {
  id: string;
  peerId: string | null;
  root: string;
  path: string;
}
export interface AppTabState {
  title: string;
  uri: string;
  html: string;
  resourceOrigins: string[];
  connectOrigins: string[];
  toolInput?: Record<string, unknown>;
  toolResult?: Record<string, unknown>;
}
export interface ClosedRightTab {
  tab: RightTabKind;
  index: number;
  browser?: BrowserTabState;
  file?: FileTabState;
  preview?: boolean;
  app?: AppTabState;
}

export interface BrowserTabState {
  id: string;
  url: string;
  title?: string;
  history: string[];
  historyIndex: number;
}

/** Icon framing (the board's model): transform over the stored image. */
export type AvatarFrame = { scale: number; x: number; y: number };

export interface UiState {
  projects: Project[]; chats: ChatThread[]; messages: Msg[];
  activeChatId: string | null; theme: string;
  customTheme?: CustomThemeColors;
  customCss?: string;
  customCssOff?: boolean;
  customThemes?: SavedCustomTheme[];
  leftOpen: boolean; rightOpen: boolean; termOpen: boolean;
  leftW: number; rightW: number; termH: number;
  rightTabs?: RightTabKind[];
  activeRightTab?: RightTabKind | null;
  browserTabs?: Record<string, BrowserTabState>;
  rightExpanded?: boolean;
  fileTabs?: Record<string, FileTabState>;
  previewFileId?: string | null;
  pinnedRightTabs?: RightTabKind[];
  closedRightTabs?: ClosedRightTab[];
  appTabs?: Record<string, AppTabState>;
  activeWorkspace: string; // "home" or a project id
  openTabs: Record<string, string[]>;
  activeTabByWs: Record<string, string | null>;
  agentPrefs?: Record<string, { model?: string; effort?: string; execAllow?: boolean; approval?: string; soul?: string }>;
  agents?: AgentInstance[]; // added agent instances (harness/agent split); the default instance of each adapter is implicit and keeps the adapter's id
  agentRemoved?: string[]; // adapter ids whose default agent was removed (restorable from the adapter's plugin page)
  sessionPrefs?: Record<string, { model?: string; effort?: string }>; // per chat+agent, set by /model and /effort
  agentNames?: Record<string, string>;
  agentOff?: Record<string, boolean>; // per-agent ON/OFF switch (Settings)
  partPanel?: boolean; // participants panel (model/effort) at the chat's top-right; default on. Off = the classic horizontal bar.
  partPanelOpen?: boolean; // whether the floating participants panel is open (unset / true = open, false = closed)
  partPanelW?: number; // px width of the participants panel, set by dragging its left edge; unset = default width
  usageTotals?: Record<string, UsageTotal>; // per chat+agent token totals, accumulated from adapters' usage events
  rateLimits?: Record<string, { windows: { key: string; remaining: number; resetsAt?: number | null }[]; at: number }>; // per chat+agent quota windows, latest rate_limits event wins
  deliveryCursors?: Record<string, DeliveryCursor>; // shadow per chat+agent delivery & seen cursors
  contextEfficiency?: Record<string, ContextEfficiencyStats>; // per-chat delta delivery savings metrics
  chatMaxW?: number; // px; 0 = no limit
  fontSize?: number; // px base font size
  iconSize?: number; // px
  userName?: string; // local user display name (Settings > Account); unset = "ユーザー"
  pastUserNames?: string[]; // names used before; legacy transcripts recorded the name itself, so restore reads posts under any of them as the user's
  lang?: "ja" | "en"; // UI language (Settings > General); unset = ja
  notifyWaiting?: boolean; // desktop notification when a card waits for the user (unset/true = on)
  notifyFinished?: boolean; // desktop notification when a thread goes idle (unset/true = on)
  orbitFx?: boolean; // item 98: busy orbit-light effect in the agent side pane (unset/true = on)
  agentsCollapsed?: boolean; // item 104: side-pane agent list collapsed
  decisionAdapter?: string; // selected decision-adapter package id ("" / unset = gate off)
  syncDecisionToPeers?: boolean; // auto-push decision adapter creds/selection to online Tailnet peers on save
  mobileRelay?: { enabled?: boolean; homeId?: string; relayUrl?: string; mobileWebUrl?: string }; // phone link (Phase 3, pairing); secret lives host-side
  peerHost?: PeerHostConfig; // Tailnet Remote AURQIS Host sharing config (tokens live host-side)
  remotePeers?: RemotePeerConfig[]; // Configured Tailnet remote AURQIS machines (live state stays in memory)
  defaultProjectFolder?: string; // default folder for adding projects (Settings)
  defaultAgent?: string;
  autoMergeOnConductorComplete?: boolean; // when true, Conductor [[merge]] auto-merges verified worktree into base branch
  autoMergeBranch?: string; // empty/"auto" = auto-detect default branch (origin/HEAD -> main/master), or explicit branch name
  runs?: Record<string, ThreadRun>;
  automations?: Automation[]; // scheduled prompts (Settings > Automations)
}

export interface DecisionCredState {
  selectedAdapter: string;
  adapters: Record<string, { setKeys: string[]; publicValues: Record<string, string> }>;
}

// A decision-adapter package manifest (adapters/decision/<id>/
// decision-adapter.json, or a user-installed package in the app data
// dir). kind stays "decision"; the envelope is the one agent-adapter
// packages will share when packaging lands.
export type DecisionManifest = {
  id: string;
  kind: string;
  name: string;
  version?: string;
  protocol?: string;
  transport: { type: string; url: string; model: string; auth?: string };
  credentials: { key: string; label: string; secret?: boolean }[];
};

export interface PendingDirectEntry { id: string | null; text: string; at: number; restored?: boolean }
export interface PendingNotifyEntry { triggerId: string | null; at: number; restored?: boolean; bypassGate?: boolean; note?: string }

export interface LegacySecrets {
  decisionCreds?: Record<string, Record<string, string>>;
  homeSecret?: string;
  hasLegacyKey: boolean;
}

export type AppModal =
  | null
  | { kind: "project" }
  | { kind: "hireAgent" }
  | { kind: "newThread" }
  | { kind: "memory"; projectId: string }
  | { kind: "rename"; projectId: string }
  | { kind: "renameThread"; chatId: string }
  | { kind: "participants"; chatId: string }
  | { kind: "settings"; section?: SettingsSection }
  | { kind: "addRemoteProject"; peerId: string }
  | { kind: "editRemoteProject"; peerId: string; projectId: string; mode: "rename" | "memory" }
  | { kind: "addRemotePeer" }
  | { kind: "renameRemotePeer"; peerId: string; currentLabel: string }
  | { kind: "renameRemoteChat"; peerId: string; chatId: string; currentTitle: string }
  | { kind: "remoteParticipants"; peerId: string; chatId: string };

export interface DescribeLike {
  capabilities?: Record<string, unknown>;
  models?: { id: string; label?: string; efforts?: string[]; defaultEffort?: string | null }[];
  route?: string; authKind?: string;
  limits?: Record<string, unknown>;
  adapter?: { route?: string; authKind?: string };
  plugins?: { id: string; name: string; configEnabled?: boolean | null }[];
  pluginsNote?: string;
  cli?: { resolved?: string | null; found?: boolean };
}
