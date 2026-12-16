import { failureNote, isFailureNote, isUntitledThread } from "./stored-text";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { addUsage, usageFromEvent } from "./usage";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "@xterm/xterm/css/xterm.css";
import "./style.css";
import { t, setLang, currentLang, tf } from "./i18n";
import {
  type PeerChat,
  type PeerHostStatus,
  type RemotePeerRuntime,
  type RemoteTarget,
  type RemoteWorkspaceTarget,
  type TailnetInfo,
  type TailscaleServeStatus,
  createEmptyRemoteRuntime,
  makeRemoteWsKey,
} from "./remote/types";
import { resolveRemoteAvatars } from "./remote/avatars";
import { useGitDiff } from "./hooks/useGitDiff";
import {
  AddRemotePeerModal,
  AddRemoteProjectModal,
  RemoteProjectMemoryModal,
  RemoteParticipantsModal,
  RenameRemoteModal,
} from "./remote/RemoteModals";
import {
  applyThemeToDocument,
  termThemeFor,
} from "./theme";
import { ConfirmDialog } from "./ConfirmDialog";
import { ToastNotice } from "./ToastNotice";
import { showToast } from "./toast";
import { persistState, type PersistResult } from "./persist";
import { ContextMenu } from "./ContextMenu";
import { closeContextMenu, isEditableTextTarget, openContextMenu, type ContextMenuItem } from "./context-menu";
import {
  insertMentionTokenIntoDraft,
  insertSnippetIntoDraft,
  resolveActiveTabAfterBulkClose,
} from "./tab-actions";
import {
  buildComposerSubmission,
  extractPastedFileCandidates,
  type ComposerAttachment,
} from "./composer-attachments";
import {
  PENDING_STORE_KEY,
  countPendingTotal,
  deleteChatFromPendingMaps,
  deleteChatKeysFromMap,
  deleteChatKeysFromSet,
  extractChatIdFromBusyKey,
  groupPendingByChat,
  prunePendingQueuePayload,
  removeChatFromPendingPayload,
  removeChatFromUiState,
} from "./chat-cleanup";
import {
  applyConductorRoleDirectives,
  buildMultiAgentRoleGuidance,
  normalizeParticipantRoles,
  parseWorkflowDirectives,
  resolveAgentFanoutPlan,
  resolveReplyTargets,
  type ThreadAgentRole,
  type ThreadReviewEntry,
} from "./thread-roles";
import {
  appendDecisionLog,
  formatDecisionLogBlock,
  formatWorktreeReviewContext,
  removeDecisionLogEntry,
  updateDecisionLogEntry,
  type WorktreeStatusLike,
} from "./context-efficiency";
import {
  clearTurnSendKeys,
  createTurnSendTracker,
  handleTerminalTurnEvent,
  noteSessionStartedDuringSend,
} from "./turn-delivery";
import {
  commitDeliveredCursor,
  commitSeenCursor,
  type PendingCursorTarget,
} from "./delivery-cursor";
import type {
  AdapterInfo,
  AppModal,
  ApprovalState,
  AvatarFrame,
  ChatThread,
  DecisionCredState,
  DecisionManifest,
  DescribeResult,
  Msg,
  MsgAttachment,
  MsgFileAttachment,
  PendingDirectEntry,
  PendingNotifyEntry,
  ResolvedComposerAttachmentPayload,
  RightTabKind,
  UiState,
} from "./types";
import type { OpenProjectFile } from "./project-files";
import {
  AGENT_COLORS,
  AGENT_FALLBACK_NAMES,
  ALIASES,
  DASHBOARD_TAB,
  HOME_WS,
  IS_MAC,
  LEGACY_KEY,
  STORE_KEY,
  USER_AVATAR_ID,
  USER_MARKER,
  adapterIdOf,
  attachmentUrlCache,
  buildLinkContextMenuItems,
  openExternalUrl, supportsBrowserPane,
  busyKey,
  copyTextWithToast,
  effectiveAgents,
  formatUpdaterBytes,
  instanceNameOf,
  normalizeDescribe,
  parseMentions,
  pendingCount,
  pendingLabel,
  phoneUrlCache,
  resolveActiveRightTab,
  sanitizeRightTabs,
  uid,
  userDisplayName,
  wsOfChat} from "./helpers";
import { filterMentionCandidates } from "./mentions";
import { onNextFrame } from "./next-frame";
import { isBrowserRightTab, isBrowserUnderlayActive, reduceRightTabs } from "./right-tabs";
const SettingsLayer = React.lazy(() => import("./settings/SettingsLayer").then((m) => ({ default: m.SettingsLayer })));
const ModalLayer = React.lazy(() => import("./components/ModalLayer").then((m) => ({ default: m.ModalLayer })));
const AgentHireModal = React.lazy(() => import("./components/AgentHireModal").then((m) => ({ default: m.AgentHireModal })));
import { TitleBar } from "./components/TitleBar";
import { LeftSidebar } from "./components/LeftSidebar";
import { RightPane } from "./components/RightPane";
import {
  capMessages,
  loadInitialState,
  readBlobAsDataUrl,
  sanitizeUiForStorage,
  toComposerAttachment,
} from "./state-storage";
import { useUpdater } from "./hooks/useUpdater";
import { useGitHubPane } from "./hooks/useGitHubPane";
import { useMcpBridge } from "./hooks/useMcpBridge";
import { useConsultationRun } from "./hooks/useConsultationRun";
import { useRemotePeers } from "./hooks/useRemotePeers";
import { useDeliveryEngine } from "./hooks/useDeliveryEngine";
import { useHostTools } from "./hooks/useHostTools";
import { ChatPane } from "./components/ChatPane";
import { readAppResource } from "./mcp-app-view";
import { rightShortcut, type RightShortcut } from "./right-shortcuts";
import { appShortcut, threadTabFor, type AppShortcut } from "./app-shortcuts";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useDesktopNotifications } from "./hooks/useDesktopNotifications";
import { useThreadHistory } from "./hooks/useThreadHistory";
import { useAutomations } from "./hooks/useAutomations";
import { messageReveal } from "./message-reveal";
import { QuickOpen } from "./components/QuickOpen";
import type { QuickOpenTarget } from "./components/QuickOpenData";

// Populated on startup from the backend's default_project_root
// (the user's OS home directory).
let DEFAULT_ROOT = "";


// ---------- app ----------
function App() {
  const initialLoadRef = useRef<ReturnType<typeof loadInitialState> | null>(null);
  if (!initialLoadRef.current) initialLoadRef.current = loadInitialState();
  const [ui, setUiRaw] = useState<UiState>(() => initialLoadRef.current!.ui);
  const [secretsReady, setSecretsReady] = useState<boolean>(() => {
    const ls = initialLoadRef.current!.legacySecrets;
    return !ls.decisionCreds && !ls.homeSecret;
  });
  // Item 106: every state write passes through the per-chat
  // retention cap, so no append path (present or future) can
  // reintroduce the global-eviction bug.
  const setUi = (action: React.SetStateAction<UiState>) => {
    setUiRaw((prev) => {
      const next = typeof action === "function" ? (action as (p: UiState) => UiState)(prev) : action;
      if (next === prev || next.messages === prev.messages) return next;
      const capped = capMessages(next.messages);
      return capped === next.messages ? next : { ...next, messages: capped };
    });
  };
  const [adapters, setAdapters] = useState<AdapterInfo[]>([]);
  const [defaultRoot, setDefaultRoot] = useState("");
  const [describes, setDescribes] = useState<Record<string, DescribeResult>>({});
  const describesRef = useRef<Record<string, DescribeResult>>({});
  const [avatars, setAvatars] = useState<Record<string, string>>({});
  const [avatarFrames, setAvatarFrames] = useState<Record<string, AvatarFrame>>({});
  const avatarsRef = useRef(avatars);
  avatarsRef.current = avatars;
  const avatarFramesRef = useRef(avatarFrames);
  avatarFramesRef.current = avatarFrames;
  const handleAvatarChanged = (id: string, url: string | null) => {
    setAvatars((prev) => {
      const next = { ...prev };
      if (url) next[id] = url;
      else delete next[id];
      return next;
    });
    // A new (or cleared) image resets its framing on the host too.
    setAvatarFrames((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    pushPeerHostAvatarsRef.current();
  };
  const handleAvatarFrameChanged = (id: string, frame: AvatarFrame | null) => {
    setAvatarFrames((prev) => {
      const next = { ...prev };
      if (frame) next[id] = frame;
      else delete next[id];
      return next;
    });
    pushPeerHostAvatarsRef.current();
  };
  const [peerHostStatus, setPeerHostStatus] = useState<PeerHostStatus | null>(null);
  const peerHostStatusRef = useRef<PeerHostStatus | null>(null);
  peerHostStatusRef.current = peerHostStatus;
  const [peerHostError, setPeerHostError] = useState<string | null>(null);
  const [tailnetInfo, setTailnetInfo] = useState<TailnetInfo | null>(null);
  const [tailscaleServe, setTailscaleServe] = useState<TailscaleServeStatus | null>(null);
  const [tailscaleServeError, setTailscaleServeError] = useState<string | null>(null);
  const {
    updaterState,
    dismissedUpdateVersion,
    setDismissedUpdateVersion,
    checkForUpdates,
    installUpdateAndRestart,
  } = useUpdater();
  const handleTaskEventRef = useRef<(ref: { chatId: string; runId: string; taskIdx: number; agentId: string }, e: { type?: string; sessionId?: string; text?: string; callId?: string }) => void>(() => undefined);
  const offerChangeCardRef = useRef<(chatId: string, agentId: string, sessionId: string) => Promise<void>>(async () => undefined);
  const handleConductorMergeRef = useRef<(chatId: string, conductorId: string, executorId?: string) => Promise<void>>(async () => undefined);
  const resetAgentSessionsRef = useRef<(chatId: string, agentIds: readonly string[], reasonLabel?: string) => void>(() => undefined);
  const hostSubscribedChatsRef = useRef<Map<string, Set<string>>>(new Map());
  const pushPeerHostAvatarsRef = useRef<(targetConnId?: string | null) => void>(() => undefined);

  const [remoteStates, setRemoteStates] = useState<Record<string, RemotePeerRuntime>>({});
  const remoteStatesRef = useRef<Record<string, RemotePeerRuntime>>({});
  remoteStatesRef.current = remoteStates;
  const [activeRemoteWs, setActiveRemoteWs] = useState<RemoteWorkspaceTarget | null>(null);
  const [activeRemote, setActiveRemote] = useState<RemoteTarget | null>(null);
  const activeRemoteRef = useRef<RemoteTarget | null>(null);
  activeRemoteRef.current = activeRemote;
  const [remoteOpenTabsByWs, setRemoteOpenTabsByWs] = useState<Record<string, string[]>>({});
  const remoteOpenTabsByWsRef = useRef<Record<string, string[]>>({});
  remoteOpenTabsByWsRef.current = remoteOpenTabsByWs;
  const [remoteActiveTabByWs, setRemoteActiveTabByWs] = useState<Record<string, string | null>>({});
  const remoteActiveTabByWsRef = useRef<Record<string, string | null>>({});
  remoteActiveTabByWsRef.current = remoteActiveTabByWs;
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [macFullscreen, setMacFullscreen] = useState(false);
  useEffect(() => {
    if (!IS_MAC) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const syncFullscreen = () => {
      void getCurrentWindow()
        .isFullscreen()
        .then((fs) => {
          if (!disposed) setMacFullscreen(fs);
        })
        .catch(() => undefined);
    };
    syncFullscreen();
    void getCurrentWindow()
      .onResized(() => {
        syncFullscreen();
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  const [partDragW, setPartDragW] = useState<number | null>(null); // live width while dragging the participants panel edge
  const onPartResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    const panel = handle.parentElement;
    if (!panel) return;
    const parentW = panel.offsetParent?.clientWidth ?? window.innerWidth;
    const startX = e.clientX;
    const startW = panel.offsetWidth;
    let last = startW;
    try { handle.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
    const move = (ev: PointerEvent) => {
      last = Math.round(Math.min(Math.max(startW + (startX - ev.clientX), 180), Math.max(180, parentW - 24)));
      setPartDragW(last);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      setPartDragW(null);
      setUi((prev) => ({ ...prev, partPanelW: last }));
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up, { once: true });
    handle.addEventListener("pointercancel", up, { once: true });
  };
  const pendingByChat = useMemo(() => groupPendingByChat(ui.chats, ui.messages), [ui.chats, ui.messages]);
  const pendingTotal = useMemo(() => countPendingTotal(ui.chats, ui.messages), [ui.chats, ui.messages]);
  const pendingList = useMemo(() => [...pendingByChat.entries()]
    .map(([chatId, msgs]) => {
      const chat = ui.chats.find((c) => c.id === chatId);
      return chat ? { chat, labels: msgs.map(pendingLabel) } : null;
    })
    .filter((x): x is { chat: ChatThread; labels: string[] } => x !== null), [pendingByChat, ui.chats]);
  useDesktopNotifications(ui, pendingByChat, busy);
  useEffect(() => { void invoke("set_taskbar_badge", { active: pendingTotal > 0 }).catch(() => undefined); }, [pendingTotal]);
  const [chatDrafts, setChatDrafts] = useState<Record<string, string>>({});
  const setChatDraft = (peerId: string | null, chatId: string, update: React.SetStateAction<string>) => {
    const key = JSON.stringify([peerId, chatId]);
    setChatDrafts((prev) => {
      const old = prev[key] ?? "";
      const next = typeof update === "function" ? update(old) : update;
      if (old === next) return prev;
      if (next) return { ...prev, [key]: next };
      const remaining = { ...prev };
      delete remaining[key];
      return remaining;
    });
  };
  const draftChatId = activeRemoteWs || activeRemote ? activeRemote?.chatId : ui.activeChatId;
  const draftPeerId = activeRemote?.peerId ?? null;
  const input = draftChatId ? chatDrafts[JSON.stringify([draftPeerId, draftChatId])] ?? "" : "";
  const setInput: React.Dispatch<React.SetStateAction<string>> = (update) => {
    if (draftChatId) setChatDraft(draftPeerId, draftChatId, update);
  };
  const [heldByChat,setHeldByChat] = useState<Record<string,{id:string;text:string}[]>>({});
  const draftKey = JSON.stringify([draftPeerId,draftChatId]);
  const heldComments = heldByChat[draftKey] ?? [];
  const holdReview = (peer: string | null,chat: string,text:string) => {
    const key = JSON.stringify([peer,chat]);
    const note = {id:uid("review"),text};
    setHeldByChat(prev=>({...prev,[key]:[...(prev[key]??[]),note]}));
  };
  const removeHeld = (ids: string[]) => setHeldByChat(prev=>{
    const remaining = (prev[draftKey]??[]).filter(note=>!ids.includes(note.id));
    const next = {...prev};
    if(remaining.length) next[draftKey]=remaining; else delete next[draftKey];
    return next;
  });
  const withHeldComments = [input.trim(), ...heldComments.map(note=>note.text)].filter(Boolean).join("\n\n");
  const [replyDraft, setReplyDraft] = useState<Msg | null>(null);
  const [composerAttachmentsByChat, setComposerAttachmentsByChat] = useState<Record<string, ComposerAttachment[]>>({});
  const [composerDragOver, setComposerDragOver] = useState(false);
  const [composerZoom, setComposerZoom] = useState<{ src: string; name: string } | null>(null);

  const toggleReaction = (m: Msg, emoji: string) => {
    setUi((prev) => ({
      ...prev,
      messages: prev.messages.map((x) => {
        if (x.id !== m.id) return x;
        const reactions = { ...(x.reactions ?? {}) };
        const who = reactions[emoji] ?? [];
        reactions[emoji] = who.includes("user") ? who.filter((w) => w !== "user") : [...who, "user"];
        if (reactions[emoji].length === 0) delete reactions[emoji];
        return { ...x, reactions };
      }),
    }));
  };
  const [mentionIdx, setMentionIdx] = useState(0);
  const [mentionClosed, setMentionClosed] = useState(false);
  const [cmdUi, setCmdUi] = useState<{ cmd: "model" | "effort" | "approval" | "reset"; agentId: string | null } | null>(null);
  const [cmdList, setCmdList] = useState<string | null>(null); // typed "/" prefix while picking a command itself
  const [cmdIdx, setCmdIdx] = useState(0);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const openRightTabs = useMemo(() => sanitizeRightTabs(ui.rightTabs), [ui.rightTabs]);
  const activeRightTab = useMemo(() => resolveActiveRightTab(openRightTabs, ui.activeRightTab), [openRightTabs, ui.activeRightTab]);
  const browserUnderlayActive = isBrowserUnderlayActive(ui.rightOpen, activeRightTab, ui.browserTabs);
  useLayoutEffect(() => {
    document.body.classList.toggle("browser-underlay-active", browserUnderlayActive);
    return () => {
      document.body.classList.remove("browser-underlay-active");
    };
  }, [browserUnderlayActive]);
  const [draggingDivider, setDraggingDivider] = useState(false);
  const [diffFilesOpen, setDiffFilesOpen] = useState(true);
  const openBrowserUrl = React.useCallback((url?: string) => {
    if (!supportsBrowserPane) { if (url) openExternalUrl(url); return; }
    const id = uid("b");
    setUi(prev => reduceRightTabs(prev, { type: "new-browser", id, url }));
  }, []);
  const openAppView = React.useCallback(async (msg: Msg) => {
    if (!msg.sessionId || !msg.appView) return;
    try {
      const result = await invoke<Record<string, unknown>>("session_app_view", {
        sessionId: msg.sessionId, turnId: msg.appView.turnId, callId: msg.appView.callId,
      });
      const view = readAppResource(result);
      const id = uid("app");
      setUi(prev => reduceRightTabs(prev, {type: "app", id, view}));
    } catch (error) { showToast(String(error), "error"); }
  }, []);
  const openRightTab = (kind: RightTabKind, ensurePaneOpen = false) => {
    if (kind === "browser") { openBrowserUrl(); return; }
    const tab = kind === "newtab" ? `newtab:${uid("n")}` as const : kind;
    setUi(prev => reduceRightTabs(prev, { type: "open", tab, ensureOpen: ensurePaneOpen }));
  };
  const openProjectFile: OpenProjectFile = (file, permanent = false) => {
    const id = uid("f");
    setUi(prev => reduceRightTabs(prev, { type: "file", file: { ...file, id }, permanent }));
  };
  const closeRightTab = (tab: RightTabKind) => setUi(prev => reduceRightTabs(prev, { type: "close", tab }));
  const navigateBrowserTab = (id: string, url: string) => setUi((prev) => reduceRightTabs(prev, { type: "navigate", id, url }));
  const setBrowserTabTitle = (id: string, expectedUrl: string, title: string) => setUi((prev) =>
    reduceRightTabs(prev, { type: "title", id, url: expectedUrl, title }));
  const moveBrowserHistory = (id: string, delta: -1 | 1) => setUi((prev) => reduceRightTabs(prev, { type: "history", id, delta }));
  const [restoreNote, setRestoreNote] = useState("");
  const [modal, setModal] = useState<AppModal>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [threadMenuFor, setThreadMenuFor] = useState<string | null>(null);
  const [deleteArm, setDeleteArm] = useState<string | null>(null);
  const [showArchivedHome, setShowArchivedHome] = useState(false);
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  const [sidebarFilter, setSidebarFilter] = useState("");
  const termRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef(ui);
  stateRef.current = ui;
  // Apply pure functional UiState transitions to both stateRef.current
  // (synchronously, so back-to-back MCP calls never see stale refs
  // before React re-renders) and React's state queue.
  const commitUi = (updater: (prev: UiState) => UiState): UiState => {
    const rawNext = updater(stateRef.current);
    const next =
      rawNext !== stateRef.current && rawNext.messages !== stateRef.current.messages
        ? (() => {
            const capped = capMessages(rawNext.messages);
            return capped === rawNext.messages ? rawNext : { ...rawNext, messages: capped };
          })()
        : rawNext;
    stateRef.current = next;
    setUi(updater);
    return next;
  };
  const adaptersRef = useRef<AdapterInfo[]>([]);
  adaptersRef.current = adapters;
  // Effective agents (default instances + added instances) for the
  // engine paths that run inside first-render closures.
  const agentListRef = useRef<AdapterInfo[]>([]);
  const agentList = effectiveAgents(ui, adapters);
  agentListRef.current = agentList;
  // Display avatars: an adapter's bundled default icon (the icon
  // of the app it fronts) applies to all of its agents; a custom
  // per-agent icon wins over it.
  const [adapterIcons, setAdapterIcons] = useState<Record<string, string>>({});
  const adapterIconsRef = useRef<Record<string, string>>({});
  adapterIconsRef.current = adapterIcons;
  setLang(ui.lang ?? "ja");
  const displayAvatars = useMemo(() => {
    const m: Record<string, string> = {};
    for (const a of agentList) {
      const d = adapterIcons[adapterIdOf(ui, a.id)];
      if (d) m[a.id] = d;
    }
    for (const [k, v] of Object.entries(avatars)) m[k] = v;
    return m;
  }, [agentList, adapterIcons, avatars]);
  const displayAvatarsRef = useRef<Record<string, string>>({});
  displayAvatarsRef.current = displayAvatars;
  describesRef.current = describes;
  const [decisionAdapters, setDecisionAdapters] = useState<DecisionManifest[]>([]);
  const busyRef = useRef<Record<string, boolean>>({});
  busyRef.current = busy;
  const relayMarks = useRef<Set<string>>(new Set());
  // Board-style notification queues: a shared-thread notification is a
  // flag (the digest is rebuilt at delivery time, so bursts coalesce);
  // a DM delivery keeps its raw texts in order.
  // Item 92: both queues persist across restarts (localStorage,
  // PENDING_STORE_KEY). An entry leaves the queue only when the
  // adapter has accepted the delivery; if it falls back to queued
  // (busy / rate-held) it keeps its original post id and timestamp,
  // so a late re-delivery is recognizable as one.
  const pendingNotify = useRef(new Map<string, PendingNotifyEntry>());
  const pendingReviewsRef = useRef<Map<string, ThreadReviewEntry[]> | null>(null);
  if (!pendingReviewsRef.current) {
    const seeded = new Map<string, ThreadReviewEntry[]>();
    for (const c of initialLoadRef.current!.ui.chats) {
      if (Array.isArray(c.pendingReviews) && c.pendingReviews.length > 0) {
        seeded.set(c.id, c.pendingReviews);
      }
    }
    pendingReviewsRef.current = seeded;
  }
  const pendingReviewsMapRef = pendingReviewsRef as React.MutableRefObject<Map<string, ThreadReviewEntry[]>>;
  // Items 107/108: which post a notification-driven turn is
  // reacting to, keyed by busyKey(chatId, agentId). Consumed by
  // the first message.completed of that turn: a real post gets a
  // replyTo quote of the trigger; a [[no-reply]] instead leaves
  // a 👀 "seen" reaction on the trigger (as does a decision-gate
  // skip, which never starts a turn at all).
  const turnTriggerRef = useRef(new Map<string, { msgId: string; agentId?: string; name: string; excerpt: string }>());
  const noteTurnTrigger = (chatId: string, agentId: string, m?: Msg | null) => {
    if (!m) return;
    turnTriggerRef.current.set(busyKey(chatId, agentId), { msgId: m.id, agentId: m.agentId, name: m.agentId ? agentName(m.agentId) : userDisplayName(stateRef.current), excerpt: m.text.slice(0, 80) });
  };
  const addSeenMark = (msgId: string, agentId: string) => {
    setUi((prev) => ({ ...prev, messages: prev.messages.map((m) => {
      if (m.id !== msgId) return m;
      const who = m.reactions?.["👀"] ?? [];
      if (who.includes(agentId)) return m;
      return { ...m, reactions: { ...(m.reactions ?? {}), "👀": [...who, agentId] } };
    }) }));
  };
  const pendingTurnCursorRef = useRef(new Map<string, PendingCursorTarget>());
  const commitDeliveredCursorForTurn = (chatId: string, agentId: string, sessionId?: string) => {
    const key = busyKey(chatId, agentId);
    const target = pendingTurnCursorRef.current.get(key);
    if (!target) return;
    pendingTurnCursorRef.current.delete(key);
    setUi((prev) => {
      if (!prev.chats.some((c) => c.id === chatId)) return prev;
      const nextCursors = commitDeliveredCursor(prev.deliveryCursors, chatId, agentId, target, sessionId);
      return nextCursors === prev.deliveryCursors ? prev : { ...prev, deliveryCursors: nextCursors };
    });
  };
  const commitSeenCursorForAgent = (chatId: string, agentId: string, msg: Msg) => {
    setUi((prev) => {
      if (!prev.chats.some((c) => c.id === chatId)) return prev;
      const nextCursors = commitSeenCursor(prev.deliveryCursors, chatId, agentId, { msgId: msg.id, ts: msg.ts });
      return nextCursors === prev.deliveryCursors ? prev : { ...prev, deliveryCursors: nextCursors };
    });
  };
  const [decisionCredState, setDecisionCredState] = useState<DecisionCredState | null>(null);
  const [restartPendingAdapters, setRestartPendingAdapters] = useState<Record<string, boolean>>({});
  const refreshRestartPending = async () => {
    try {
      const ids = await invoke<string[]>("adapter_restart_pending_state");
      setRestartPendingAdapters(Object.fromEntries(ids.map((id) => [id, true])));
    } catch { /* ignore */ }
  };
  useEffect(() => {
    void refreshRestartPending();
    let disposed = false;
    let unPending: (() => void) | undefined;
    void listen<{ adapterId?: string; restartPending?: boolean; pendingAdapters?: string[] }>(
      "adapter:restart-pending",
      (ev) => {
        if (disposed || !ev.payload) return;
        const p = ev.payload;
        if (Array.isArray(p.pendingAdapters)) {
          setRestartPendingAdapters(Object.fromEntries(p.pendingAdapters.map((id) => [id, true])));
        } else if (typeof p.adapterId === "string") {
          setRestartPendingAdapters((prev) => {
            const next = { ...prev };
            if (p.restartPending) next[p.adapterId!] = true;
            else delete next[p.adapterId!];
            return next;
          });
        }
      },
    )
      .then((u) => {
        if (disposed) u();
        else unPending = u;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unPending?.();
    };
  }, []);
  const refreshDecisionCredState = async () => {
    try {
      const st = await invoke<DecisionCredState>("decision_cred_state");
      setDecisionCredState(st);
    } catch { /* ignore */ }
  };
  useEffect(() => {
    let disposed = false;
    let unSync: (() => void) | undefined;
    void listen<{
      selectedAdapter?: string;
      syncedAdapters?: string[];
      syncedKeys?: number;
      fromHostName?: string;
    }>("decision-creds-synced", (ev) => {
      if (disposed) return;
      const p = ev.payload ?? {};
      const sel = typeof p.selectedAdapter === "string" ? p.selectedAdapter.trim() : "";
      if (sel) {
        setUi((prev) => (prev.decisionAdapter === sel ? prev : { ...prev, decisionAdapter: sel }));
      }
      void refreshDecisionCredState();
      if (p.fromHostName) {
        showToast(`${p.fromHostName} ${t("から意思決定アダプター設定を同期しました")}`);
      }
    })
      .then((u) => {
        if (disposed) u();
        else unSync = u;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unSync?.();
    };
  }, []);
  const decisionRef = useRef<{ manifest: DecisionManifest | null; credState: DecisionCredState | null }>({ manifest: null, credState: null });
  decisionRef.current = {
    manifest: decisionAdapters.find((m) => m.id === ui.decisionAdapter) ?? null,
    credState: decisionCredState,
  };
  const pendingDirect = useRef(new Map<string, PendingDirectEntry[]>());
  const pendingQueuesRestoredRef = useRef(false);
  // Bumped on every queue mutation so the queued-message stack above
  // the composer re-renders (the queues themselves live in refs).
  const [, setPendingQueueVersion] = useState(0);
  const turnSendTrackerRef = useRef(createTurnSendTracker());
  // Persist both pending queues after every mutation (item 92).
  const savePendingQueues = () => {
    try {
      const direct: Record<string, PendingDirectEntry[]> = {};
      for (const [k, v] of pendingDirect.current) if (v.length > 0) direct[k] = v;
      const notify: Record<string, PendingNotifyEntry> = {};
      for (const [k, v] of pendingNotify.current) notify[k] = v;
      localStorage.setItem(PENDING_STORE_KEY, JSON.stringify({ direct, notify }));
    } catch { /* storage full/blocked: queues stay in memory */ }
    setPendingQueueVersion((v) => v + 1);
  };
  const prunePendingStorage = (validChatIds: ReadonlySet<string>) => {
    try {
      const raw = localStorage.getItem(PENDING_STORE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      const { payload, changed } = prunePendingQueuePayload(parsed, validChatIds);
      if (changed) {
        localStorage.setItem(PENDING_STORE_KEY, JSON.stringify(payload));
      }
    } catch { /* ignore malformed storage */ }
  };
  const removeChatFromPendingStorage = (chatId: string) => {
    try {
      const raw = localStorage.getItem(PENDING_STORE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      const { payload, changed } = removeChatFromPendingPayload(parsed, chatId);
      if (changed) {
        localStorage.setItem(PENDING_STORE_KEY, JSON.stringify(payload));
      }
    } catch { /* ignore */ }
  };
  // Agents parked in an auto-continuation wait (item 93), by
  // busyKey: the waitId and sessionId from the adapter's
  // turn.waiting event. When a user post queues behind such an
  // agent (either queue), the host cancels just that wait with
  // session_cancel_wait; the turn ends as a normal completion,
  // flushPending delivers the post next, and the reserved
  // continuation never fires.
  const continuationWaitRef = useRef(new Map<string, { waitId: string; sessionId: string }>());
  // ---------- Rate-limit hold ----------
  // While an agent's quota window is exhausted, notifications and
  // direct sends to it are parked instead of delivered: shared-thread
  // posts join the usual coalesced-notification set and direct texts
  // queue in pendingDirect, exactly as if the agent were busy. The
  // hold lifts at the window's reset time (or when a fresh
  // rate_limits event shows quota again) and flushPending then
  // delivers what piled up. Adapters that never report rate_limits
  // are covered by the failure path: a turn.failed with errorKind
  // rate_limited parks the agent for RATE_HOLD_FALLBACK_MS.
  const rateHoldRef = useRef(new Map<string, number>()); // busyKey -> hold-until epoch ms
  const RATE_HOLD_FALLBACK_MS = 15 * 60 * 1000;
  const rateHoldUntil = (chatId: string, agentId: string): number => rateHoldRef.current.get(busyKey(chatId, agentId)) ?? 0;
  const isRateHeld = (chatId: string, agentId: string): boolean => rateHoldUntil(chatId, agentId) > Date.now();
  const setRateHold = (chatId: string, agentId: string, untilMs: number, why: string) => {
    if (!stateRef.current.chats.some((c) => c.id === chatId)) return;
    const key = busyKey(chatId, agentId);
    if (untilMs <= (rateHoldRef.current.get(key) ?? 0)) return;
    rateHoldRef.current.set(key, untilMs);
    nlog("notify.rate_hold", { chat: chatId, agent: agentId, until: untilMs, why });
    const d = new Date(untilMs);
    const when = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    setUi((prev) => (prev.chats.some((c) => c.id === chatId)
      ? { ...prev, messages: [...prev.messages, { id: uid("m"), chatId, kind: "activity" as const, text: tf("{name} は使用量上限のため {when} 頃まで通知を保留します", { name: nameOf(agentId), when }), ts: Date.now(), agentId }] }
      : prev));
  };
  const clearRateHold = (chatId: string, agentId: string, flush: boolean) => {
    if (!rateHoldRef.current.delete(busyKey(chatId, agentId))) return;
    nlog("notify.rate_hold_end", { chat: chatId, agent: agentId });
    if (flush) {
      const chat = stateRef.current.chats.find((c) => c.id === chatId);
      if (chat) flushPending(chat, agentId);
    }
  };
  // Hold expiry is also polled: a reset can pass while no event
  // arrives (the agent is silent precisely because it is held).
  useEffect(() => {
    const t = setInterval(() => {
      const now = Date.now();
      for (const [key, until] of [...rateHoldRef.current]) {
        if (until > now) continue;
        rateHoldRef.current.delete(key);
        const [chatId, agentId] = key.split(":");
        nlog("notify.rate_hold_end", { chat: chatId, agent: agentId, expired: true });
        const chat = stateRef.current.chats.find((c) => c.id === chatId);
        if (chat) flushPending(chat, agentId);
      }
    }, 30_000);
    return () => clearInterval(t);
  }, []);
  const transcriptPathRef = useRef(new Map<string, string>());
  const transcriptSigRef = useRef(new Map<string, string>());
  const digestCacheRef = useRef(new Map<string, Promise<string>>());
  const changeCardMarks = useRef<Set<string>>(new Set());
  // Sessions created for run child tasks (increment 4): they are not part
  // of any chat's session map, so the event listener routes them here.
  const taskSessions = useRef<Map<string, { chatId: string; runId: string; taskIdx: number; agentId: string }>>(new Map());
  const sessionInfoCache = useRef(new Map<string, { cwd: string; mode: string; exec: string }>());
  const startedTasks = useRef<Set<string>>(new Set());

  const activeRemotePeerId = activeRemoteWs?.peerId ?? activeRemote?.peerId ?? null;
  const activeRemotePeer = useMemo(
    () => (activeRemotePeerId ? (ui.remotePeers ?? []).find((p) => p.id === activeRemotePeerId) ?? null : null),
    [activeRemotePeerId, ui.remotePeers],
  );
  const activeRemoteRuntime = activeRemotePeerId ? (remoteStates[activeRemotePeerId] ?? null) : null;
  const resolvedRemoteAvatars = useMemo(
    () => resolveRemoteAvatars(adapterIcons, activeRemoteRuntime?.avatars, activeRemoteRuntime?.summary?.agents),
    [adapterIcons, activeRemoteRuntime?.avatars, activeRemoteRuntime?.summary?.agents],
  );
  const activeRemoteWsProject = useMemo(
    () => (activeRemoteWs?.projectId && activeRemoteRuntime?.summary
      ? activeRemoteRuntime.summary.projects.find((p) => p.id === activeRemoteWs.projectId) ?? null
      : null),
    [activeRemoteWs?.projectId, activeRemoteRuntime?.summary],
  );
  const activeRemoteChat = useMemo<PeerChat | null>(
    () => (activeRemote && activeRemoteRuntime?.summary
      ? activeRemoteRuntime.summary.chats.find((c) => c.id === activeRemote.chatId) ?? null
      : null),
    [activeRemote, activeRemoteRuntime?.summary],
  );
  const activeRemoteMsgs = useMemo<Msg[]>(
    () => (activeRemote && activeRemoteRuntime
      ? ((activeRemoteRuntime.messagesByChat[activeRemote.chatId] ?? []) as Msg[])
      : []),
    [activeRemote, activeRemoteRuntime],
  );
  const isRemoteActive = Boolean((activeRemote || activeRemoteWs) && activeRemotePeer);
  const activeChat = useMemo(
    () => (isRemoteActive ? null : (ui.chats.find((c) => c.id === ui.activeChatId) ?? null)),
    [isRemoteActive, ui.chats, ui.activeChatId],
  );
  const activeMsgs = useMemo(
    () => (isRemoteActive ? [] : ui.messages.filter((m) => m.chatId === ui.activeChatId)),
    [isRemoteActive, ui.messages, ui.activeChatId],
  );
  const displayMsgs = isRemoteActive ? activeRemoteMsgs : activeMsgs;

  const persistTimerRef = useRef<number | null>(null);
  const persistDirtyRef = useRef(false);
  const persistResultRef = useRef<PersistResult>("ok");
  const flushUiStorage = () => {
    if (!persistDirtyRef.current) return;
    persistDirtyRef.current = false;
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    const result = persistState(localStorage, STORE_KEY, sanitizeUiForStorage(stateRef.current));
    if (result !== persistResultRef.current) {
      persistResultRef.current = result;
      if (result !== "ok") nlog("storage.persist", { result });
      if (result === "trimmed") showToast(t("保存領域がいっぱいのため、次回起動時に古い投稿の一部が表示されません。不要なスレッドを削除すると解消します。"), "error", 0);
      if (result === "failed") showToast(t("保存領域がいっぱいで、変更を保存できていません。不要なスレッドを削除してください。"), "error", 0);
    }
  };
  useEffect(() => {
    if (initialLoadRef.current?.damaged) showToast(t("保存データを読み込めなかったため、初期状態で起動しました。元のデータは「設定 ＞ データ」に保管しています。"), "error", 0);
  }, []);
  useEffect(() => {
    if (!secretsReady) return;
    persistDirtyRef.current = true;
    if (persistTimerRef.current !== null) window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = window.setTimeout(flushUiStorage, 600);
    return () => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
    };
  }, [ui, secretsReady]);
  useEffect(() => {
    if (!secretsReady) return;
    const onHide = () => {
      if (document.visibilityState === "hidden") flushUiStorage();
    };
    window.addEventListener("beforeunload", flushUiStorage);
    document.addEventListener("visibilitychange", onHide);
    const stopping = listen("serve-stopping", flushUiStorage);
    return () => {
      void stopping.then((off) => off());
      window.removeEventListener("beforeunload", flushUiStorage);
      document.removeEventListener("visibilitychange", onHide);
      flushUiStorage();
    };
  }, [secretsReady]);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const legacy = initialLoadRef.current?.legacySecrets;
      let migratedOk = true;
      if (legacy?.decisionCreds) {
        for (const [adapterId, values] of Object.entries(legacy.decisionCreds)) {
          try {
            await invoke("set_decision_creds", { adapterId, values });
          } catch (err) {
            migratedOk = false;
            nlog("startup.migrate_decision_creds_error", { adapterId, err: String(err) });
          }
        }
      }
      if (legacy?.homeSecret) {
        try {
          await invoke<string>("mobile_relay_secret_ensure", { legacySecret: legacy.homeSecret });
        } catch (err) {
          migratedOk = false;
          nlog("startup.migrate_relay_secret_error", { err: String(err) });
        }
      }
      if (migratedOk) {
        if (!cancelled) {
          try {
            localStorage.setItem(STORE_KEY, JSON.stringify(sanitizeUiForStorage(stateRef.current)));
            if (legacy?.hasLegacyKey) localStorage.removeItem(LEGACY_KEY);
          } catch { /* ignore storage errors */ }
          setSecretsReady(true);
        }
      }
      try {
        await invoke("set_decision_adapter", { adapterId: (stateRef.current.decisionAdapter ?? "").trim() });
      } catch (err) {
        nlog("startup.sync_decision_adapter_error", { err: String(err) });
      }
      if (!cancelled) await refreshDecisionCredState();
    })();
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    void invoke<string[]>("list_decision_adapters").then((raws) => {
      const byId = new Map<string, DecisionManifest>();
      for (const raw of raws) {
        try {
          const m = JSON.parse(raw) as DecisionManifest;
          if (m && m.id && m.kind === "decision" && m.transport?.url && m.transport?.model) byId.set(m.id, m);
        } catch { /* a broken package is skipped, never fatal */ }
      }
      setDecisionAdapters([...byId.values()]);
    }).catch(() => undefined);
  }, []);
  useEffect(() => {
    applyThemeToDocument(ui);
  }, [ui.theme, ui.customTheme, ui.customThemes, ui.customCss, ui.customCssOff]);
  const resolvedTermTheme = useMemo(
    () => termThemeFor(ui),
    [ui.theme, ui.customTheme, ui.customThemes],
  );
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--chat-maxw", ui.chatMaxW === 0 ? "none" : `${ui.chatMaxW ?? 860}px`);
    root.setProperty("--chat-fit", `${ui.chatMaxW || (ui.chatMaxW === 0 ? 99999 : 860)}px`);
    root.setProperty("--part-w", `${partDragW ?? ui.partPanelW ?? 236}px`);
    root.setProperty("--avatar-size", `${ui.iconSize == null ? 40 : Math.max(32, ui.iconSize)}px`);
    root.setProperty("--font-size", `${ui.fontSize ?? 14}px`);
  }, [ui.chatMaxW, ui.iconSize, ui.fontSize, ui.partPanelW, partDragW]);

  const loadAdapters = async () => {
    const list = await invoke<AdapterInfo[]>("list_adapters");
    setAdapters(list);
    void (async () => {
      const icons: Record<string, string> = {};
      await Promise.all(list.map(async (a) => {
        const url = await invoke<string | null>("adapter_default_icon", { adapterId: a.id }).catch(() => null);
        if (url) icons[a.id] = url;
      }));
      setAdapterIcons(icons);
    })();
    const agentIds = effectiveAgents(stateRef.current, list).map((a) => a.id);
    const avatarsPromise = Promise.all(
      agentIds.map(async (id): Promise<[string, string | null, AvatarFrame | null]> => {
        const [url, fr] = await Promise.all([
          invoke<string | null>("agent_avatar", { adapterId: id }).catch(() => null),
          invoke<AvatarFrame | null>("agent_avatar_frame", { adapterId: id }).catch(() => null),
        ]);
        return [id, url, fr];
      }),
    ).then((avatarEntries) => {
      const foundAvatars: Record<string, string> = {};
      const foundFrames: Record<string, AvatarFrame> = {};
      for (const [id, url, fr] of avatarEntries) {
        if (url) foundAvatars[id] = url;
        if (fr) foundFrames[id] = fr;
      }
      if (Object.keys(foundAvatars).length) setAvatars((prev) => ({ ...prev, ...foundAvatars }));
      if (Object.keys(foundFrames).length) setAvatarFrames((prev) => ({ ...prev, ...foundFrames }));
    });
    const describePromise = Promise.all(
      list.map(async (a): Promise<[string, DescribeResult] | null> => {
        try {
          const d = await invoke<DescribeResult>("adapter_describe", { adapterId: a.id });
          return [a.id, normalizeDescribe(d)];
        } catch {
          return null;
        }
      }),
    ).then((describeEntries) => {
      const nextDescribes: Record<string, DescribeResult> = {};
      for (const entry of describeEntries) {
        if (entry) nextDescribes[entry[0]] = entry[1];
      }
      if (Object.keys(nextDescribes).length) {
        setDescribes((prev) => ({ ...prev, ...nextDescribes }));
      }
    });
    await Promise.all([describePromise, avatarsPromise]);
  };

  const loadUserAvatar = async () => {
    try {
      const url = await invoke<string | null>("agent_avatar", { adapterId: USER_AVATAR_ID });
      if (url) setAvatars((prev) => ({ ...prev, [USER_AVATAR_ID]: url }));
    } catch { /* no custom user icon */ }
    try {
      const fr = await invoke<AvatarFrame | null>("agent_avatar_frame", { adapterId: USER_AVATAR_ID });
      if (fr) setAvatarFrames((prev) => ({ ...prev, [USER_AVATAR_ID]: fr }));
    } catch { /* no custom user framing */ }
  };

  // Adopt this machine's default root (the backend's OS home
  // directory) for new chats and project dialogs, and backfill
  // any chat whose cwd was left empty before startup resolved.
  const adoptLocalDefaultRoot = async () => {
    const root = (await invoke<string>("default_project_root")).trim();
    if (!root) return;
    DEFAULT_ROOT = root;
    setDefaultRoot(root);
    setUi((prev) => {
      if (!prev.chats.some((c) => !c.cwd)) return prev;
      return {
        ...prev,
        chats: prev.chats.map((c) => (!c.cwd ? { ...c, cwd: root } : c)),
      };
    });
  };

  useEffect(() => {
    try {
      prunePendingStorage(new Set(stateRef.current.chats.map((c) => c.id)));
    } catch (err) { nlog("startup.prune_pending_error", { err: String(err) }); }
    void (async () => {
      try { await adoptLocalDefaultRoot(); } catch (err) { nlog("startup.default_root_error", { err: String(err) }); }
      try { await loadUserAvatar(); } catch { /* no custom user icon */ }
      try { await loadAdapters(); } catch { return; }
      // Each startup subsystem runs in its own guard: one
      // throwing must not silently take the others down with it.
      try { restorePendingQueues(); } catch (err) { nlog("startup.restore_pending_error", { err: String(err) }); }
      try { await restoreAllTranscripts(); } catch (err) { nlog("startup.restore_transcripts_error", { err: String(err) }); }
      try {
        const audit = await invoke<{ items?: { reasons?: string[] }[] }>("worktree_audit");
        const flagged = (audit?.items ?? []).filter((it) => (it.reasons?.length ?? 0) > 0);
        if (flagged.length > 0) {
          nlog("startup.worktree_audit", { flagged: flagged.length, total: audit?.items?.length ?? 0 });
          showToast(
            `${t("未整理の worktree が")} ${flagged.length} ${t("件あります（設定 ＞ データ から確認・破棄できます）")}`,
            "info",
          );
        }
      } catch (err) {
        nlog("startup.worktree_audit_error", { err: String(err) });
      }
    })();
  }, []);

  const activeWorkspaceProject = useMemo(
    () => ui.activeWorkspace === HOME_WS ? null : ui.projects.find((p) => p.id === ui.activeWorkspace) ?? null,
    [ui.activeWorkspace, ui.projects],
  );
  const diffSourceCwd = activeRemotePeerId
    ? activeRemoteChat?.cwd || activeRemoteWsProject?.folder || ""
    : activeChat?.cwd || activeWorkspaceProject?.folder || "";
  const diffCwd = activeRemotePeerId && activeRemoteRuntime?.status !== "online" ? "" : diffSourceCwd;
  const diffProject = activeRemotePeerId ? activeRemoteWsProject : activeWorkspaceProject;
  const diffProjectId = diffProject?.id ?? null;
  const diffChatId = (activeRemotePeerId ? activeRemoteChat : activeChat)?.id ?? null;
  const diffTargetKey = JSON.stringify([activeRemotePeerId, diffProjectId, diffChatId, diffSourceCwd]);
  const diffCommentThreads = useMemo(() => {
    if (diffChatId || !diffProjectId) return [];
    const chats = activeRemotePeerId ? activeRemoteRuntime?.summary?.chats ?? [] : ui.chats;
    return chats.filter((chat) => chat.projectId === diffProjectId && !chat.dmAgent && !chat.archived);
  }, [diffChatId, diffProjectId, activeRemotePeerId, activeRemoteRuntime?.summary?.chats, ui.chats]);
  const { gitText, gitReviewRevision, loadLegacyGit, refreshGit, beginGitDetail, skipNextGitRefreshRef } = useGitDiff(
    diffCwd, activeRemotePeerId, activeRemotePeerId ? activeRemoteChat?.id : activeChat?.id, ui.rightOpen, activeRightTab,
  );

  // A turn can end (turn.completed / failed) without its
  // message.completed ever arriving; the streamed bubble would then
  // sit in the thread with its caret forever. Finalize any stray
  // streaming message for the session: a lost no-reply turn still
  // follows the board rule and is removed, anything else is settled
  // as a normal message.
  const finalizeStrayStreaming = (chatId: string, sessionId?: string) => {
    setUi((prev) => {
      let changed = false;
      const msgs: Msg[] = [];
      for (const m of prev.messages) {
        if (m.chatId === chatId && m.kind === "agent" && m.streaming && (sessionId === undefined || m.sessionId === sessionId)) {
          changed = true;
          if (m.text.trim() === "[[no-reply]]") continue;
          msgs.push({ ...m, streaming: false });
        } else {
          msgs.push(m);
        }
      }
      return changed ? { ...prev, messages: msgs } : prev;
    });
  };

  // Messages left streaming by a previous app run can never complete
  // now; settle them once on startup with the same rule.
  useEffect(() => {
    setUi((prev) => {
      let changed = false;
      const msgs: Msg[] = [];
      for (const m of prev.messages) {
        if (m.kind === "agent" && m.streaming) {
          changed = true;
          if (m.text.trim() === "[[no-reply]]") continue;
          msgs.push({ ...m, streaming: false });
        } else {
          msgs.push(m);
        }
      }
      return changed ? { ...prev, messages: msgs } : prev;
    });
  }, []);

  // event stream: route by sessionId -> (chat, agent)
  useEffect(() => {
    const pendingDeltas = new Map<string, { chatId: string; agentId: string; sessionId: string; text: string }>();
    let cancelDeltaFlush: (() => void) | null = null;
    const flushPendingDeltas = () => {
      cancelDeltaFlush?.();
      cancelDeltaFlush = null;
      if (pendingDeltas.size === 0) return;
      const batch = [...pendingDeltas.values()];
      pendingDeltas.clear();
      commitUi((prev) => {
        let msgs: Msg[] | null = null;
        for (const item of batch) {
          if (!prev.chats.some((c) => c.id === item.chatId)) continue;
          if (!msgs) msgs = [...prev.messages];
          let foundIdx = -1;
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (m.chatId === item.chatId && m.kind === "agent" && m.streaming && m.sessionId === item.sessionId) {
              foundIdx = i;
              break;
            }
          }
          if (foundIdx >= 0) {
            const cur = msgs[foundIdx];
            msgs[foundIdx] = { ...cur, text: cur.text + item.text };
          } else {
            msgs.push({ id: uid("m"), chatId: item.chatId, kind: "agent", text: item.text, ts: Date.now(), streaming: true, agentId: item.agentId, sessionId: item.sessionId });
          }
        }
        return msgs ? { ...prev, messages: msgs } : prev;
      });
    };
    const recordUsage = (chatId: string, agentId: string, event: Record<string, unknown>) => {
      const delta = usageFromEvent(event);
      if (!delta) return;
      const key = `${chatId}:${agentId}`;
      setUi((prev) => ({
        ...prev, usageTotals: { ...prev.usageTotals, [key]: addUsage(prev.usageTotals?.[key], delta) },
      }));
    };
    const un = listen<Record<string, unknown>>("adapter-event", (ev) => {
      const e = ev.payload as { type?: string; sessionId?: string; text?: string; delta?: string };
      const sessionId = e.sessionId;
      if (!sessionId || !e.type) return;
      const taskRef = taskSessions.current.get(sessionId);
      if (taskRef) {
        if (e.type === "usage") recordUsage(taskRef.chatId, taskRef.agentId, ev.payload);
        else handleTaskEventRef.current(taskRef, e);
        return;
      }
      let owner: { chat: ChatThread; agentId: string } | null = null;
      for (const c of stateRef.current.chats) {
        const found = Object.entries(c.sessions).find(([, sid]) => sid === sessionId);
        if (found) { owner = { chat: c, agentId: found[0] }; break; }
      }
      if (!owner) return;
      const chatId = owner.chat.id;
      const agentId = owner.agentId;
      const push = (m: Omit<Msg, "id" | "chatId" | "ts">) =>
        setUi((prev) => (prev.chats.some((c) => c.id === chatId)
          ? { ...prev, messages: capMessages([...prev.messages, { ...m, id: uid("m"), chatId, ts: Date.now() }]) }
          : prev));
      switch (e.type) {
        case "message.delta": {
          const delta = e.text ?? e.delta ?? "";
          if (!delta) break;
          const dKey = `${chatId}:${sessionId}`;
          const existing = pendingDeltas.get(dKey);
          if (existing) existing.text += delta;
          else pendingDeltas.set(dKey, { chatId, agentId, sessionId, text: delta });
          cancelDeltaFlush ??= onNextFrame(flushPendingDeltas);
          break;
        }
        case "message.completed": {
          flushPendingDeltas();
          const streamed = [...stateRef.current.messages].reverse().find((m) => m.chatId === chatId && m.kind === "agent" && m.streaming && m.sessionId === sessionId);
          const streamedId = streamed?.id;
          let fullText = e.text ?? streamed?.text ?? "";
          // A trailing [[no-reply]] after real content is a marker
          // leak (observed with Antigravity, 2026-11-21): strip just
          // the marker; a reply that is ONLY the marker stays a
          // no-reply (handled below).
          if (fullText.trim() !== "[[no-reply]]") {
            fullText = fullText.replace(/\s*\[\[no-reply\]\]\s*$/, "");
          }
          // Board rule: an agent with nothing to add answers
          // [[no-reply]]; that turn never reaches the thread.
          const noReply = !owner.chat.dmAgent && fullText.trim() === "[[no-reply]]";
          // Items 107/108: consume this turn's trigger post (set
          // when a notification started the turn). A real post
          // quotes it via replyTo; a no-reply leaves a 👀 on it.
          const trig = !owner.chat.dmAgent ? turnTriggerRef.current.get(busyKey(chatId, agentId)) : undefined;
          if (trig) turnTriggerRef.current.delete(busyKey(chatId, agentId));
          let chatForFanout: ChatThread = owner.chat;
          let roleChangeSummary = "";
          let nextRolesToSave: Record<string, ThreadAgentRole> | null = null;
          let workflowRes: ReturnType<typeof parseWorkflowDirectives> | null = null;
          let fanoutPlan: ReturnType<typeof resolveAgentFanoutPlan> | null = null;
          if (!noReply && !owner.chat.dmAgent && fullText) {
            const parts = participantsOf(owner.chat);
            const roleRes = applyConductorRoleDirectives({
              text: fullText,
              senderAgentId: agentId,
              participants: parts,
              currentRoles: owner.chat.participantRoles,
            });
            if (roleRes.hadDirective) {
              fullText = roleRes.cleanedText;
              if (roleRes.changes.length > 0) {
                nextRolesToSave = roleRes.nextRoles;
                roleChangeSummary = roleRes.changes
                  .map((c) => `${nameOf(c.agentId)} → ${c.role}`)
                  .join("、");
                chatForFanout = { ...owner.chat, participantRoles: roleRes.nextRoles };
                stateRef.current = {
                  ...stateRef.current,
                  chats: stateRef.current.chats.map((c) =>
                    c.id === chatId ? { ...c, participantRoles: roleRes.nextRoles } : c,
                  ),
                };
                if (!fullText) {
                  fullText = tf("Role を設定しました：{roleChangeSummary}", { roleChangeSummary });
                }
              }
            }
            const wf = parseWorkflowDirectives({
              text: fullText,
              senderAgentId: agentId,
              senderSessionId: sessionId,
              participants: parts,
              roles: chatForFanout.participantRoles,
              currentReviews: pendingReviewsMapRef.current.get(chatId),
              replyToAgentId: trig?.agentId,
              userMarker: USER_MARKER,
            });
            workflowRes = wf;
            pendingReviewsMapRef.current.set(chatId, wf.nextReviews);
            fullText = wf.cleanedText;
            if (!fullText) {
              if (wf.isDecision) fullText = t("オーナーの判断をお願いします。");
              else if (wf.taskDone) fullText = t("タスクを完了しました。");
              else if (wf.reviewFix) fullText = t("修正を依頼しました。");
              else if (wf.reviewOk) fullText = t("レビュー OK です。");
              else if (wf.mergeRequest) fullText = t("完了した変更のベースブランチ統合を申請します。");
              else if (wf.pinnedDecisions.length > 0) fullText = tf("確定事項を記録しました：{v}", { v: wf.pinnedDecisions.join(" / ") });
              else if (wf.resetTargets.length > 0) fullText = t("対象エージェントのセッションをリセットしました。");
            }
            const mentioned = parseMentions(fullText, agentListRef.current);
            fanoutPlan = resolveAgentFanoutPlan({
              senderAgentId: agentId,
              participants: parts,
              roles: chatForFanout.participantRoles,
              mentioned,
              directives: wf,
              nameOf,
              userMarker: USER_MARKER,
            });
            if (wf.pinnedDecisions.length > 0) {
              fanoutPlan.systemNotes.push(tf("確定事項を記録しました：{v}", { v: wf.pinnedDecisions.join(" / ") }));
            }
          }
          commitDeliveredCursorForTurn(chatId, agentId, sessionId);
          // Image attachments (spec v1.4): the event names files on
          // this machine; the host copies them into its own store
          // before the message finalizes, so the chat keeps them even
          // if the agent's worktree is discarded later.
          const rawAtts = (e as { attachments?: { name?: string; path?: string }[] }).attachments;
          const finalize = (atts: MsgAttachment[]) => {
            setUi((prev) => {
              if (!prev.chats.some((c) => c.id === chatId)) return prev;
              const needChatUpdate =
                !!nextRolesToSave ||
                !!workflowRes?.isDecision ||
                (workflowRes?.pinnedDecisions.length ?? 0) > 0 ||
                !!workflowRes?.taskDone ||
                !!workflowRes?.reviewFix ||
                !!workflowRes?.reviewOk;
              const nextChats = needChatUpdate
                ? prev.chats.map((c) => {
                    if (c.id !== chatId) return c;
                    let nextLog = c.decisionLog;
                    if (workflowRes?.pinnedDecisions.length) {
                      for (const item of workflowRes.pinnedDecisions) {
                        nextLog = appendDecisionLog(nextLog, item);
                      }
                    }
                    const nextReviews = workflowRes && (workflowRes.taskDone || workflowRes.reviewFix || workflowRes.reviewOk)
                      ? workflowRes.nextReviews
                      : undefined;
                    return {
                      ...c,
                      ...(nextRolesToSave ? { participantRoles: nextRolesToSave } : {}),
                      ...(nextLog !== c.decisionLog ? { decisionLog: nextLog } : {}),
                      ...(nextReviews !== undefined ? { pendingReviews: nextReviews.length > 0 ? nextReviews : undefined } : {}),
                      ...(workflowRes?.isDecision
                        ? { awaitingDecision: { byAgentId: agentId, summary: fullText.slice(0, 120), at: Date.now() } }
                        : {}),
                    };
                  })
                : prev.chats;
              const msgs = [...prev.messages];
              // Attachments make this call async (files are copied
              // into the host store first), and turn.completed's
              // stray-streaming cleanup can settle the bubble in the
              // meantime, clearing its streaming flag — so resolve
              // the target by the id captured when this event
              // arrived first, and only then by the streaming flag.
              let index = streamedId ? msgs.findIndex((m) => m.id === streamedId) : -1;
              if (index < 0) index = msgs.findLastIndex((m) => m.chatId === chatId && m.kind === "agent" && m.streaming && m.sessionId === sessionId);
              if (noReply) {
                if (index >= 0) msgs.splice(index, 1);
                let out = msgs;
                if (trig) {
                  out = out.map((m) => {
                    if (m.id !== trig.msgId) return m;
                    const who = m.reactions?.["👀"] ?? [];
                    return who.includes(agentId) ? m : { ...m, reactions: { ...(m.reactions ?? {}), "👀": [...who, agentId] } };
                  });
                }
                return { ...prev, chats: nextChats, messages: out };
              }
              if (index >= 0) {
                const last = msgs[index];
                msgs[index] = {
                  ...last, streaming: false,
                  ...(e.text !== undefined || nextRolesToSave || workflowRes ? { text: fullText } : {}),
                  ...(atts.length ? { attachments: atts } : {}),
                  ...(trig && !last.replyTo ? { replyTo: { msgId: trig.msgId, agentId: trig.agentId, name: trig.name, excerpt: trig.excerpt } } : {}),
                };
              } else if (e.text !== undefined && (fullText || atts.length)) {
                msgs.push({ id: uid("m"), chatId, kind: "agent", text: fullText, ts: Date.now(), agentId, sessionId, ...(atts.length ? { attachments: atts } : {}), ...(trig ? { replyTo: { msgId: trig.msgId, agentId: trig.agentId, name: trig.name, excerpt: trig.excerpt } } : {}) });
              }
              if (roleChangeSummary) {
                msgs.push({
                  id: uid("m"),
                  chatId,
                  kind: "system",
                  text: tf("Conductor（{name}）が Role を設定しました：{roleChangeSummary}", { name: nameOf(agentId), roleChangeSummary }),
                  ts: Date.now(),
                });
              }
              if (fanoutPlan?.systemNotes.length) {
                for (const noteText of fanoutPlan.systemNotes) {
                  msgs.push({
                    id: uid("m"),
                    chatId,
                    kind: "system",
                    text: noteText,
                    ts: Date.now(),
                  });
                }
              }
              return { ...prev, chats: nextChats, messages: msgs };
            });
          };
          if (!noReply && Array.isArray(rawAtts) && rawAtts.length) {
            void (async () => {
              const stored: MsgAttachment[] = [];
              for (const r of rawAtts.slice(0, 6)) {
                if (!r?.path) continue;
                try {
                  const one = await invoke<MsgAttachment | null>("store_attachment", { path: r.path, name: r.name ?? "" });
                  if (one) stored.push(one);
                } catch { /* a failed copy drops just that image */ }
              }
              if (!stateRef.current.chats.some((c) => c.id === chatId)) return;
              finalize(stored);
            })();
          } else {
            finalize([]);
          }
          // A real new post notifies the other participants (they
          // check the thread and reply only if they have something).
          // The completed message itself goes along explicitly: in
          // state it may still be flagged streaming at this point.
          if (!noReply && fullText && !owner.chat.dmAgent) {
            const extra: Msg = {
              id: streamed?.id ?? uid("m"),
              chatId,
              kind: "agent",
              text: fullText,
              ts: Date.now(),
              agentId,
              sessionId,
              ...(trig ? { replyTo: { msgId: trig.msgId, agentId: trig.agentId, name: trig.name, excerpt: trig.excerpt } } : {}),
            };
            const targets = fanoutPlan ? fanoutPlan.targets : participantsOf(chatForFanout).filter((a) => a !== agentId);
            if (targets.length > 0) {
              const dispatchFanout = (extraWorktreeNote?: string) => {
                const combinedNote = [fanoutPlan?.workflowNote, extraWorktreeNote].filter(Boolean).join("\n\n") || undefined;
                nlog("completed.fanout", {
                  chat: chatId,
                  agent: agentId,
                  session: sessionId,
                  textLen: fullText.length,
                  targets,
                  decision: !!workflowRes?.isDecision,
                  userOnly: !!workflowRes?.userOnlyMention,
                  hasWorktreeMeta: !!extraWorktreeNote,
                });
                fanoutNotify(chatForFanout, targets, extra, fanoutPlan ? {
                  bypassGateFor: fanoutPlan.bypassGateFor,
                  interruptAgents: fanoutPlan.interruptAgents,
                  note: combinedNote,
                } : undefined);
              };
              if (workflowRes?.taskDone && sessionId) {
                void (async () => {
                  let wtNote = "";
                  try {
                    const st = await invoke<WorktreeStatusLike>("worktree_status", { sessionId });
                    wtNote = formatWorktreeReviewContext({
                      executorLabel: `${nameOf(agentId)}（@${agentId}）`,
                      status: st,
                    });
                  } catch { /* no worktree or status unavailable */ }
                  dispatchFanout(wtNote || undefined);
                })();
              } else {
                dispatchFanout();
              }
            } else {
              nlog("completed.nofanout", { chat: chatId, agent: agentId, session: sessionId, reason: workflowRes?.userOnlyMention ? "user-only" : "no-targets" });
            }
            if (workflowRes?.mergeRequest) {
              void handleConductorMergeRef.current(chatId, agentId, workflowRes.mergeRequest.executorId);
            }
            if (workflowRes?.resetTargets.length) {
              resetAgentSessionsRef.current(chatId, workflowRes.resetTargets, tf("Conductor（{name}）の指示", { name: nameOf(agentId) }));
            }
          } else {
            nlog("completed.nofanout", { chat: chatId, agent: agentId, session: sessionId, reason: noReply ? "no-reply" : !fullText ? "empty" : "dm" });
          }
          break;
        }
        case "tool.activity": {
          const t = e as { summary?: string; status?: string; turnId?: string; changedFiles?: unknown; appView?: Msg["appView"] };
          const changedFiles = t.status === "done" && Array.isArray(t.changedFiles)
            ? t.changedFiles.filter((file): file is string => typeof file === "string" && file.length > 0) : [];
          push({ kind: "activity", text: t.summary ?? "tool", toolStatus: t.status, agentId, sessionId,
            ...(changedFiles.length ? { changedFiles, turnId: t.turnId } : {}),
            ...(t.appView && typeof t.appView.callId === "string" && typeof t.appView.turnId === "string" && typeof t.appView.title === "string" ? {appView: t.appView} : {}) });
          break;
        }
        case "turn.waiting": {
          const w = e as { waiting?: boolean; waitId?: string; seconds?: number };
          const key = busyKey(chatId, agentId);
          if (w.waiting && w.waitId) continuationWaitRef.current.set(key, { waitId: w.waitId, sessionId });
          else continuationWaitRef.current.delete(key);
          nlog("turn.waiting", { chat: chatId, agent: agentId, waiting: !!w.waiting, waitId: w.waitId ?? null, seconds: w.seconds ?? null });
          // Second of the two check moments (item 93): the wait
          // may start after the user's post was already queued.
          if (w.waiting) maybeCutWait(owner.chat, agentId);
          break;
        }
        case "tool.requested": {
          // Host-provided tools (spec v1.7): the adapter asks the host
          // to run a tool; the host gates it (approval policy) and
          // answers with tool.respond.
          const t = e as { callId?: string; name?: string; args?: Record<string, unknown> };
          if (t.callId && t.name) {
            void handleHostTool(owner.chat, agentId, sessionId, { callId: t.callId, name: t.name, args: t.args ?? {} });
          }
          break;
        }
        case "approval.requested": {
          const a = e as unknown as ApprovalState;
          if (tryAutoApprove(chatId, agentId, sessionId, a)) break;
          push({ kind: "approval", text: a.summary ?? t("承認リクエスト"), agentId, sessionId, approval: { approvalId: a.approvalId, kind: a.kind, summary: a.summary, detail: a.detail, choices: a.choices ?? ["allow", "deny"] } });
          break;
        }
        case "approval.resolved": {
          const r = e as { approvalId?: string; decision?: string };
          setUi((prev) => ({
            ...prev,
            messages: prev.messages.map((m) => (m.approval && m.approval.approvalId === r.approvalId ? { ...m, approval: { ...m.approval, decision: r.decision } } : m)),
          }));
          break;
        }
        case "usage":
          recordUsage(chatId, agentId, ev.payload);
          break;
        case "rate_limits": {
          const rl = e as { windows?: { key: string; remaining: number; resetsAt?: number | null }[] };
          if (Array.isArray(rl.windows) && rl.windows.length) {
            const key = `${chatId}:${agentId}`;
            setUi((prev) => ({ ...prev, rateLimits: { ...(prev.rateLimits ?? {}), [key]: { windows: rl.windows!, at: Date.now() } } }));
            // Any exhausted window blocks sends until it resets;
            // recovery is when no window is exhausted anymore.
            const nowS = Date.now() / 1000;
            const exhausted = rl.windows.filter((w) => w.remaining <= 0);
            if (exhausted.length) {
              const untilMs = Math.max(...exhausted.map((w) => (w.resetsAt && w.resetsAt > nowS ? w.resetsAt * 1000 : Date.now() + RATE_HOLD_FALLBACK_MS)));
              setRateHold(chatId, agentId, untilMs, "rate_limits");
            } else {
              clearRateHold(chatId, agentId, true);
            }
          }
          break;
        }
        case "session.started": {
          noteSessionStartedDuringSend(turnSendTrackerRef.current, busyKey(chatId, agentId));
          break;
        }
        case "turn.completed": {
          flushPendingDeltas();
          const key = busyKey(chatId, agentId);
          nlog("turn.end", { kind: "completed", chat: chatId, agent: agentId, session: sessionId });
          commitDeliveredCursorForTurn(chatId, agentId, sessionId);
          finalizeStrayStreaming(chatId, sessionId);
          const stNow = stateRef.current;
          const curRight = resolveActiveRightTab(sanitizeRightTabs(stNow.rightTabs), stNow.activeRightTab);
          if (stNow.rightOpen && curRight === "diff" && stNow.activeChatId === chatId) {
            void refreshGit(owner.chat.cwd);
          }
          // Phase 2 increment 1: if this session worked in a worktree and
          // left changes, offer them as a change card (merge is human-only).
          void offerChangeCardRef.current(chatId, agentId, sessionId);
          if (handleTerminalTurnEvent(turnSendTrackerRef.current, key) === "flush-now") {
            clearTurnAndFlush(owner.chat, agentId, key);
          }
          break;
        }
        case "turn.failed":
        case "session.failed": {
          flushPendingDeltas();
          const key = busyKey(chatId, agentId);
          pendingTurnCursorRef.current.delete(key);
          nlog("turn.end", { kind: e.type, chat: chatId, agent: agentId, session: sessionId });
          finalizeStrayStreaming(chatId, sessionId);
          const f = e as { errorKind?: string; detail?: string };
          push({ kind: "system", text: failureNote(nameOf(agentId), f) });
          if (f.errorKind === "rate_limited") {
            const q = stateRef.current.rateLimits?.[key];
            const nowS = Date.now() / 1000;
            const resets = (q?.windows ?? []).filter((w) => w.remaining <= 0).map((w) => w.resetsAt ?? 0).filter((s) => s > nowS);
            setRateHold(chatId, agentId, resets.length ? Math.max(...resets) * 1000 : Date.now() + RATE_HOLD_FALLBACK_MS, "turn_failed");
          }
          if (handleTerminalTurnEvent(turnSendTrackerRef.current, key) === "flush-now") {
            clearTurnAndFlush(owner.chat, agentId, key);
          }
          break;
        }
        case "session.completed": {
          flushPendingDeltas();
          const key = busyKey(chatId, agentId);
          nlog("turn.end", { kind: "session.completed", chat: chatId, agent: agentId, session: sessionId });
          finalizeStrayStreaming(chatId, sessionId);
          if (handleTerminalTurnEvent(turnSendTrackerRef.current, key) === "flush-now") {
            clearTurnAndFlush(owner.chat, agentId, key);
          }
          break;
        }
        default: break;
      }
    });
    return () => {
      cancelDeltaFlush?.();
      void un.then((f) => f()).catch(() => undefined);
    };
  }, []);

  useEffect(() => { setCmdUi(null); setReplyDraft(null); }, [ui.activeChatId, activeRemote?.peerId, activeRemote?.chatId]);
  useEffect(() => { termRef.current?.scrollTo({ top: termRef.current.scrollHeight }); }, [displayMsgs.length, activeRightTab, ui.rightOpen]);

  // ---------- actions ----------
  const patchChat = (chatId: string, patch: Partial<ChatThread>) =>
    commitUi((prev) => ({ ...prev, chats: prev.chats.map((c) => (c.id === chatId ? { ...c, ...patch } : c)) }));

  const withTab = (prev: UiState, chatId: string): UiState => {
    const chat = prev.chats.find((c) => c.id === chatId);
    if (!chat) return prev;
    const ws = wsOfChat(chat);
    const tabs = prev.openTabs[ws] ?? [];
    return {
      ...prev, activeWorkspace: ws, activeChatId: chatId,
      openTabs: { ...prev.openTabs, [ws]: tabs.includes(chatId) ? tabs : [...tabs, chatId] },
      activeTabByWs: { ...prev.activeTabByWs, [ws]: chatId },
    };
  };
  const showWorkspaceContent = () => {
    setModal((m) => (m?.kind === "settings" ? null : m));
    setUi((prev) => prev.rightExpanded ? { ...prev, rightExpanded: false } : prev);
  };
  const activateChat = (chatId: string) => {
    showWorkspaceContent();
    setActiveRemoteWs(null);
    setActiveRemote(null);
    setUi((prev) => withTab(prev, chatId));
  };
  const activateRemoteChat = (peerId: string, chatId: string, projectIdOverride?: string | null) => {
    showWorkspaceContent();
    const chatFromSummary = remoteStatesRef.current[peerId]?.summary?.chats.find((c) => c.id === chatId);
    const projectId = chatFromSummary ? chatFromSummary.projectId : (projectIdOverride ?? null);
    const wsKey = makeRemoteWsKey(peerId, projectId);
    setActiveRemoteWs({ peerId, projectId });
    setActiveRemote({ peerId, chatId });
    setRemoteOpenTabsByWs((prev) => {
      const list = prev[wsKey] ?? [];
      return list.includes(chatId) ? prev : { ...prev, [wsKey]: [...list, chatId] };
    });
    setRemoteActiveTabByWs((prev) => ({ ...prev, [wsKey]: chatId }));
  };
  const switchRemoteWorkspace = (peerId: string, projectId: string | null) => {
    showWorkspaceContent();
    const wsKey = makeRemoteWsKey(peerId, projectId);
    const tabs = remoteOpenTabsByWsRef.current[wsKey] ?? [];
    const remembered = remoteActiveTabByWsRef.current[wsKey];
    const nextChatId = remembered && tabs.includes(remembered) ? remembered : (tabs[tabs.length - 1] ?? null);
    setActiveRemoteWs({ peerId, projectId });
    setActiveRemote(nextChatId ? { peerId, chatId: nextChatId } : null);
    setRemoteActiveTabByWs((prev) => ({ ...prev, [wsKey]: nextChatId }));
  };
  const closeRemoteTab = (peerId: string, chatId: string, wsKeyOverride?: string) => {
    const prefix = `peer-ws:${peerId}:`;
    const chatFromSummary = remoteStatesRef.current[peerId]?.summary?.chats.find((c) => c.id === chatId);
    let targetWsKey = wsKeyOverride ?? (chatFromSummary ? makeRemoteWsKey(peerId, chatFromSummary.projectId) : "");
    if (!targetWsKey || !(remoteOpenTabsByWsRef.current[targetWsKey] ?? []).includes(chatId)) {
      const foundKey = Object.keys(remoteOpenTabsByWsRef.current).find(
        (k) => k.startsWith(prefix) && (remoteOpenTabsByWsRef.current[k] ?? []).includes(chatId),
      );
      if (foundKey) targetWsKey = foundKey;
    }
    if (!targetWsKey) return;
    const prevTabs = remoteOpenTabsByWsRef.current[targetWsKey] ?? [];
    const idx = prevTabs.indexOf(chatId);
    const nextTabs = prevTabs.filter((id) => id !== chatId);
    setRemoteOpenTabsByWs((prev) => ({ ...prev, [targetWsKey]: nextTabs }));
    if (remoteActiveTabByWsRef.current[targetWsKey] === chatId) {
      const fallbackId = nextTabs[Math.min(Math.max(idx, 0), nextTabs.length - 1)] ?? null;
      setRemoteActiveTabByWs((prev) => ({ ...prev, [targetWsKey]: fallbackId }));
      if (activeRemoteRef.current?.peerId === peerId && activeRemoteRef.current.chatId === chatId) {
        setActiveRemote(fallbackId ? { peerId, chatId: fallbackId } : null);
      }
    }
  };
  const activateDashboard = () => {
    showWorkspaceContent();
    setActiveRemoteWs(null);
    setActiveRemote(null);
    setUi((prev) => ({
      ...prev, activeWorkspace: HOME_WS, activeChatId: DASHBOARD_TAB,
      activeTabByWs: { ...prev.activeTabByWs, [HOME_WS]: DASHBOARD_TAB },
    }));
  };
  const showDashboard = !isRemoteActive && ui.activeWorkspace === HOME_WS && (ui.activeChatId === DASHBOARD_TAB || ui.activeChatId === null);

  const switchWorkspace = (ws: string) => {
    showWorkspaceContent();
    setActiveRemoteWs(null);
    setActiveRemote(null);
    setUi((prev) => {
      const tabs = prev.openTabs[ws] ?? [];
      const remembered = prev.activeTabByWs[ws];
      const next = remembered && tabs.includes(remembered) ? remembered : (tabs[tabs.length - 1] ?? null);
      return { ...prev, activeWorkspace: ws, activeChatId: next, activeTabByWs: { ...prev.activeTabByWs, [ws]: next } };
    });
  };

  const closeTab = (chatId: string) => setUi((prev) => {
    const chat = prev.chats.find((c) => c.id === chatId);
    if (!chat) return prev;
    const ws = wsOfChat(chat);
    const tabs = (prev.openTabs[ws] ?? []).filter((t) => t !== chatId);
    let activeChatId = prev.activeChatId;
    let activeTab = prev.activeTabByWs[ws] ?? null;
    if (activeTab === chatId) {
      const idx = (prev.openTabs[ws] ?? []).indexOf(chatId);
      activeTab = tabs[Math.min(idx, tabs.length - 1)] ?? null;
      if (prev.activeWorkspace === ws) activeChatId = activeTab;
    }
    return { ...prev, activeChatId, openTabs: { ...prev.openTabs, [ws]: tabs }, activeTabByWs: { ...prev.activeTabByWs, [ws]: activeTab } };
  });

  const closeMultipleRemoteTabs = (peerId: string, wsKey: string, filterFn: (tabIds: string[]) => string[]) => {
    const prevTabs = remoteOpenTabsByWsRef.current[wsKey] ?? [];
    const nextTabs = filterFn(prevTabs);
    const curActive = remoteActiveTabByWsRef.current[wsKey] ?? null;
    const nextActive = resolveActiveTabAfterBulkClose(prevTabs, nextTabs, curActive);
    setRemoteOpenTabsByWs((prev) => ({ ...prev, [wsKey]: nextTabs }));
    setRemoteActiveTabByWs((prev) => ({ ...prev, [wsKey]: nextActive }));
    if (activeRemoteRef.current?.peerId === peerId && curActive && activeRemoteRef.current.chatId === curActive && curActive !== nextActive) {
      setActiveRemote(nextActive ? { peerId, chatId: nextActive } : null);
    }
  };

  const closeMultipleTabs = (ws: string, filterFn: (tabIds: string[]) => string[]) =>
    setUi((prev) => {
      const prevTabs = prev.openTabs[ws] ?? [];
      const nextTabs = filterFn(prevTabs);
      const nextActive = resolveActiveTabAfterBulkClose(prevTabs, nextTabs, prev.activeTabByWs[ws] ?? null);
      const activeChatId = prev.activeWorkspace === ws ? nextActive : prev.activeChatId;
      return {
        ...prev,
        activeChatId,
        openTabs: { ...prev.openTabs, [ws]: nextTabs },
        activeTabByWs: { ...prev.activeTabByWs, [ws]: nextActive },
      };
    });

  const insertIntoComposer = (snippet: string, separator = "\n") => {
    setCmdUi(null);
    setCmdList(null);
    setInput((prev) => insertSnippetIntoDraft(prev, snippet, separator));
    setTimeout(() => composerRef.current?.focus(), 20);
  };

  const insertMentionDirect = (agentId: string) => {
    setCmdUi(null);
    setCmdList(null);
    setInput((prev) => insertMentionTokenIntoDraft(prev, agentId));
    setTimeout(() => composerRef.current?.focus(), 20);
  };

  const composerAttachments = !isRemoteActive && activeChat ? (composerAttachmentsByChat[activeChat.id] ?? []) : [];

  const addComposerAttachments = (chatId: string, items: ComposerAttachment[]) => {
    if (items.length === 0) return;
    setComposerAttachmentsByChat((prev) => {
      const existing = prev[chatId] ?? [];
      const seen = new Set(existing.map((a) => a.key));
      const added = items.filter((a) => {
        if (seen.has(a.key)) return false;
        seen.add(a.key);
        return true;
      });
      if (added.length === 0) return prev;
      return { ...prev, [chatId]: [...existing, ...added] };
    });
  };

  const removeComposerAttachment = (chatId: string, key: string) => {
    setComposerAttachmentsByChat((prev) => {
      const cur = prev[chatId];
      if (!cur) return prev;
      const next = cur.filter((a) => a.key !== key);
      if (next.length === 0) {
        const rest = { ...prev };
        delete rest[chatId];
        return rest;
      }
      return { ...prev, [chatId]: next };
    });
  };

  const clearComposerAttachments = (chatId: string) => {
    setComposerAttachmentsByChat((prev) => {
      if (!prev[chatId]) return prev;
      const rest = { ...prev };
      delete rest[chatId];
      return rest;
    });
  };

  const insertPlainFallback = (text: string, start: number, end: number) => {
    setInput((prev) => {
      const a = Math.max(0, Math.min(start, prev.length));
      const b = Math.max(a, Math.min(end, prev.length));
      return `${prev.slice(0, a)}${text}${prev.slice(b)}`;
    });
    const nextPos = start + text.length;
    setTimeout(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        try {
          el.setSelectionRange(nextPos, nextPos);
        } catch { /* noop */ }
      }
    }, 0);
  };

  const attachLocalPaths = async (
    chatId: string,
    rawPaths: string[],
    baseDir?: string,
    opts?: { silentOnError?: boolean },
  ): Promise<boolean> => {
    const cleaned = rawPaths.map((p) => p.trim()).filter(Boolean);
    if (cleaned.length === 0) return false;
    const resolved: ComposerAttachment[] = [];
    let firstErr: string | null = null;
    for (const p of cleaned) {
      try {
        const res = await invoke<ResolvedComposerAttachmentPayload>("inspect_local_attachment", {
          path: p,
          baseDir: baseDir ?? null,
        });
        resolved.push(toComposerAttachment(res));
      } catch (err) {
        if (!firstErr) firstErr = String(err);
        if (opts?.silentOnError) return false;
      }
    }
    if (resolved.length > 0) {
      addComposerAttachments(chatId, resolved);
      setTimeout(() => composerRef.current?.focus(), 20);
      return true;
    }
    if (firstErr && !opts?.silentOnError) {
      showToast(firstErr, "error");
    }
    return false;
  };

  const attachClipboardFiles = async (chatId: string, files: File[]) => {
    if (files.length === 0) return;
    const resolved: ComposerAttachment[] = [];
    let firstErr: string | null = null;
    for (const file of files) {
      if (file.size > 20 * 1024 * 1024) {
        firstErr ??= t("添付ファイルサイズが上限（20MB）を超えています");
        continue;
      }
      try {
        const dataUrl = await readBlobAsDataUrl(file);
        const res = await invoke<ResolvedComposerAttachmentPayload>("store_attachment_bytes", {
          bytesBase64: dataUrl,
          name: file.name || "image.png",
          mime: file.type || null,
        });
        resolved.push(toComposerAttachment(res));
      } catch (err) {
        firstErr ??= String(err);
      }
    }
    if (resolved.length > 0) {
      addComposerAttachments(chatId, resolved);
      setTimeout(() => composerRef.current?.focus(), 20);
    }
    if (firstErr) {
      showToast(firstErr, "error");
    }
  };

  const onComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.files && dt.files.length > 0) {
      files.push(...Array.from(dt.files));
    } else if (dt.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    const plain = dt.getData("text/plain") ?? "";
    const uriList = dt.getData("text/uri-list") ?? "";

    if (isRemoteActive || !activeChat) {
      if (files.length > 0) {
        e.preventDefault();
        showToast(t("リモートスレッドへの画像・ファイル添付はまだ対応していません"), "info");
      }
      return;
    }

    const targetChat = activeChat;
    if (files.length > 0) {
      e.preventDefault();
      const uriCandidates = uriList ? extractPastedFileCandidates("", uriList) : null;
      if (uriCandidates && uriCandidates.length === files.length) {
        void attachLocalPaths(targetChat.id, uriCandidates, targetChat.cwd, { silentOnError: true }).then((ok) => {
          if (!ok) void attachClipboardFiles(targetChat.id, files);
        });
      } else {
        void attachClipboardFiles(targetChat.id, files);
      }
      return;
    }

    const candidates = extractPastedFileCandidates(plain, uriList);
    if (!candidates) return;

    e.preventDefault();
    const el = composerRef.current;
    const selStart = el?.selectionStart ?? input.length;
    const selEnd = el?.selectionEnd ?? input.length;
    void attachLocalPaths(targetChat.id, candidates, targetChat.cwd, { silentOnError: true }).then((ok) => {
      if (!ok) {
        insertPlainFallback(plain, selStart, selEnd);
      }
    });
  };

  const composerDropTargetRef = useRef<{ chatId: string; cwd: string } | null>(null);
  composerDropTargetRef.current =
    !showDashboard && !isRemoteActive && !modal && activeChat
      ? { chatId: activeChat.id, cwd: activeChat.cwd }
      : null;

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          if (composerDropTargetRef.current) setComposerDragOver(true);
        } else if (event.payload.type === "leave") {
          setComposerDragOver(false);
        } else if (event.payload.type === "drop") {
          setComposerDragOver(false);
          const target = composerDropTargetRef.current;
          if (target && event.payload.paths.length > 0) {
            void attachLocalPaths(target.chatId, event.payload.paths, target.cwd);
          }
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const deleteChat = (chatId: string) => {
    const chat = stateRef.current.chats.find((c) => c.id === chatId);
    const sessionIdsToDispose = new Set<string>();
    if (chat) {
      for (const sid of Object.values(chat.sessions)) {
        if (sid) sessionIdsToDispose.add(sid);
      }
    }
    for (const [sid, ref] of [...taskSessions.current.entries()]) {
      if (ref.chatId === chatId) {
        taskSessions.current.delete(sid);
        sessionIdsToDispose.add(sid);
      }
    }
    const run = stateRef.current.runs?.[chatId];
    if (run) {
      for (let i = 0; i < run.tasks.length; i++) {
        startedTasks.current.delete(`${run.id}:${i}`);
        const tSid = run.tasks[i]?.sessionId;
        if (tSid) sessionIdsToDispose.add(tSid);
      }
    }
    for (const sid of sessionIdsToDispose) {
      sessionInfoCache.current.delete(sid);
      for (const sig of [...changeCardMarks.current]) {
        if (sig.startsWith(`${sid}:`)) changeCardMarks.current.delete(sig);
      }
      // The change card goes away with the thread, so say where unmerged work can still be found.
      void invoke<{ worktreeKept?: boolean } | null>("session_dispose", { sessionId: sid })
        .then((res) => { if (res?.worktreeKept) showToast(t("マージしていない変更があるため、作業ツリーを残しました（設定 > データ で確認できます）"), "info", 8000); })
        .catch(() => undefined);
    }
    deleteChatFromPendingMaps(pendingDirect.current, pendingNotify.current, chatId);
    if (pendingQueuesRestoredRef.current) {
      savePendingQueues();
    } else {
      removeChatFromPendingStorage(chatId);
    }
    deleteChatKeysFromSet(relayMarks.current, chatId);
    deleteChatKeysFromMap(continuationWaitRef.current, chatId);
    deleteChatKeysFromMap(turnTriggerRef.current, chatId);
    deleteChatKeysFromMap(pendingTurnCursorRef.current, chatId);
    deleteChatKeysFromMap(rateHoldRef.current, chatId);
    deleteChatKeysFromMap(digestCacheRef.current, chatId);
    clearTurnSendKeys(turnSendTrackerRef.current, (k) => extractChatIdFromBusyKey(k) === chatId);
    transcriptPathRef.current.delete(chatId);
    pendingReviewsMapRef.current.delete(chatId);
    transcriptSigRef.current.delete(chatId);
    stoppingChatsRef.current.delete(chatId);
    hostSubscribedChatsRef.current.delete(chatId);
    const nextBusyRef = { ...busyRef.current };
    for (const k of Object.keys(nextBusyRef)) {
      if (extractChatIdFromBusyKey(k) === chatId) delete nextBusyRef[k];
    }
    busyRef.current = nextBusyRef;
    setBusy((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (extractChatIdFromBusyKey(k) === chatId) { changed = true; continue; }
        next[k] = v;
      }
      return changed ? next : prev;
    });
    setReplyDraft((prev) => (prev?.chatId === chatId ? null : prev));
    clearComposerAttachments(chatId);
    setChatDraft(null, chatId, "");
    setDeleteArm((prev) => (prev === chatId ? null : prev));
    setThreadMenuFor((prev) => (prev === chatId ? null : prev));
    setModal((prev) => (prev && "chatId" in prev && prev.chatId === chatId ? null : prev));
    setUi((prev) => removeChatFromUiState(prev, chatId, wsOfChat));
  };

  const setChatArchived = (chatId: string, archived: boolean) => {
    patchChat(chatId, { archived });
    if (archived) closeTab(chatId);
  };

  const createChat = (
    projectId: string | null,
    dmAgent: string | null = null,
    participants?: string[],
    title?: string,
    cwdOverride?: string,
    participantRoles?: Record<string, ThreadAgentRole>,
  ): string => {
    showWorkspaceContent();
    setActiveRemoteWs(null);
    setActiveRemote(null);
    const project = ui.projects.find((p) => p.id === projectId);
    const cleanRoles = !dmAgent && participantRoles
      ? normalizeParticipantRoles(participantRoles, participants)
      : undefined;
    const chat: ChatThread = {
      id: uid("c"), title: title ?? (dmAgent ? tf("{name} とのチャット", { name: agentName(dmAgent) }) : t("新しいスレッド")),
      projectId, dmAgent, cwd: project ? project.folder : (cwdOverride || stateRef.current.defaultProjectFolder || defaultRoot || DEFAULT_ROOT),
      responder: dmAgent ?? "claude-code", sessions: {},
      role: "edit", model: "", effort: "", createdAt: Date.now(),
      ...(participants ? { participants } : {}),
      ...(cleanRoles && Object.keys(cleanRoles).length > 0 ? { participantRoles: cleanRoles } : {}),
    };
    setUi((prev) => withTab({ ...prev, chats: [chat, ...prev.chats] }, chat.id));
    return chat.id;
  };

  // Phone-requested DM creation: same chat shape as createChat but
  // the desktop's active tab is left alone.

  const {
    ghOverviewError,
    ghLoading,
    ghPrOpen,
    setGhPrOpen,
    ghPrTitle,
    setGhPrTitle,
    ghPrBody,
    setGhPrBody,
    ghPrDraft,
    setGhPrDraft,
    ghTargetCwd,
    ghTargetCwdRef,
    ghBusyAction,
    currentGhData,
    currentGhNotice,
    refreshGitHub,
    runGitSync,
    submitGhPr,
    requestPrReview,
    requestCiFix,
    createThreadFromIssue,
    createThreadFromTracker,
  } = useGitHubPane({
    ui,
    activeWorkspaceProject,
    activeChat,
    activeRightTab,
    activePeerId: activeRemotePeerId,
    activePeerOnline: activeRemoteRuntime?.status === "online",
    activeRemoteChat,
    activeRemoteWsProject,
    createRemoteChat: (peerId, projectId, seed) => createRemoteChat(peerId, projectId, seed),
    createChat,
    setLocalChatDraft: (chatId, prompt) => setChatDraft(null, chatId, prompt),
    composerRef,
    refreshGit,
  });
  const ensureDmChat = (agentId: string) => {
    if (stateRef.current.chats.some((c) => c.dmAgent === agentId)) return;
    const chat: ChatThread = {
      id: uid("c"), title: tf("{name} とのチャット", { name: agentName(agentId) }),
      projectId: null, dmAgent: agentId, cwd: stateRef.current.defaultProjectFolder || defaultRoot || DEFAULT_ROOT,
      responder: agentId, sessions: {},
      role: "edit", model: "", effort: "", createdAt: Date.now(),
    };
    setUi((prev) => ({ ...prev, chats: [chat, ...prev.chats] }));
  };

  // Phone-requested thread creation: same chat shape as createChat
  // with the phone-chosen project, but the desktop's active tab is
  // left alone; the phone navigates to the new chat itself.
  const createChatFromPhone = (projectId: string | null, title?: string, cwd?: string): ChatThread => {
    const state = stateRef.current;
    const project = state.projects.find((p) => p.id === projectId && !p.archived);
    const sourceCwd = cwd && state.chats.some((chat) => chat.projectId === projectId && chat.cwd === cwd) ? cwd : undefined;
    const chat: ChatThread = {
      id: uid("c"), title: title || t("新しいスレッド"),
      projectId: project?.id ?? null, dmAgent: null, cwd: sourceCwd || project?.folder || state.defaultProjectFolder || defaultRoot || DEFAULT_ROOT,
      responder: "claude-code", sessions: {},
      role: "edit", model: "", effort: "", createdAt: Date.now(),
    };
    setUi((prev) => ({ ...prev, chats: [chat, ...prev.chats] }));
    return chat;
  };

  const openDm = (agentId: string) => {
    const existing = ui.chats.find((c) => c.dmAgent === agentId);
    if (existing) { activateChat(existing.id); return; }
    createChat(null, agentId);
  };

  // A new thread starts by choosing its project (or explicitly none).
  const newThreadHere = () => setModal({ kind: "newThread" });

  // Standalone-only agents (capabilities.orchestration === false,
  // protocol v1.6 §5 — e.g. Antigravity, whose provider terms bar
  // orchestration with other AIs): they may only ever be a thread's
  // SOLE agent participant (or a DM partner), driven by the user's
  // own posts. An absent key means orchestration is allowed.
  const standaloneOnly = (id: string): boolean =>
    describesRef.current[adapterIdOf(stateRef.current, id)]?.capabilities?.orchestration === false;

  // Who takes part in a thread: the DM partner, the thread's chosen
  // participants, or every connected agent when none were chosen.
  const participantsOf = (chat: ChatThread): string[] => {
    const off = stateRef.current.agentOff ?? {};
    const all = agentListRef.current.map((a) => a.id).filter((id) => !off[id]);
    if (chat.dmAgent) return [chat.dmAgent];
    // "Everyone" never includes a standalone-only agent: it joins a
    // thread only as the explicitly chosen sole participant.
    const everyone = all.filter((id) => !standaloneOnly(id));
    if (!chat.participants) return everyone;
    const picked = chat.participants.filter((id) => all.includes(id));
    if (!picked.length) return everyone;
    if (picked.length === 1) return picked; // solo thread (possibly a standalone-only agent alone)
    // Fail-safe: a standalone-only agent stored mixed into a
    // multi-agent list is dropped, whatever the list says.
    const multi = picked.filter((id) => !standaloneOnly(id));
    return multi.length ? multi : everyone;
  };

  const targetsFor = (chat: ChatThread, text: string, replyToAgentId?: string | null): string[] => {
    if (chat.dmAgent) return [chat.dmAgent];
    const parts = participantsOf(chat);
    const mentioned = parseMentions(text, agentListRef.current);
    return resolveReplyTargets({
      dmAgent: chat.dmAgent,
      participants: parts,
      mentioned,
      replyToAgentId,
    });
  };

  const threadContext = (chat: ChatThread, transcriptPath?: string): string => {
    const parts = participantsOf(chat);
    const names = parts.map((id) => `${nameOf(id)}（@${id}）`).join("、");
    const proj = chat.projectId ? stateRef.current.projects.find((p) => p.id === chat.projectId) : undefined;
    const projText = proj ? `このスレッドはプロジェクト「${proj.name}」（フォルダ: ${proj.folder}）のものです。他のプロジェクトの話題と混同しないでください。` : "このスレッドはどのプロジェクトにも属していません。";
    const fileText = transcriptPath ? `このスレッドの全文（過去の発言すべて）はファイルにあります。経緯が必要なら読んでください： ${transcriptPath}。` : "";
    const roleGuidance = buildMultiAgentRoleGuidance(parts, chat.participantRoles, nameOf, USER_MARKER, !!stateRef.current.autoMergeOnConductorComplete);
    const decisionBlock = formatDecisionLogBlock(chat.decisionLog);
    return `[スレッド共有情報] ここは AURQIS の共有スレッド「${chat.title}」です。参加エージェント: ${names}。発言者ラベルの ${USER_MARKER} はオーナー（このアプリの利用者、表示名「${userDisplayName(stateRef.current)}」）です。${projText}${fileText}このスレッドはメッセージボードと同じ仕組みです：新しい発言があると参加者全員に通知が届きます。通知を受けたら直近の発言を確認し、返事が必要だと思えば返信してください。返事が不要なら [[no-reply]] とだけ返してください（スレッドには表示されません）。他のエージェントに質問・依頼したいときは、返信文の中に @相手のID を含めて書いてください。オーナー（${USER_MARKER}）だけに返信し他のエージェントへ通知したくないときだけ @${USER_MARKER} を明示してください。${roleGuidance}${decisionBlock}\n\n`;
  };

  // A standalone-only agent (Antigravity) is an interactive,
  // human-driven conversationalist by design: its solo thread is a
  // 1:1 conversation, not a board. Posts arrive as plain dialogue
  // turns (see fanoutNotify) and it always answers — the board's
  // reply-if-needed / [[no-reply]] convention does not apply.
  const soloContext = (chat: ChatThread, transcriptPath?: string): string => {
    const proj = chat.projectId ? stateRef.current.projects.find((p) => p.id === chat.projectId) : undefined;
    const projText = proj ? `このスレッドはプロジェクト「${proj.name}」（フォルダ: ${proj.folder}）のものです。他のプロジェクトの話題と混同しないでください。` : "このスレッドはどのプロジェクトにも属していません。";
    const fileText = transcriptPath ? `このスレッドの全文（過去の発言すべて）はファイルにあります。経緯が必要なら読んでください： ${transcriptPath}。` : "";
    return `[対話の案内] ここは AURQIS のスレッド「${chat.title}」で、オーナー（${USER_MARKER}）との1対1の対話です。参加者はオーナー（${USER_MARKER}）とあなただけです。${USER_MARKER} はオーナー（このアプリの利用者、表示名「${userDisplayName(stateRef.current)}」）です。${projText}${fileText}届いた発言はすべてあなた宛です。返信の要否を判断したり沈黙で返したりせず、必ず内容のある応答を返してください。作業を頼まれたら、着手したこと・途中経過・完了を、その都度ことばで伝えてください。\n\n`;
  };

  // Notification delivery log: every fan-out / gate / deliver /
  // turn-end decision appends one JSON line through the host
  // (notify-log.jsonl in the app data dir), so a notification that
  // never reached an agent can be traced after the fact. Fire-and-
  // forget: logging must never block or break delivery itself.
  const nlog = (ev: string, data: Record<string, unknown>) => {
    try {
      void invoke("notify_log", { line: JSON.stringify({ ts: new Date().toISOString(), ev, ...data }) }).catch(() => undefined);
    } catch { /* diagnostics only */ }
  };
  useEffect(() => { nlog("app.start", {}); }, []);

  // Name lookup via the ref: engine functions are captured by the
  // long-lived event listener, where closure state would be stale.
  const nameOf = (id: string) =>
    instanceNameOf(stateRef.current, id) ?? adaptersRef.current.find((a) => a.id === adapterIdOf(stateRef.current, id))?.name ?? AGENT_FALLBACK_NAMES[id] ?? id;
  const agentName = (id: string) => instanceNameOf(ui, id) ?? describes[adapterIdOf(ui, id)]?.adapter?.name ?? adapters.find((a) => a.id === adapterIdOf(ui, id))?.name ?? AGENT_FALLBACK_NAMES[id] ?? id;

  const {
    deliver,
    restoreFromTranscript,
    restoreAllTranscripts,
    fanoutNotify,
    maybeCutWait,
    deliverDirect,
    flushPending,
    clearTurnAndFlush,
    cancelQueuedDirect,
    forceSendQueuedDirect,
    restorePendingQueues,
  } = useDeliveryEngine({
    setUi,
    stateRef,
    agentListRef,
    describesRef,
    busyRef,
    setBusy,
    relayMarks,
    pendingNotify,
    pendingDirect,
    pendingQueuesRestoredRef,
    continuationWaitRef,
    turnTriggerRef,
    pendingTurnCursorRef,
    turnSendTrackerRef,
    sessionInfoCache,
    transcriptPathRef,
    transcriptSigRef,
    digestCacheRef,
    decisionRef,
    pendingReviewsRef: pendingReviewsMapRef,
    nlog,
    savePendingQueues,
    isRateHeld,
    rateHoldUntil,
    noteTurnTrigger,
    addSeenMark,
    commitSeenCursorForAgent,
    participantsOf,
    standaloneOnly,
    threadContext,
    soloContext,
    agentName,
    nameOf,
  });
  const send = async () => {
    if (!activeChat) return;
    const chat = activeChat;
    const chatAtts = composerAttachmentsByChat[chat.id] ?? [];
    const submission = buildComposerSubmission(withHeldComments, chatAtts);
    if (!submission.displayText && submission.imageAttachments.length === 0 && submission.fileAttachments.length === 0) return;
    if (heldComments.length) removeHeld(heldComments.map(note=>note.id));
    const text = submission.displayText;
    const msgAttachments: MsgAttachment[] = submission.imageAttachments;
    const msgFiles: MsgFileAttachment[] = submission.fileAttachments;
    const dmOff = chat.dmAgent && ui.agentOff?.[chat.dmAgent] ? chat.dmAgent : null;
    if (dmOff) {
      setInput("");
      clearComposerAttachments(chat.id);
      setUi((prev) => ({ ...prev, messages: [...prev.messages,
        {
          id: uid("m"),
          chatId: chat.id,
          kind: "user",
          text,
          ts: Date.now(),
          ...(msgAttachments.length ? { attachments: msgAttachments } : {}),
          ...(msgFiles.length ? { files: msgFiles } : {}),
        },
        { id: uid("m"), chatId: chat.id, kind: "system", text: tf("{name} は設定で OFF になっているため送信しませんでした", { name: agentName(dmOff) }), ts: Date.now() }] }));
      return;
    }
    const reply = replyDraft && replyDraft.chatId === chat.id ? replyDraft : null;
    const targets = targetsFor(chat, text, reply?.agentId);
    const replyName = reply ? (reply.agentId ? agentName(reply.agentId) : t("自分")) : "";
    const sendText = reply ? `（${replyName} の発言への返信です：「${reply.text.slice(0, 120)}」）\n${submission.agentText}` : submission.agentText;
    const titleSeed = text || msgFiles[0]?.name || msgAttachments[0]?.name || "新しいスレッド";
    setInput("");
    clearComposerAttachments(chat.id);
    setReplyDraft(null);
    const userMsg: Msg = {
      id: uid("m"),
      chatId: chat.id,
      kind: "user",
      text,
      ts: Date.now(),
      targets,
      ...(msgAttachments.length ? { attachments: msgAttachments } : {}),
      ...(msgFiles.length ? { files: msgFiles } : {}),
      replyTo: reply ? { msgId: reply.id, agentId: reply.agentId, name: replyName, excerpt: reply.text.slice(0, 80) } : undefined,
    };
    const resolvedDecision = !!chat.awaitingDecision && !!text.trim();
    const sysDecisionMsg: Msg | null = resolvedDecision
      ? { id: uid("m"), chatId: chat.id, kind: "system", text: t("オーナーの回答を確定事項（Decision Log）に記録しました。"), ts: Date.now() }
      : null;
    setUi((prev) => ({
      ...prev,
      chats: prev.chats.map((c) => {
        if (c.id !== chat.id) return c;
        return {
          ...c,
          ...(isUntitledThread(c.title) ? { title: titleSeed.slice(0, 40) } : {}),
          ...(resolvedDecision
            ? {
                decisionLog: appendDecisionLog(c.decisionLog, text),
                awaitingDecision: null,
              }
            : {}),
        };
      }),
      messages: sysDecisionMsg ? [...prev.messages, userMsg, sysDecisionMsg] : [...prev.messages, userMsg],
    }));
    // Board-style delivery: a DM delivers the text itself; a shared
    // thread notifies the recipients, who check the thread (the
    // notification carries the recent posts) and reply only if they
    // have something to say. Busy agents are notified when their
    // current turn ends — nothing is dropped and no system messages
    // are produced.
    if (chat.dmAgent) {
      deliverDirect(chat, chat.dmAgent, sendText, { id: userMsg.id, at: userMsg.ts });
    } else {
      fanoutNotify(chat, targets, userMsg);
    }
  };

  // Explicitly reset one or more idle agents' sessions in a thread so the next
  // turn starts with a clean context (inheriting Decision Log + fresh digest).
  const resetAgentSessions = (chatId: string, agentIds: readonly string[], reasonLabel?: string) => {
    const liveChat = stateRef.current.chats.find((c) => c.id === chatId);
    if (!liveChat) return;
    const uniqueIds = [...new Set(agentIds)];
    const toDispose: Array<{ agentId: string; sid: string }> = [];
    const busySkipped: string[] = [];
    const noSession: string[] = [];
    for (const id of uniqueIds) {
      const sid = liveChat.sessions[id];
      if (!sid) {
        noSession.push(id);
        continue;
      }
      if (busyRef.current[busyKey(chatId, id)]) {
        busySkipped.push(id);
        continue;
      }
      toDispose.push({ agentId: id, sid });
    }
    if (toDispose.length > 0) {
      const clearIds = new Set(toDispose.map((x) => x.agentId));
      setUi((prev) => {
        const nextCursors = prev.deliveryCursors ? { ...prev.deliveryCursors } : undefined;
        if (nextCursors) {
          for (const id of clearIds) delete nextCursors[busyKey(chatId, id)];
        }
        return {
          ...prev,
          chats: prev.chats.map((c) => {
            if (c.id !== chatId) return c;
            const nextSessions = { ...c.sessions };
            for (const id of clearIds) delete nextSessions[id];
            return { ...c, sessions: nextSessions };
          }),
          ...(nextCursors ? { deliveryCursors: nextCursors } : {}),
        };
      });
      for (const { agentId: rId, sid } of toDispose) {
        nlog("session.reset", { chat: chatId, agent: rId, sid, reason: reasonLabel ?? "manual" });
        void invoke("session_dispose", { sessionId: sid }).catch(() => undefined);
      }
    }
    const prefix = reasonLabel ? tf("{name}により、", { name: reasonLabel }) : "";
    const parts: string[] = [];
    if (toDispose.length > 0) {
      const names = toDispose.map((x) => nameOf(x.agentId)).join("・");
      parts.push(tf("{names} のセッションをリセットしました（次回送信時に確定事項を引き継いで新規開始します）", { names }));
    }
    if (busySkipped.length > 0) {
      parts.push(tf("{name} は応答中のためスキップしました", { name: busySkipped.map((id) => nameOf(id)).join("・") }));
    }
    if (toDispose.length === 0 && busySkipped.length === 0 && noSession.length > 0 && !reasonLabel) {
      parts.push(t("リセット対象のアクティブなセッションはありませんでした"));
    }
    if (parts.length > 0) {
      setUi((prev) => (prev.chats.some((c) => c.id === chatId)
        ? { ...prev, messages: capMessages([...prev.messages, { id: uid("m"), chatId, kind: "system" as const, text: `${prefix}${parts.join("。")}`, ts: Date.now() }]) }
        : prev));
    }
  };
  resetAgentSessionsRef.current = resetAgentSessions;

  const addDecisionLogEntry = (chatId: string, text: string) => {
    setUi((prev) => ({
      ...prev,
      chats: prev.chats.map((c) => (c.id === chatId ? { ...c, decisionLog: appendDecisionLog(c.decisionLog, text) } : c)),
    }));
  };
  const editDecisionLogEntry = (chatId: string, index: number, text: string) => {
    setUi((prev) => ({
      ...prev,
      chats: prev.chats.map((c) => (c.id === chatId ? { ...c, decisionLog: updateDecisionLogEntry(c.decisionLog, index, text) } : c)),
    }));
  };
  const deleteDecisionLogEntry = (chatId: string, index: number) => {
    setUi((prev) => ({
      ...prev,
      chats: prev.chats.map((c) => (c.id === chatId ? { ...c, decisionLog: removeDecisionLogEntry(c.decisionLog, index) } : c)),
    }));
  };
  const dismissAwaitingDecision = (chatId: string) => {
    setUi((prev) => ({
      ...prev,
      chats: prev.chats.map((c) => (c.id === chatId ? { ...c, awaitingDecision: null } : c)),
    }));
  };

  // Rotate idle Reviewer sessions after a task merges so stale review diffs do
  // not linger into the next task; fresh sessions automatically inherit decisionLog.
  const rotateIdleReviewerSessions = (chatId: string, completedExecutorId?: string) => {
    let nextReviews: ThreadReviewEntry[] | undefined;
    if (completedExecutorId) {
      nextReviews = (pendingReviewsMapRef.current.get(chatId) ?? []).filter((r) => r.executorId !== completedExecutorId);
      pendingReviewsMapRef.current.set(chatId, nextReviews);
    }
    const reviews = pendingReviewsMapRef.current.get(chatId) ?? [];
    const liveChat = stateRef.current.chats.find((c) => c.id === chatId);
    if (!liveChat || liveChat.dmAgent) {
      if (nextReviews !== undefined) {
        setUi((prev) => ({
          ...prev,
          chats: prev.chats.map((c) => (c.id === chatId ? { ...c, pendingReviews: nextReviews!.length > 0 ? nextReviews : undefined } : c)),
        }));
      }
      return;
    }
    const toRotate: Array<{ agentId: string; sid: string }> = [];
    if (!reviews.some((r) => r.status === "pending_review")) {
      const parts = participantsOf(liveChat);
      const roles = normalizeParticipantRoles(liveChat.participantRoles, parts);
      for (const id of parts) {
        if (roles[id] !== "Reviewer") continue;
        const sid = liveChat.sessions[id];
        if (!sid) continue;
        if (busyRef.current[busyKey(chatId, id)]) continue;
        toRotate.push({ agentId: id, sid });
      }
    }
    if (toRotate.length === 0 && nextReviews === undefined) return;
    const rotateIds = new Set(toRotate.map((x) => x.agentId));
    setUi((prev) => ({
      ...prev,
      chats: prev.chats.map((c) => {
        if (c.id !== chatId) return c;
        const nextSessions = { ...c.sessions };
        for (const id of rotateIds) delete nextSessions[id];
        return {
          ...c,
          ...(rotateIds.size > 0 ? { sessions: nextSessions } : {}),
          ...(nextReviews !== undefined ? { pendingReviews: nextReviews.length > 0 ? nextReviews : undefined } : {}),
        };
      }),
    }));
    for (const { agentId: rId, sid } of toRotate) {
      nlog("session.rotate_reviewer", { chat: chatId, agent: rId, sid });
      void invoke("session_dispose", { sessionId: sid }).catch(() => undefined);
    }
  };

  const {
    tryAutoApprove,
    handleHostTool,
    respondApproval,
    respondChanges,
    worktreeCardAction,
  } = useHostTools({
    ui,
    setUi,
    stateRef,
    activeChat,
    sessionInfoCache,
    skipNextGitRefreshRef,
    ghTargetCwdRef,
    beginGitDetail,
    openRightTab,
    refreshGit,
    refreshGitHub,
    nlog,
    agentName,
    onWorktreeMerged: rotateIdleReviewerSessions,
  });
  const {
    handleTaskEvent,
    offerChangeCard,
    respondPolicy,
    updatePolicyTask,
  } = useConsultationRun({
    setUi,
    stateRef,
    describesRef,
    setBusy,
    relayMarks,
    taskSessions,
    sessionInfoCache,
    startedTasks,
    changeCardMarks,
    nameOf,
    deliver,
    tryAutoApprove,
  });
  handleTaskEventRef.current = handleTaskEvent;
  offerChangeCardRef.current = offerChangeCard;
  const { restoreBefore, pickCheckpoint, forkThread } = useThreadHistory({
    stateRef,
    commitUi,
    openLocalChat: withTab,
    showWorkspace: showWorkspaceContent,
    offerChangeCard,
    insertIntoComposer,
  });
  const { runAutomationNow } = useAutomations({
    stateRef,
    commitUi,
    agentListRef,
    busyRef,
    fallbackFolder: () => defaultRoot || DEFAULT_ROOT,
    fanoutNotify,
  });
  handleConductorMergeRef.current = async (chatId: string, conductorId: string, executorId?: string) => {
    const liveChat = stateRef.current.chats.find((c) => c.id === chatId);
    if (!liveChat) return;
    const reviews = pendingReviewsMapRef.current.get(chatId) ?? [];
    const targetReview = executorId
      ? reviews.find((r) => r.executorId === executorId)
      : [...reviews].sort((a, b) => b.updatedAt - a.updatedAt).find((r) => r.status === "approved")
        ?? [...reviews].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const resolvedExecutorId = executorId ?? targetReview?.executorId;
    const pendingCard = [...stateRef.current.messages]
      .reverse()
      .find((m) =>
        m.chatId === chatId &&
        m.kind === "changes" &&
        m.changes &&
        !m.changes.decision &&
        (!resolvedExecutorId || m.agentId === resolvedExecutorId),
      );
    const targetSessionId =
      targetReview?.sessionId ??
      (resolvedExecutorId ? liveChat.sessions[resolvedExecutorId] : undefined) ??
      pendingCard?.changes?.sessionId;
    const targetAgentId = resolvedExecutorId ?? pendingCard?.agentId ?? conductorId;
    const conductorLabel = nameOf(conductorId);
    const executorLabel = resolvedExecutorId ? nameOf(resolvedExecutorId) : nameOf(targetAgentId);

    const postSys = (text: string) => {
      setUi((prev) => (prev.chats.some((c) => c.id === chatId)
        ? { ...prev, messages: [...prev.messages, { id: uid("m"), chatId, kind: "system" as const, text, ts: Date.now() }] }
        : prev));
    };

    if (!targetSessionId) {
      postSys(tf("Conductor（{conductor}）がベースブランチ統合を要求しましたが、対象となる未マージの作業ツリーが見つかりませんでした。", { conductor: conductorLabel }));
      return;
    }

    if (stateRef.current.autoMergeOnConductorComplete) {
      try {
        const requireBranchSpec = (stateRef.current.autoMergeBranch ?? "").trim() || "auto";
        const res = await invoke<{
          merged?: boolean;
          blockedByBranch?: boolean;
          currentBranch?: string;
          expectedBranch?: string;
          targetBranch?: string;
          blockedByChecks?: boolean;
          failedCheck?: string | null;
          pm?: string;
          tail?: string;
        }>("worktree_merge", { sessionId: targetSessionId, force: false, requireBranch: requireBranchSpec });
        if (res?.blockedByBranch && !res.merged) {
          if (!pendingCard) {
            await offerChangeCard(chatId, targetAgentId, targetSessionId);
          }
          const cur = res.currentBranch || t("（不明）");
          const exp = res.expectedBranch || "main";
          postSys(tf("Conductor（{conductor}）による自動マージを中止しました：現在のブランチが「{cur}」（{exp} 以外）のため安全のため停止しています。ブランチを確認のうえ、変更カードから手動でマージしてください。", { conductor: conductorLabel, cur, exp }));
          return;
        }
        if (res?.blockedByChecks && !res.merged) {
          const checkLabel = `${res.pm ?? ""} ${res.failedCheck ?? "test"}`.trim();
          const failTest = {
            state: "fail" as const,
            label: tf("✘ 検証失敗（{check}）", { check: checkLabel }),
            tail: res.tail,
          };
          if (pendingCard) {
            setUi((prev) => ({
              ...prev,
              messages: prev.messages.map((x) => (x.id === pendingCard.id && x.changes ? { ...x, changes: { ...x.changes, test: failTest } } : x)),
            }));
          } else {
            await offerChangeCard(chatId, targetAgentId, targetSessionId);
          }
          postSys(tf("Conductor（{conductor}）による自動マージは検証（{check}）失敗のため中止しました。変更カードから詳細を確認してください。", { conductor: conductorLabel, check: checkLabel }));
          return;
        }
        if (res?.merged) {
          setUi((prev) => ({
            ...prev,
            messages: prev.messages.map((x) =>
              x.chatId === chatId && x.kind === "changes" && x.changes?.sessionId === targetSessionId && !x.changes.decision
                ? { ...x, changes: { ...x.changes, decision: "merged" as const } }
                : x,
            ),
            chats: prev.chats.map((c) => {
              if (!Object.values(c.sessions).includes(targetSessionId)) return c;
              return { ...c, sessions: Object.fromEntries(Object.entries(c.sessions).filter(([, s]) => s !== targetSessionId)) };
            }),
          }));
          rotateIdleReviewerSessions(chatId, resolvedExecutorId);
          void refreshGit(liveChat.cwd);
          const targetBranchLabel = res.targetBranch ? `（${res.targetBranch}）` : "";
          postSys(tf("Conductor（{conductor}）の完了指示により、{executor} の作業ツリーをベースブランチ{name}へ自動マージして片付けました。", { conductor: conductorLabel, executor: executorLabel, name: targetBranchLabel }));
        }
      } catch (err) {
        if (!pendingCard) {
          await offerChangeCard(chatId, targetAgentId, targetSessionId);
        }
        postSys(tf("Conductor（{conductor}）による自動マージに失敗しました：{error}", { conductor: conductorLabel, error: String(err) }));
      }
      return;
    }

    if (!pendingCard) {
      await offerChangeCard(chatId, targetAgentId, targetSessionId);
    }
    postSys(tf("Conductor（{conductor}）が {executor} の作業ツリーをベースブランチへ統合する許可を求めています。変更カードの「マージ」から反映と作業ツリーの片付けを実行できます（設定で自動マージを有効にすることもできます）。", { conductor: conductorLabel, executor: executorLabel }));
  };
  const resolveAttachmentDataUrl = async (id: string): Promise<string | undefined> => {
    let url = attachmentUrlCache.get(id);
    if (!url) {
      try { url = (await invoke<string | null>("attachment_data_url", { id })) ?? undefined; } catch { url = undefined; }
      if (url) attachmentUrlCache.set(id, url);
    }
    if (url && url.length < 2_000_000) return url;
    // Too large to inline: ask the host for a phone-sized
    // (downscaled JPEG) rendering instead of dropping to a
    // bare file name.
    let thumb = phoneUrlCache.get(id);
    if (!thumb) {
      try { thumb = (await invoke<string | null>("attachment_phone_url", { id })) ?? undefined; } catch { thumb = undefined; }
      if (thumb) phoneUrlCache.set(id, thumb);
    }
    return thumb;
  };

  // Credential set-state for snapshots, cached briefly: the store
  // changes rarely and snapshots can be frequent while streaming.
  const credStateCache = useRef<{ at: number; map: Record<string, string[]> }>({ at: 0, map: {} });
  const credStateForSnapshot = async (): Promise<Record<string, string[]>> => {
    if (Date.now() - credStateCache.current.at < 10_000) return credStateCache.current.map;
    try {
      const map = await invoke<Record<string, string[]>>("adapter_credential_state");
      credStateCache.current = { at: Date.now(), map };
      return map;
    } catch { return credStateCache.current.map; }
  };

  // Latest quota windows for one agent across chats (the windows are
  // account-level; entries are stored per chat+agent, newest wins).
  const rateLimitsForAgent = (st: UiState, agentId: string): { windows: { key: string; remaining: number; resetsAt?: number | null }[] } | null => {
    let best: { windows: { key: string; remaining: number; resetsAt?: number | null }[]; at: number } | null = null;
    for (const [k, v] of Object.entries(st.rateLimits ?? {})) {
      if (k.endsWith(`:${agentId}`) && (!best || v.at > best.at)) best = v;
    }
    return best ? { windows: best.windows } : null;
  };

  // Latest quota windows across all agents belonging to one adapter.
  const rateLimitsForAdapter = (
    st: Pick<UiState, "rateLimits" | "agents">,
    adapterId: string,
  ): { windows: { key: string; remaining: number; resetsAt?: number | null }[]; at: number } | null => {
    let best: { windows: { key: string; remaining: number; resetsAt?: number | null }[]; at: number } | null = null;
    for (const [k, v] of Object.entries(st.rateLimits ?? {})) {
      const sep = k.lastIndexOf(":");
      if (sep < 0) continue;
      const aid = k.slice(sep + 1);
      if (adapterIdOf(st, aid) === adapterId && (!best || v.at > best.at)) best = v;
    }
    return best;
  };

  // Per-thread status (item 69/70), shared derivation for the phone
  // snapshot: pending first, then a live turn, then an unsuperseded
  // failure line, then settled / not started. Mirrors the desktop
  // dashboard's rules.
  const chatStatusFor = (st: UiState, c: ChatThread): { k: string; d?: string } => {
    const pend = pendingCount(st, c.id);
    if (pend > 0) return { k: "pending", d: tf("{pend}件の対応待ち", { pend }) };
    const busyAgents = Object.entries(busyRef.current)
      .filter(([k, v]) => v && k.startsWith(`${c.id}:`))
      .map(([k]) => st.agentNames?.[k.slice(c.id.length + 1)] ?? k.slice(c.id.length + 1));
    if (busyAgents.length) return { k: "busy", d: tf("{v} が応答中", { v: busyAgents.join(t("、")) }) };
    let lastPost = 0;
    let lastFail = 0;
    let lastFailText = "";
    for (const m of st.messages) {
      if (m.chatId !== c.id) continue;
      if (m.kind === "agent" || m.kind === "user") { if (m.ts > lastPost) lastPost = m.ts; }
      if (isFailureNote(m)) { if (m.ts > lastFail) { lastFail = m.ts; lastFailText = m.text; } }
    }
    if (lastFail > lastPost) return { k: "error", d: lastFailText.slice(0, 60) };
    if (lastPost > 0) return { k: "done" };
    return { k: "new" };
  };

  // Agent settings changed on a phone: apply them to the same UiState
  // the desktop Settings write, so both surfaces stay in sync (the
  // follow-up snapshot carries the result back to every phone).
  const applyPhoneAgentSettings = (f: Record<string, unknown>) => {
    const agentId = f.agentId as string;
    if (!effectiveAgents(stateRef.current, adaptersRef.current).some((a) => a.id === agentId)) return;
    if (typeof f.name === "string") {
      const v = f.name.trim();
      setUi((prev) => {
        if ((prev.agents ?? []).some((x) => x.id === agentId)) {
          return { ...prev, agents: (prev.agents ?? []).map((x) => (x.id === agentId ? { ...x, name: v ? v : undefined } : x)) };
        }
        const names = { ...(prev.agentNames ?? {}) };
        if (v) names[agentId] = v; else delete names[agentId];
        return { ...prev, agentNames: names };
      });
    }
    if (typeof f.off === "boolean") {
      setUi((prev) => ({ ...prev, agentOff: { ...(prev.agentOff ?? {}), [agentId]: f.off as boolean } }));
    }
    const patch: { model?: string; effort?: string; approval?: string; execAllow?: boolean } = {};
    if ("model" in f) patch.model = typeof f.model === "string" && f.model ? f.model : undefined;
    if ("effort" in f) patch.effort = typeof f.effort === "string" && f.effort ? f.effort : undefined;
    if (typeof f.approval === "string" && ["ask", "auto-files", "auto-all"].includes(f.approval)) patch.approval = f.approval;
    if (typeof f.execAllow === "boolean") patch.execAllow = f.execAllow;
    if (Object.keys(patch).length) {
      setUi((prev) => ({ ...prev, agentPrefs: { ...(prev.agentPrefs ?? {}), [agentId]: { ...(prev.agentPrefs?.[agentId] ?? {}), ...patch } } }));
    }
    nlog("phone.agent_settings", { agent: agentId, keys: Object.keys(f).filter((k) => k !== "type" && k !== "agentId") });
  };


  const chatBusyAgents = (chatId: string): string[] =>
    Object.entries(busy).filter(([k, v]) => v && k.startsWith(`${chatId}:`)).map(([k]) => k.slice(chatId.length + 1));

  const interrupt = async () => {
    if (!activeChat) return;
    for (const [agentId, sid] of Object.entries(activeChat.sessions)) {
      if (busy[busyKey(activeChat.id, agentId)]) { try { await invoke("session_interrupt", { sessionId: sid }); } catch { /* noop */ } }
    }
  };
  const stoppingChatsRef = useRef<Set<string>>(new Set());
  const stopChatSessions = async (chat: ChatThread) => {
    if (stoppingChatsRef.current.has(chat.id)) return;
    stoppingChatsRef.current.add(chat.id);
    const entries = Object.entries(chat.sessions);
    const errors: string[] = [];
    try {
      await Promise.allSettled(
        entries.map(async ([agentId, sid]) => {
          let stopTimedOut = false;
          try {
            await invoke("session_stop", { sessionId: sid });
          } catch (err) {
            const msg = String(err);
            stopTimedOut = /timeout/i.test(msg);
            if (!/unknown session|not_found/i.test(msg)) {
              errors.push(tf("{name} のセッション終了に失敗しました: {error}", { name: agentName(agentId), error: msg }));
            }
          }
          if (!stopTimedOut) {
            try {
              await invoke("session_dispose", { sessionId: sid });
            } catch { /* best-effort cleanup */ }
          }
        }),
      );
    } finally {
      stoppingChatsRef.current.delete(chat.id);
      for (const [agentId] of entries) {
        const key = busyKey(chat.id, agentId);
        relayMarks.current.delete(key);
        continuationWaitRef.current.delete(key);
        turnTriggerRef.current.delete(key);
        pendingTurnCursorRef.current.delete(key);
        clearTurnSendKeys(turnSendTrackerRef.current, (k) => k === key);
      }
      const nextBusyRef = { ...busyRef.current };
      for (const k of Object.keys(nextBusyRef)) {
        if (k.startsWith(`${chat.id}:`)) delete nextBusyRef[k];
      }
      busyRef.current = nextBusyRef;
      setBusy((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith(`${chat.id}:`))));
      finalizeStrayStreaming(chat.id);
      patchChat(chat.id, { sessions: {} });
      if (errors.length > 0) {
        setUi((prev) => ({
          ...prev,
          messages: capMessages([
            ...prev.messages,
            ...errors.map((text) => ({
              id: uid("m"),
              chatId: chat.id,
              kind: "system" as const,
              text,
              ts: Date.now(),
            })),
          ]),
        }));
      }
    }
  };


  useMcpBridge({
    stateRef,
    commitUi,
    adaptersRef,
    describesRef,
    busyRef,
    setBusy,
    relayMarks,
    continuationWaitRef,
    turnTriggerRef,
    turnSendTrackerRef,
    sessionInfoCache,
    defaultRoot,
    getDefaultRootFallback: () => DEFAULT_ROOT,
    participantsOf,
    standaloneOnly,
    nameOf,
    targetsFor,
    deliverDirect,
    fanoutNotify,
    stopChatSessions,
    finalizeStrayStreaming,
  });
  const stopSessions = async () => {
    if (!activeChat) return;
    await stopChatSessions(activeChat);
  };


  const {
    refreshTailnetInfo,
    refreshTailscaleServeStatus,
    enableTailscaleServe,
    disableTailscaleServe,
    startPeerHost,
    togglePeerHostEnabled,
    togglePeerHostAutoPair,
    createPeerHostPairCode,
    disconnectPeerHostDevice,
    revokePeerHostDevice,
    sendRemoteFrame,
    reconnectRemotePeer,
    mutateRemoteProject,
    toggleRemotePeerEnabled,
    removeRemotePeer,
    createRemoteChat,
    remoteAgentList,
    remoteAgentAdapterInfos,
    remoteAgentName,
    remoteParticipantsOf,
    remoteTargetsFor,
    sendRemoteMessage,
    connectedPeerUrlsRef,
  } = useRemotePeers({
    ui,
    setUi,
    stateRef,
    adapters,
    adaptersRef,
    describes,
    describesRef,
    busy,
    busyRef,
    adapterIcons,
    adapterIconsRef,
    displayAvatars,
    displayAvatarsRef,
    avatarFrames,
    avatarFramesRef,
    peerHostStatus,
    setPeerHostStatus,
    peerHostStatusRef,
    setPeerHostError,
    setTailnetInfo,
    tailscaleServe,
    setTailscaleServe,
    setTailscaleServeError,
    hostSubscribedChatsRef,
    pushPeerHostAvatarsRef,
    setRemoteStates,
    activeRemote,
    setActiveRemote,
    activeRemoteRef,
    setActiveRemoteWs,
    setRemoteOpenTabsByWs,
    setRemoteActiveTabByWs,
    activeRemoteWs,
    setRemoteInput: setChatDraft,
    activeRemoteRuntime,
    activeRemoteChat,
    input,
    setInput,
    replyDraft,
    setReplyDraft,
    credStateCache,
    credStateForSnapshot,
    resolveAttachmentDataUrl,
    rateLimitsForAgent,
    chatStatusFor,
    participantsOf,
    targetsFor,
    agentName,
    deliverDirect,
    fanoutNotify,
    respondApproval,
    respondChanges,
    respondPolicy,
    updatePolicyTask,
    stopChatSessions,
    createChatFromPhone,
    patchChat,
    setChatArchived,
    deleteChat,
    toggleReaction,
    ensureDmChat,
    applyPhoneAgentSettings,
    activateRemoteChat,
    resetAgentSessions,
    addDecisionLogEntry,
    editDecisionLogEntry,
    deleteDecisionLogEntry,
    dismissAwaitingDecision,
  });
  const agentStatus = (id: string): "busy" | "idle" | "unknown" => {
    if (ui.agentOff?.[id]) return "unknown";
    if (Object.entries(busy).some(([k, v]) => v && k.endsWith(`:${id}`))) return "busy";
    return describes[adapterIdOf(ui, id)] ? "idle" : "unknown";
  };
  // Status dot (item 97): the dot reports quota availability --
  // green when usable, yellow at 20% or less remaining, red when
  // the primary window is exhausted. Agents that never report
  // rate_limits are green whenever they are connected; off or
  // never-described stays grey. Responding is shown by the
  // orbit light on the avatar (style.css .orbit-*), not the dot.
  const dotStatus = (id: string): "ok" | "low" | "out" | "unknown" => {
    if (ui.agentOff?.[id] || !describes[adapterIdOf(ui, id)]) return "unknown";
    const primary = rateLimitsForAgent(ui, id)?.windows[0];
    if (!primary) return "ok";
    if (primary.remaining <= 0) return "out";
    if (primary.remaining <= 0.2) return "low";
    return "ok";
  };
  const dotTitle = (id: string): string => {
    const primary = rateLimitsForAgent(ui, id)?.windows[0];
    if (primary) return tf("{v}: 残り{v2}%", { v: winLabel(primary.key), v2: Math.round(primary.remaining * 100) });
    return agentStatus(id) === "unknown" ? t("未確認") : t("利用可能");
  };
  // The model + effort a participant would run with in this chat:
  // per-thread override (/model, /effort), then the agent-wide pref,
  // then the adapter default — the same resolution as the /model picker.
  const partModelEffort = (chat: ChatThread, id: string): string => {
    const models = describes[adapterIdOf(ui, id)]?.models ?? [];
    const key = `${chat.id}:${id}`;
    const modelId = ui.sessionPrefs?.[key]?.model || ui.agentPrefs?.[id]?.model || models.find((m) => m.isDefault)?.id;
    const effModel = models.find((m) => m.id === modelId) ?? models.find((m) => m.isDefault) ?? models[0];
    const effort = ui.sessionPrefs?.[key]?.effort || ui.agentPrefs?.[id]?.effort || effModel?.defaultEffort || undefined;
    return [modelId, effort].filter(Boolean).join(" ");
  };
  const fmtTok = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);
  const winLabel = (k: string): string => (k === "five_hour" ? t("5時間") : k === "seven_day" || k === "weekly" ? t("週間") : k);
  const fmtReset = (sec: number): string => { const d = new Date(sec * 1000); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const fmtResetRel = (sec: number): string => {
    const diffMs = sec * 1000 - Date.now();
    if (diffMs <= 0) return "";
    const mins = Math.max(1, Math.ceil(diffMs / 60_000));
    const days = Math.floor(mins / 1440);
    const hours = Math.floor((mins % 1440) / 60);
    const remMins = mins % 60;
    if (currentLang() === "en") {
      if (days > 0) return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
      if (hours > 0) return remMins > 0 ? `in ${hours}h ${remMins}m` : `in ${hours}h`;
      return `in ${remMins}m`;
    }
    if (days > 0) return hours > 0 ? tf("あと {days}日{hours}時間", { days, hours }) : tf("あと {days}日", { days });
    if (hours > 0) return remMins > 0 ? tf("あと {hours}時間{remMins}分", { hours, remMins }) : tf("あと {hours}時間", { hours });
    return tf("あと {remMins}分", { remMins });
  };

  const startDrag = (kind: "left" | "right" | "term") => (ev: React.MouseEvent) => {
    ev.preventDefault();
    if (kind !== "term") setDraggingDivider(true);
    const startX = ev.clientX; const startY = ev.clientY;
    const start = kind === "left" ? ui.leftW : kind === "right" ? ui.rightW : ui.termH;
    const move = (e: MouseEvent) => {
      setUi((prev) => {
        if (kind === "left") return { ...prev, leftW: Math.min(420, Math.max(200, start + e.clientX - startX)) };
        if (kind === "right") return { ...prev, rightW: Math.min(560, Math.max(240, start - (e.clientX - startX))) };
        return { ...prev, termH: Math.min(420, Math.max(90, start - (e.clientY - startY))) };
      });
    };
    const up = () => {
      setDraggingDivider(false);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", up);
    };
    window.addEventListener("blur", up);
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };

  const gitStatusLines = useMemo(() => gitText.status.split("\n").filter((l) => l.trim() && !l.startsWith("##")), [gitText.status]);
  const isGitPorcelain = gitStatusLines.length > 0 && gitStatusLines.every((l) => /^[ MADRCU?!T]{2}\s/.test(l));
  const changedFiles = isGitPorcelain ? gitStatusLines : [];
  const gitStatusNote = !isGitPorcelain && gitStatusLines.length > 0 ? gitStatusLines.join(" ") : "";
  const activeReplyAgentId = isRemoteActive && activeRemoteChat
    ? (replyDraft && replyDraft.chatId === activeRemoteChat.id ? replyDraft.agentId : undefined)
    : (activeChat && replyDraft && replyDraft.chatId === activeChat.id ? replyDraft.agentId : undefined);
  const previewTargets = isRemoteActive && activeRemoteChat
    ? remoteTargetsFor(activeRemoteChat, withHeldComments, activeReplyAgentId)
    : activeChat ? targetsFor(activeChat, withHeldComments, activeReplyAgentId) : [];
  const mentionTail = /@([A-Za-z0-9_-]*)$/.exec(input.trimEnd());
  const activeMentionPool = isRemoteActive ? remoteAgentAdapterInfos : agentList;
  const activeMentionParticipants = isRemoteActive
    ? (activeRemoteChat ? remoteParticipantsOf(activeRemoteChat) : [])
    : (activeChat ? participantsOf(activeChat) : []);
  const activeDmAgent = isRemoteActive ? activeRemoteChat?.dmAgent : activeChat?.dmAgent;
  const mentionCandidates = mentionTail && !activeDmAgent && !mentionClosed
    ? filterMentionCandidates(activeMentionPool, activeMentionParticipants, mentionTail[1] || "", ALIASES)
    : [];
  const mentionSel = mentionCandidates.length ? Math.min(mentionIdx, mentionCandidates.length - 1) : 0;
  const applyMention = (id: string) => {
    setInput((prev) => prev.replace(/@([A-Za-z0-9_-]*)$/, `@${id} `));
    setMentionClosed(false);
    composerRef.current?.focus();
  };

  // ---------- Slash commands: /model, /effort, /approval ----------
  // Typing one of these as the whole input opens a picker above the
  // composer. /model and /effort set a per-thread override for one
  // agent (applied from its next session); /approval sets the agent's
  // global approval policy. Candidates come from the agent's describe,
  // so adapters that declare no models simply have nothing to pick.
  const SLASH_COMMANDS = [
    { name: "model", desc: t("このスレッドでのモデルを変更") },
    { name: "effort", desc: t("このスレッドでの推論レベルを変更") },
    { name: "approval", desc: t("エージェントの承認ポリシーを変更") },
    { name: "reset", desc: t("エージェントのセッション（コンテキスト）をリセット") },
  ] as const;
  const cmdListOptions = cmdList === null ? [] : SLASH_COMMANDS.filter((c) => c.name.startsWith(cmdList));
  const cmdListSel = cmdListOptions.length ? Math.min(cmdIdx, cmdListOptions.length - 1) : 0;
  const applyCmdList = (name: "model" | "effort" | "approval" | "reset") => {
    setInput(`/${name}`);
    setCmdList(null);
    if (activeChat) {
      if (name === "reset" && activeChat.dmAgent) {
        resetAgentSessions(activeChat.id, [activeChat.dmAgent]);
        setInput("");
        composerRef.current?.focus();
        return;
      }
      setCmdUi({ cmd: name, agentId: activeChat.dmAgent });
      setCmdIdx(0);
    }
    composerRef.current?.focus();
  };

  type CmdOption = { value: string; label: string; sub?: string; current?: boolean };
  const cmdOptions: CmdOption[] = (() => {
    if (!cmdUi || !activeChat) return [];
    if (cmdUi.cmd === "reset") {
      const members = activeChat.dmAgent
        ? [activeChat.dmAgent]
        : participantsOf(activeChat).filter((id) => agentList.some((a) => a.id === id) && !ui.agentOff?.[id]);
      const opts: CmdOption[] = [];
      if (!activeChat.dmAgent && members.length > 1) {
        const activeCount = members.filter((id) => !!activeChat.sessions[id]).length;
        opts.push({ value: "__all__", label: t("参加エージェント全員"), sub: tf("アクティブ {activeCount} 件", { activeCount }) });
      }
      for (const id of members) {
        const hasSid = !!activeChat.sessions[id];
        opts.push({
          value: id,
          label: agentName(id),
          sub: busy[busyKey(activeChat.id, id)] ? t("応答中") : hasSid ? t("セッションあり") : t("未開始"),
        });
      }
      return opts;
    }
    if (!cmdUi.agentId) {
      return participantsOf(activeChat)
        .filter((id) => agentList.some((a) => a.id === id) && !ui.agentOff?.[id])
        .map((id) => ({ value: id, label: agentName(id), sub: id }));
    }
    const agentId = cmdUi.agentId;
    if (cmdUi.cmd === "approval") {
      const cur = ui.agentPrefs?.[agentId]?.approval ?? "ask";
      return [
        { value: "ask", label: t("毎回確認"), sub: t("承認カードを毎回出す"), current: cur === "ask" },
        { value: "auto-files", label: t("ファイル変更は自動"), sub: t("コマンド実行などは確認する"), current: cur === "auto-files" },
        { value: "auto-all", label: t("すべて自動"), sub: t("承認カードを出さない"), current: cur === "auto-all" },
      ];
    }
    const models = describes[adapterIdOf(ui, agentId)]?.models ?? [];
    const key = `${activeChat.id}:${agentId}`;
    if (cmdUi.cmd === "model") {
      const cur = ui.sessionPrefs?.[key]?.model || ui.agentPrefs?.[agentId]?.model || models.find((m) => m.isDefault)?.id;
      return models.map((m) => ({ value: m.id, label: m.label ?? m.id, sub: m.label && m.label !== m.id ? m.id : undefined, current: m.id === cur }));
    }
    const effModel = models.find((m) => m.id === (ui.sessionPrefs?.[key]?.model || ui.agentPrefs?.[agentId]?.model))
      ?? models.find((m) => m.isDefault) ?? models[0];
    const curEff = ui.sessionPrefs?.[key]?.effort || ui.agentPrefs?.[agentId]?.effort || effModel?.defaultEffort || undefined;
    return (effModel?.efforts ?? []).map((e) => ({ value: e, label: e, sub: effModel ? tf("モデル {v}", { v: effModel.id }) : undefined, current: e === curEff }));
  })();
  const cmdSel = cmdOptions.length ? Math.min(cmdIdx, cmdOptions.length - 1) : 0;

  const pushSys = (chatId: string, text: string) =>
    setUi((prev) => ({ ...prev, messages: capMessages([...prev.messages, { id: uid("m"), chatId, kind: "system" as const, text, ts: Date.now() }]) }));

  const applySessionPref = (chat: ChatThread, agentId: string, patch: { model?: string; effort?: string }, label: string) => {
    const key = `${chat.id}:${agentId}`;
    const models = describes[adapterIdOf(ui, agentId)]?.models ?? [];
    setUi((prev) => {
      const cur = prev.sessionPrefs?.[key] ?? {};
      const nextPref = { ...cur, ...patch };
      if (patch.model) {
        const chosen = models.find((m) => m.id === patch.model);
        if (chosen && nextPref.effort && chosen.efforts && !chosen.efforts.includes(nextPref.effort)) {
          delete nextPref.effort;
        }
      }
      return { ...prev, sessionPrefs: { ...(prev.sessionPrefs ?? {}), [key]: nextPref } };
    });
    const what = patch.model ? tf("モデルを {label}", { label }) : tf("推論レベルを {label}", { label });
    pushSys(chat.id, tf("{name} の{what}に変更しました（次のターンから適用されます）", { name: agentName(agentId), what }));
  };

  const applyCmdOption = (opt: CmdOption) => {
    if (!cmdUi || !activeChat) return;
    if (cmdUi.cmd === "reset") {
      const targets = opt.value === "__all__"
        ? (activeChat.dmAgent ? [activeChat.dmAgent] : participantsOf(activeChat))
        : [opt.value];
      resetAgentSessions(activeChat.id, targets);
      setCmdUi(null); setCmdIdx(0); setInput("");
      composerRef.current?.focus();
      return;
    }
    if (!cmdUi.agentId) { setCmdUi({ ...cmdUi, agentId: opt.value }); setCmdIdx(0); return; }
    const agentId = cmdUi.agentId;
    if (cmdUi.cmd === "approval") {
      setUi((prev) => ({ ...prev, agentPrefs: { ...(prev.agentPrefs ?? {}), [agentId]: { ...(prev.agentPrefs?.[agentId] ?? {}), approval: opt.value } } }));
      pushSys(activeChat.id, tf("{name} の承認ポリシーを「{v}」に変更しました（エージェント全体の設定です）", { name: agentName(agentId), v: opt.label }));
    } else {
      applySessionPref(activeChat, agentId, cmdUi.cmd === "model" ? { model: opt.value } : { effort: opt.value }, opt.label);
    }
    setCmdUi(null); setCmdIdx(0); setInput("");
    composerRef.current?.focus();
  };

  // Pill composer: grow the textarea with its content (up to a cap).
  useEffect(() => {
    const el = composerRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
    }
  }, [input, ui.activeChatId, activeRemote?.peerId, activeRemote?.chatId]);

  const wsTabs = (ui.openTabs[ui.activeWorkspace] ?? [])
    .map((id) => ui.chats.find((c) => c.id === id))
    .filter((c): c is ChatThread => !!c);

  const activeRemoteWsKey = activeRemoteWs ? makeRemoteWsKey(activeRemoteWs.peerId, activeRemoteWs.projectId) : null;
  const activeRemoteWsTabs = activeRemoteWsKey ? (remoteOpenTabsByWs[activeRemoteWsKey] ?? []) : [];

  const canCreateDiffThread = !!diffCwd && !diffProject?.archived;
  const addDiffComment = (snippet: string, chatId: string | null, hold = false) => {
    if (!diffCwd || (chatId === null && !canCreateDiffThread)) return false;
    if (chatId && chatId !== diffChatId && !diffCommentThreads.some((chat) => chat.id === chatId)) return false;
    const peer = activeRemotePeerId;
    if (!chatId && peer) {
      return createRemoteChat(peer, diffProjectId, { title: t("差分レビュー"), cwd: diffCwd, prompt: hold ? "" : snippet,
        onCreated: hold ? (id) => holdReview(peer,id,snippet) : undefined });
    }
    const destination = chatId ?? createChat(diffProjectId, null, undefined, t("差分レビュー"), diffCwd);
    if (hold) holdReview(peer,destination,snippet);
    else setChatDraft(peer,destination,(prev) => insertSnippetIntoDraft(prev,snippet));
    if (chatId && chatId !== diffChatId) {
      if (peer) activateRemoteChat(peer,chatId,diffProjectId);
      else activateChat(chatId);
    }
    if (!hold) requestAnimationFrame(() => composerRef.current?.focus());
  };

  const closeFailedDialog = (error: Error) => {
    setModal(null);
    setQuickOpen(false);
    showToast(`${t("表示中に問題が発生しました")}: ${error.message}`, "error", 8000);
  };
  const canQuickCreate = !isRemoteActive || (activeRemoteRuntime?.status === "online" && !activeRemoteWsProject?.archived);
  const selectQuickOpen = (target: QuickOpenTarget) => {
    if (target.kind === "message") {
      activateChat(target.chatId);
      messageReveal.request(target.messageId);
    } else if (target.kind === "chat") {
      if (target.peerId) activateRemoteChat(target.peerId, target.chatId);
      else activateChat(target.chatId);
    } else if (target.kind === "project") {
      if (target.peerId) switchRemoteWorkspace(target.peerId, target.projectId);
      else switchWorkspace(target.projectId);
    } else if (target.action === "newThread") {
      if (!canQuickCreate) return;
      if (activeRemotePeerId) {
        showWorkspaceContent();
        createRemoteChat(activeRemotePeerId, activeRemoteWs?.projectId ?? null);
      } else newThreadHere();
    } else {
      setModal({ kind: "settings", section: target.action === "theme" ? "theme" : "general" });
    }
  };

  const onTitlebarDoubleClick = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target || target.closest("button, .tab")) return;
    if (e.target === e.currentTarget || target.hasAttribute("data-tauri-drag-region")) {
      void getCurrentWindow().toggleMaximize().catch(() => undefined);
    }
  };

  const onRootContextMenu = (e: React.MouseEvent) => {
    if (isEditableTextTarget(e.target)) {
      closeContextMenu();
      return;
    }
    e.preventDefault();
    const targetEl = e.target as HTMLElement | null;
    const anchor = targetEl?.closest("a[href]") as HTMLAnchorElement | null;
    const selected = window.getSelection()?.toString() ?? "";
    const items: ContextMenuItem[] = [];
    if (anchor) {
      items.push(
        ...buildLinkContextMenuItems(anchor.getAttribute("href") ?? "", {
          baseDir: ghTargetCwd || undefined,
          remoteMode: isRemoteActive, openBrowserUrl,
        }),
        { type: "separator" },
      );
    }
    if (selected) {
      items.push({
        id: "copy-selection",
        label: t("コピー"),
        onSelect: () => copyTextWithToast(selected),
      });
    }
    if (items.length > 0) {
      openContextMenu(e.clientX, e.clientY, items);
    } else {
      closeContextMenu();
    }
  };

  const runRightShortcut = React.useEffectEvent((action: RightShortcut) => {
    if (modal || quickOpen || composerZoom || document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) return false;
    const freshTab = `newtab:${uid("n")}` as const;
    if (action === "close" && (!ui.rightOpen || !activeRightTab)) return false;
    setUi(prev => {
      const tabs = sanitizeRightTabs(prev.rightTabs);
      const active = resolveActiveRightTab(tabs, prev.activeRightTab);
      if (action === "new" || action === "files") return reduceRightTabs(prev, {
        type: "open", tab: action === "new" ? freshTab : "project-files", ensureOpen: true,
      });
      if (action === "close") return active ? reduceRightTabs(prev, {type: "close", tab: active}) : prev;
      if (action === "reopen") return reduceRightTabs(prev, {type: "reopen"});
      if (action === "toggle" && prev.rightOpen) return reduceRightTabs(prev, {type: "hide"});
      const target = active ?? tabs[0] ?? freshTab;
      if (action === "expand" || action === "toggle") {
        const next = reduceRightTabs(prev, {type: "open", tab: target, ensureOpen: true});
        return action === "expand" ? {...next, rightExpanded: !prev.rightExpanded} : next;
      }
      if (!tabs.length) return prev;
      const offset = action === "previous" ? -1 : 1;
      const index = (tabs.indexOf(target) + offset + tabs.length) % tabs.length;
      return reduceRightTabs(prev, {type: "open", tab: tabs[index], ensureOpen: true});
    });
    return true;
  });
  const runAppShortcut = React.useEffectEvent((action: AppShortcut) => {
    // Settings can be toggled by its own shortcut; every other dialog keeps the keyboard.
    const inSettings = modal?.kind === "settings" && (action.kind === "settings" || action.kind === "help");
    if (!inSettings && (modal || quickOpen || composerZoom || document.querySelector('dialog[open], [role="alertdialog"], [aria-modal="true"], [role="menu"]'))) return false;
    switch (action.kind) {
      case "newThread": selectQuickOpen({ kind: "action", action: "newThread" }); return true;
      case "settings": setModal((m) => (m?.kind === "settings" ? null : { kind: "settings" })); return true;
      case "help": setModal({ kind: "settings", section: "shortcuts" }); return true;
      case "toggleLeft": setUi((prev) => ({ ...prev, leftOpen: !prev.leftOpen })); return true;
      case "toggleTerminal":
        // The terminal runs in a thread's folder, so there is none on the dashboard.
        if (!isRemoteActive && (showDashboard || !activeChat)) { showToast(t("スレッドを開くとターミナルを使えます")); return true; }
        setUi((prev) => ({ ...prev, termOpen: !prev.termOpen })); return true;
      default: {
        const remote = isRemoteActive && activeRemotePeer;
        const target = remote
          ? threadTabFor(action, activeRemoteWsTabs, activeRemote?.chatId ?? null)
          : threadTabFor(action, wsTabs.map((c) => c.id), showDashboard ? null : ui.activeChatId);
        if (!target) return false;
        if (remote) activateRemoteChat(remote.id, target);
        else activateChat(target);
        return true;
      }
    }
  });
  // Escape hatch: custom theme CSS can hide the very controls that turn it off.
  const toggleThemeCss = React.useEffectEvent(() => {
    const off = !ui.customCssOff;
    setUi((prev) => ({ ...prev, customCssOff: off }));
    showToast(off ? t("カスタム CSS を無効にしました") : t("カスタム CSS を有効にしました"));
  });
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.altKey && event.shiftKey && event.code === "KeyU") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) toggleThemeCss();
        return;
      }
      if (!IS_MAC && event.ctrlKey && !event.metaKey && !event.altKey
        && event.target instanceof Element && event.target.closest(".term-host, .xterm")
        && !(event.shiftKey && appShortcut(event, false)?.kind === "toggleTerminal")) return;
      const appAction = event.defaultPrevented ? null : appShortcut(event, IS_MAC);
      if (appAction) {
        if (event.repeat && appAction.kind !== "nextThread" && appAction.kind !== "previousThread") event.preventDefault();
        else if (runAppShortcut(appAction)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      const action = rightShortcut(event, IS_MAC);
      if (action && !event.defaultPrevented && runRightShortcut(action)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", keydown, true);
    const unlisten = IS_MAC ? listen<RightShortcut>("right-tab-shortcut", e => runRightShortcut(e.payload)) : undefined;
    return () => {
      window.removeEventListener("keydown", keydown, true);
      void unlisten?.then(fn => fn()).catch(() => {});
    };
  }, []);
  // ---------- render ----------
  return (
    <div className="shell" onContextMenu={onRootContextMenu} onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || !ui.rightExpanded) return;
      if (modal || quickOpen || wsMenuOpen || menuFor || threadMenuFor || composerZoom) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
      if (document.querySelector('dialog[open], [role="alertdialog"], [aria-modal="true"], [role="menu"], .attach-zoom')) return;
      event.preventDefault();
      setUi((prev) => ({ ...prev, rightExpanded: false }));
    }}>
      {(menuFor || threadMenuFor) && (
        <div className="menu-overlay" onClick={() => { setMenuFor(null); setThreadMenuFor(null); setDeleteArm(null); }} />
      )}
      <TitleBar
        ui={ui}
        setUi={setUi}
        openQuickOpen={() => setQuickOpen(true)}
        macFullscreen={macFullscreen}
        onTitlebarDoubleClick={onTitlebarDoubleClick}
        wsMenuOpen={wsMenuOpen}
        setWsMenuOpen={setWsMenuOpen}
        isRemoteActive={isRemoteActive}
        activeRemotePeer={activeRemotePeer}
        activeRemoteWs={activeRemoteWs}
        activeRemoteWsProject={activeRemoteWsProject}
        activeRemoteRuntime={activeRemoteRuntime}
        activeRemote={activeRemote}
        activeRemoteWsKey={activeRemoteWsKey}
        activeRemoteWsTabs={activeRemoteWsTabs}
        activeWorkspaceProject={activeWorkspaceProject}
        remoteStates={remoteStates}
        wsTabs={wsTabs}
        showDashboard={showDashboard}
        setModal={setModal}
        switchWorkspace={switchWorkspace}
        switchRemoteWorkspace={switchRemoteWorkspace}
        activateRemoteChat={activateRemoteChat}
        closeRemoteTab={closeRemoteTab}
        createRemoteChat={createRemoteChat}
        sendRemoteFrame={sendRemoteFrame}
        activateDashboard={activateDashboard}
        activateChat={activateChat}
        patchChat={patchChat}
        setChatArchived={setChatArchived}
        closeTab={closeTab}
        newThreadHere={newThreadHere}
        chatBusyAgents={chatBusyAgents}
        stopChatSessions={stopChatSessions}
        closeMultipleTabs={closeMultipleTabs}
        closeMultipleRemoteTabs={closeMultipleRemoteTabs}
      />
      <div className="app">
      {ui.leftOpen && (
<ErrorBoundary area="sidebar" resetKey={JSON.stringify([ui.activeChatId, activeRemote?.peerId, activeRemote?.chatId, showDashboard])}>
        <LeftSidebar
          ui={ui}
          setUi={setUi}
          sidebarFilter={sidebarFilter}
          setSidebarFilter={setSidebarFilter}
          showDashboard={showDashboard}
          pendingTotal={pendingTotal}
          pendingByChat={pendingByChat}
          isRemoteActive={isRemoteActive}
          remoteStates={remoteStates}
          activeRemote={activeRemote}
          menuFor={menuFor}
          setMenuFor={setMenuFor}
          threadMenuFor={threadMenuFor}
          setThreadMenuFor={setThreadMenuFor}
          deleteArm={deleteArm}
          setDeleteArm={setDeleteArm}
          showArchivedProjects={showArchivedProjects}
          setShowArchivedProjects={setShowArchivedProjects}
          showArchivedHome={showArchivedHome}
          setShowArchivedHome={setShowArchivedHome}
          modal={modal}
          setModal={setModal}
          displayAvatars={displayAvatars}
          avatarFrames={avatarFrames}
          activateDashboard={activateDashboard}
          newThreadHere={newThreadHere}
          patchChat={patchChat}
          setChatArchived={setChatArchived}
          deleteChat={deleteChat}
          activateChat={activateChat}
          switchWorkspace={switchWorkspace}
          createChat={createChat}
          activateRemoteChat={activateRemoteChat}
          switchRemoteWorkspace={switchRemoteWorkspace}
          createRemoteChat={createRemoteChat}
          reconnectRemotePeer={reconnectRemotePeer}
          toggleRemotePeerEnabled={toggleRemotePeerEnabled}
          removeRemotePeer={removeRemotePeer}
          mutateRemoteProject={mutateRemoteProject}
          sendRemoteFrame={sendRemoteFrame}
          closeRemoteTab={closeRemoteTab}
          stopChatSessions={stopChatSessions}
        />
</ErrorBoundary>
      )}
      {ui.leftOpen && <div className="resizer v" onMouseDown={startDrag("left")} />}

      <div className={`workspace-stage${ui.rightOpen && ui.rightExpanded ? " right-expanded" : ""}`}>
<ErrorBoundary area="chat" resetKey={JSON.stringify([ui.activeChatId, activeRemote?.peerId, activeRemote?.chatId, showDashboard])}>
      <ChatPane
        openAppView={openAppView}
        ui={ui}
        setUi={setUi}
        adapters={adapters}
        agentList={agentList}
        describes={describes}
        displayAvatars={displayAvatars}
        avatarFrames={avatarFrames}
        resolvedRemoteAvatars={resolvedRemoteAvatars}
        busy={busy}
        pendingList={pendingList}
        isRemoteActive={isRemoteActive}
        activeRemotePeer={activeRemotePeer}
        activeRemoteRuntime={activeRemoteRuntime}
        activeRemote={activeRemote}
        activeRemoteWs={activeRemoteWs}
        remoteStates={remoteStates}
        activeRemoteChat={activeRemoteChat}
        activeChat={activeChat}
        activeMsgs={activeMsgs}
        activeRemoteMsgs={activeRemoteMsgs}
        showDashboard={showDashboard}
        partDragW={partDragW}
        onPartResizeDown={onPartResizeDown}
        input={input}
        setInput={setInput}
        replyDraft={replyDraft}
        setReplyDraft={setReplyDraft}
        onDismissAwaitingDecision={dismissAwaitingDecision}
        onDismissRemoteAwaitingDecision={(peerId, chatId) => sendRemoteFrame(peerId, { type: "decision-log", chatId, action: "dismiss-awaiting" })}
        composerRef={composerRef}
        composerAttachments={composerAttachments}
        removeComposerAttachment={removeComposerAttachment}
        composerDragOver={composerDragOver}
        setComposerDragOver={setComposerDragOver}
        composerZoom={composerZoom}
        setComposerZoom={setComposerZoom}
        attachLocalPaths={attachLocalPaths}
        attachClipboardFiles={attachClipboardFiles}
        onComposerPaste={onComposerPaste}
        displayMsgs={displayMsgs}
        activeRemoteWsProject={activeRemoteWsProject}
        activeWorkspaceProject={activeWorkspaceProject}
        remoteAgentAdapterInfos={remoteAgentAdapterInfos}
        winLabel={winLabel}
        fmtReset={fmtReset}
        mentionCandidates={mentionCandidates}
        mentionSel={mentionSel}
        setMentionIdx={setMentionIdx}
        setMentionClosed={setMentionClosed}
        applyMention={applyMention}
        cmdList={cmdList}
        setCmdList={setCmdList}
        cmdListOptions={cmdListOptions}
        cmdListSel={cmdListSel}
        applyCmdList={applyCmdList}
        cmdUi={cmdUi}
        setCmdUi={setCmdUi}
        cmdOptions={cmdOptions}
        cmdSel={cmdSel}
        setCmdIdx={setCmdIdx}
        applyCmdOption={applyCmdOption}
        previewTargets={previewTargets}
        openBrowserUrl={openBrowserUrl}
        resolvedTermTheme={resolvedTermTheme}
        pendingDirect={pendingDirect}
        remoteAgentList={remoteAgentList}
        setModal={setModal}
        agentName={agentName}
        remoteAgentName={remoteAgentName}
        agentStatus={agentStatus}
        dotStatus={dotStatus}
        dotTitle={dotTitle}
        participantsOf={participantsOf}
        remoteParticipantsOf={remoteParticipantsOf}
        chatBusyAgents={chatBusyAgents}
        partModelEffort={partModelEffort}
        fmtTok={fmtTok}
        patchChat={patchChat}
        setChatArchived={setChatArchived}
        deleteChat={deleteChat}
        interrupt={interrupt}
        stopSessions={stopSessions}
        send={send}
        heldComments={heldComments}
        removeHeldComment={id=>removeHeld([id])}
        sendRemoteMessage={async () => {
          if(await sendRemoteMessage(withHeldComments) && heldComments.length) removeHeld(heldComments.map(note=>note.id));
        }}
        sendRemoteFrame={sendRemoteFrame}
        toggleRemotePeerEnabled={toggleRemotePeerEnabled}
        reconnectRemotePeer={reconnectRemotePeer}
        openDm={openDm}
        switchWorkspace={switchWorkspace}
        activateChat={activateChat}
        respondApproval={respondApproval}
        respondChanges={respondChanges}
        restoreBefore={restoreBefore}
        pickCheckpoint={pickCheckpoint}
        forkThread={forkThread}
        worktreeCardAction={worktreeCardAction}
        respondPolicy={respondPolicy}
        updatePolicyTask={updatePolicyTask}
        toggleReaction={toggleReaction}
        insertIntoComposer={insertIntoComposer}
        insertMentionDirect={insertMentionDirect}
        cancelQueuedDirect={cancelQueuedDirect}
        forceSendQueuedDirect={forceSendQueuedDirect}
        startDrag={startDrag}
      />
</ErrorBoundary>

      {ui.rightOpen && <div className="resizer v" onMouseDown={startDrag("right")} />}
      {(ui.rightOpen || openRightTabs.some(tab => isBrowserRightTab(tab) || tab.startsWith("app:"))) && (
<ErrorBoundary area="right-pane" resetKey={JSON.stringify([ui.activeChatId, activeRemote?.peerId, activeRemote?.chatId, showDashboard])}>
        <RightPane
          openBrowserUrl={openBrowserUrl}
          openProjectFile={openProjectFile}
          navigateBrowserTab={navigateBrowserTab}
          setBrowserTabTitle={setBrowserTabTitle}
          attachScreenshot={!isRemoteActive && activeChat ? async file => {
            await attachClipboardFiles(activeChat.id, [file]);
            setUi(prev => prev.rightExpanded ? { ...prev, rightExpanded: false } : prev);
          } : undefined}
          moveBrowserHistory={moveBrowserHistory}
          dragging={draggingDivider}
          ui={ui}
          setUi={setUi}
          adapters={adapters}
          adapterIcons={adapterIcons}
          displayAvatars={displayAvatars}
          avatarFrames={avatarFrames}
          isRemoteActive={isRemoteActive}
          activeRemotePeer={activeRemotePeer}
          activeRemoteRuntime={activeRemoteRuntime}
          activeRemoteChat={activeRemoteChat}
          activeChat={activeChat}
          onResetAgentSessions={resetAgentSessions}
          onAddDecisionLog={addDecisionLogEntry}
          onEditDecisionLog={editDecisionLogEntry}
          onRemoveDecisionLog={deleteDecisionLogEntry}
          onResetRemoteSessions={(peerId, chatId, agentIds) => sendRemoteFrame(peerId, { type: "reset-sessions", chatId, agentIds })}
          onAddRemoteDecisionLog={(peerId, chatId, text) => sendRemoteFrame(peerId, { type: "decision-log", chatId, action: "add", text })}
          onEditRemoteDecisionLog={(peerId, chatId, index, text) => sendRemoteFrame(peerId, { type: "decision-log", chatId, action: "edit", index, text })}
          onRemoveRemoteDecisionLog={(peerId, chatId, index) => sendRemoteFrame(peerId, { type: "decision-log", chatId, action: "remove", index })}
          displayMsgs={displayMsgs}
          openRightTabs={openRightTabs}
          activeRightTab={activeRightTab}
          diffFilesOpen={diffFilesOpen}
          setDiffFilesOpen={setDiffFilesOpen}
          diffCwd={diffCwd}
          diffTargetKey={diffTargetKey}
          diffCommentThreads={diffCommentThreads}
          canCreateDiffThread={canCreateDiffThread}
          addDiffComment={addDiffComment}
          diffReviewCwd={diffSourceCwd}
          changedFiles={changedFiles}
          gitStatusNote={gitStatusNote}
          gitText={gitText}
          gitReviewRevision={gitReviewRevision}
          loadLegacyGit={loadLegacyGit}
          ghTargetCwd={ghTargetCwd}
          ghLoading={ghLoading}
          ghOverviewError={ghOverviewError}
          currentGhData={currentGhData}
          currentGhNotice={currentGhNotice}
          ghBusyAction={ghBusyAction}
          ghPrOpen={ghPrOpen}
          setGhPrOpen={setGhPrOpen}
          ghPrTitle={ghPrTitle}
          setGhPrTitle={setGhPrTitle}
          ghPrBody={ghPrBody}
          setGhPrBody={setGhPrBody}
          ghPrDraft={ghPrDraft}
          setGhPrDraft={setGhPrDraft}
          restoreNote={restoreNote}
          setRestoreNote={setRestoreNote}
          termRef={termRef}
          setModal={setModal}
          chatBusyAgents={chatBusyAgents}
          rateLimitsForAdapter={rateLimitsForAdapter}
          openRightTab={openRightTab}
          closeRightTab={closeRightTab}
          agentName={agentName}
          remoteAgentName={remoteAgentName}
          activateChat={activateChat}
          activateRemoteChat={activateRemoteChat}
          refreshGit={() => refreshGit(diffCwd, activeRemotePeerId, true)}
          refreshGitHub={() => refreshGitHub(ghTargetCwd, activeRemotePeerId)}
          runGitSync={runGitSync}
          submitGhPr={submitGhPr}
          requestPrReview={requestPrReview}
          requestCiFix={requestCiFix}
          createThreadFromIssue={createThreadFromIssue}
          createThreadFromTracker={createThreadFromTracker}
          insertIntoComposer={insertIntoComposer}
          restoreFromTranscript={restoreFromTranscript}
          winLabel={winLabel}
          fmtTok={fmtTok}
          fmtReset={fmtReset}
          fmtResetRel={fmtResetRel}
          activeMsgs={activeMsgs}
          activeRemoteMsgs={activeRemoteMsgs}
          remoteAgentList={remoteAgentList}
          participantsOf={participantsOf}
          remoteParticipantsOf={remoteParticipantsOf}
          rateLimitsForAgent={rateLimitsForAgent}
          agentStatus={agentStatus}
          partModelEffort={partModelEffort}
        />
</ErrorBoundary>
      )}
      <ErrorBoundary area="quick-open" resetKey={quickOpen} onError={closeFailedDialog}>
      <QuickOpen open={quickOpen} onOpenChange={setQuickOpen} blocked={!!modal && modal.kind !== "settings"}
        chats={ui.chats} messages={ui.messages} projects={ui.projects} localAgentName={agentName} peers={ui.remotePeers ?? []}
        remoteStates={remoteStates} lang={ui.lang ?? "ja"} canNewThread={canQuickCreate} onSelect={selectQuickOpen} />
      </ErrorBoundary>
      {modal?.kind === "settings" && (
        <ErrorBoundary area="dialog" resetKey={modal} onError={closeFailedDialog}><React.Suspense fallback={null}>
          <SettingsLayer automations={{ agents: agentList, agentName, onRun: runAutomationNow, onOpenThread: activateChat }} ui={ui} setUi={setUi} close={() => setModal(null)} navigation={modal} updaterState={updaterState} onCheckForUpdates={checkForUpdates} onInstallUpdateAndRestart={installUpdateAndRestart} defaultRoot={defaultRoot} avatars={displayAvatars} avatarFrames={avatarFrames} onAvatarChanged={handleAvatarChanged} onAvatarFrameChanged={handleAvatarFrameChanged} onAgentsChanged={() => void loadAdapters().catch(() => undefined)} decisionAdapters={decisionAdapters} decisionCredState={decisionCredState} onRefreshDecisionCredState={refreshDecisionCredState}
            restartPendingAdapters={restartPendingAdapters}
            onRestartPendingChange={(adapterId, pending) => {
              setRestartPendingAdapters((prev) => {
                const next = { ...prev };
                if (pending) next[adapterId] = true;
                else delete next[adapterId];
                return next;
              });
            }}
            peerHostStatus={peerHostStatus}
            peerHostError={peerHostError}
            tailnetInfo={tailnetInfo}
            tailscaleServe={tailscaleServe}
            tailscaleServeError={tailscaleServeError}
            remoteStates={remoteStates}
            onRefreshTailnet={refreshTailnetInfo}
            onRefreshTailscaleServe={refreshTailscaleServeStatus}
            onEnableTailscaleServe={enableTailscaleServe}
            onDisableTailscaleServe={disableTailscaleServe}
            onTogglePeerHostEnabled={togglePeerHostEnabled}
            onTogglePeerHostAutoPair={togglePeerHostAutoPair}
            onApplyPeerHostRestart={async (bindMode, port) => {
              setUi((prev) => ({ ...prev, peerHost: { ...(prev.peerHost ?? {}), bindMode, port } }));
              await startPeerHost(bindMode, port);
            }}
            onCreatePeerHostPairCode={createPeerHostPairCode}
            onDisconnectPeerHostDevice={disconnectPeerHostDevice}
            onRevokePeerHostDevice={revokePeerHostDevice}
            onAddRemotePeer={() => setModal({ kind: "addRemotePeer" })}
            onToggleRemotePeerEnabled={toggleRemotePeerEnabled}
            onReconnectRemotePeer={reconnectRemotePeer}
            onRenameRemotePeer={(peerId, currentLabel) => setModal({ kind: "renameRemotePeer", peerId, currentLabel })}
            onRemoveRemotePeer={removeRemotePeer}
            onOpenHireModal={() => setModal({ kind: "hireAgent" })}
          />
        </React.Suspense></ErrorBoundary>
      )}
      </div>

      </div>
      {modal && (modal.kind === "addRemoteProject" || modal.kind === "editRemoteProject") && (() => {
        const peer = ui.remotePeers?.find((p) => p.id === modal.peerId);
        const runtime = remoteStates[modal.peerId];
        if (!peer) return null;
        const online = peer.enabled && runtime?.status === "online";
        const close = () => setModal((current) => current === modal ? null : current);
        if (modal.kind === "addRemoteProject") return <AddRemoteProjectModal key={peer.id} peerId={peer.id}
          peerLabel={peer.label} online={online} defaultRoot={runtime?.hostInfo?.defaultRoot ?? ""}
          onAdded={(name, folder) => mutateRemoteProject(peer.id, { type: "create-project", name, folder })} onClose={close} />;
        const project = runtime?.summary?.projects.find((p) => p.id === modal.projectId);
        if (!project) return null;
        if (modal.mode === "memory") return <RemoteProjectMemoryModal key={JSON.stringify([peer.id, project.id, project.folder])}
          peerId={peer.id} peerLabel={peer.label} online={online} project={project} onClose={close} />;
        return <RenameRemoteModal key={JSON.stringify([peer.id, project.id])} title={`${t("プロジェクト名を変更")} · ${peer.label}`}
          initialValue={project.name} placeholder={t("プロジェクト名")} disabled={!online}
          onSave={(name) => mutateRemoteProject(peer.id, { type: "rename-project", projectId: project.id, name })}
          onClose={close} t={t} />;
      })()}
      {modal && modal.kind === "addRemotePeer" && (
        <AddRemotePeerModal
          deviceName={tailnetInfo?.hostName || userDisplayName(ui)}
          defaultPort={ui.peerHost?.port ?? 18420}
          existingPeers={ui.remotePeers ?? []}
          remoteStates={remoteStates}
          onAdded={(peer, host) => {
            setUi((prev) => ({ ...prev, remotePeers: [...(prev.remotePeers ?? []), peer] }));
            connectedPeerUrlsRef.current.set(peer.id, peer.url);
            setRemoteStates((prev) => ({
              ...prev,
              [peer.id]: {
                ...(prev[peer.id] ?? createEmptyRemoteRuntime("connecting")),
                hostInfo: host,
              },
            }));
          }}
          onClose={() => setModal(null)}
          t={t}
        />
      )}
      {modal && modal.kind === "renameRemotePeer" && (
        <RenameRemoteModal
          title={t("リモートマシン名を変更")}
          initialValue={modal.currentLabel}
          placeholder={t("リモートマシン")}
          onSave={(label) => {
            setUi((prev) => ({
              ...prev,
              remotePeers: (prev.remotePeers ?? []).map((p) => (p.id === modal.peerId ? { ...p, label } : p)),
            }));
          }}
          onClose={() => setModal(null)}
          t={t}
        />
      )}
      {modal && modal.kind === "renameRemoteChat" && (
        <RenameRemoteModal
          title={t("リモートスレッド名を変更")}
          initialValue={modal.currentTitle}
          placeholder={t("スレッド名")}
          onSave={(title) => {
            sendRemoteFrame(modal.peerId, { type: "rename-chat", chatId: modal.chatId, title });
          }}
          onClose={() => setModal(null)}
          t={t}
        />
      )}
      {modal && modal.kind === "remoteParticipants" && (() => {
        const rRuntime = remoteStates[modal.peerId];
        const rChat = rRuntime?.summary?.chats.find((c) => c.id === modal.chatId);
        const rAgents = rRuntime?.summary?.agents ?? [];
        if (!rChat) return null;
        return (
          <RemoteParticipantsModal
            chat={rChat}
            agents={rAgents}
            agentColors={AGENT_COLORS}
            onSave={(participants, participantRoles) => {
              sendRemoteFrame(modal.peerId, { type: "set-participants", chatId: modal.chatId, participants, participantRoles });
            }}
            onClose={() => setModal(null)}
            t={t}
          />
        );
      })()}
      {modal?.kind === "hireAgent" && (
        <ErrorBoundary area="dialog" resetKey={modal} onError={closeFailedDialog}><React.Suspense fallback={null}>
          <AgentHireModal
            ui={ui}
            setUi={setUi}
            adapters={adapters}
            describes={describes}
            avatars={displayAvatars}
            avatarFrames={avatarFrames}
            onAvatarChanged={handleAvatarChanged}
            onAgentsChanged={() => void loadAdapters().catch(() => undefined)}
            onOpenDm={openDm}
            onClose={() => setModal(null)}
          />
        </React.Suspense></ErrorBoundary>
      )}
      {modal && modal.kind !== "settings" && modal.kind !== "hireAgent" && modal.kind !== "addRemoteProject" && modal.kind !== "editRemoteProject" && modal.kind !== "addRemotePeer" && modal.kind !== "renameRemotePeer" && modal.kind !== "renameRemoteChat" && modal.kind !== "remoteParticipants" && (
        <ErrorBoundary area="dialog" resetKey={modal} onError={closeFailedDialog}><React.Suspense fallback={null}>
          <ModalLayer modal={modal} setModal={setModal} ui={ui} setUi={setUi} defaultRoot={defaultRoot} onPickProject={(pid, parts, roles) => { createChat(pid, null, parts, undefined, undefined, roles); setModal(null); }} />
        </React.Suspense></ErrorBoundary>
      )}
      {modal?.kind !== "settings" && (
        updaterState.status === "downloading"
        || updaterState.status === "installing"
        || (updaterState.status === "available" && Boolean(updaterState.availableVersion) && dismissedUpdateVersion !== updaterState.availableVersion)
      ) && (() => {
        const pct = updaterState.totalBytes && updaterState.totalBytes > 0
          ? Math.min(100, Math.round((updaterState.downloadedBytes / updaterState.totalBytes) * 100))
          : null;
        return (
          <div className="update-toast" role="status" aria-live="polite">
            <div className="update-toast-top">
              <span className="update-toast-dot" aria-hidden="true" />
              <div className="update-toast-text">
                <div className="update-toast-title">
                  {updaterState.status === "downloading"
                    ? t("アップデートをダウンロード中…")
                    : updaterState.status === "installing"
                      ? t("アップデートをインストール中…")
                      : t("アップデートがあります")}
                  {updaterState.availableVersion && (
                    <span className="update-toast-ver">v{updaterState.availableVersion}</span>
                  )}
                </div>
                {updaterState.status === "downloading" && (
                  <div className="update-toast-sub dim small">
                    {pct !== null
                      ? `${pct}% (${formatUpdaterBytes(updaterState.downloadedBytes)} / ${formatUpdaterBytes(updaterState.totalBytes ?? 0)})`
                      : formatUpdaterBytes(updaterState.downloadedBytes)}
                  </div>
                )}
              </div>
            </div>
            {(updaterState.status === "downloading" || updaterState.status === "installing") && (
              <div className="update-progress-bar compact">
                <div
                  className={`update-progress-fill${updaterState.status === "installing" || pct === null ? " indet" : ""}`}
                  style={{ width: updaterState.status === "installing" ? "100%" : pct !== null ? `${pct}%` : "45%" }}
                />
              </div>
            )}
            <div className="update-toast-actions">
              {updaterState.status === "available" && (
                <button
                  type="button"
                  className="update-toast-primary"
                  onClick={() => { void installUpdateAndRestart(); }}
                >
                  {t("更新して再起動")}
                </button>
              )}
              <button
                type="button"
                className="mini"
                onClick={() => setModal({ kind: "settings", section: "about" })}
              >
                {t("詳細")}
              </button>
              {updaterState.status === "available" && updaterState.availableVersion && (
                <button
                  type="button"
                  className="mini"
                  onClick={() => setDismissedUpdateVersion(updaterState.availableVersion)}
                >
                  {t("後で")}
                </button>
              )}
            </div>
          </div>
        );
      })()}
      <ConfirmDialog />
      <ToastNotice />
      <ContextMenu />
    </div>
  );
}


createRoot(document.getElementById("root")!).render(<ErrorBoundary area="app" variant="app"><App /></ErrorBoundary>);
