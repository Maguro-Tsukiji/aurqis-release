import React from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ITheme } from "@xterm/xterm";
import { currentLang, t, tf } from "../i18n";
import { confirm } from "../confirm-dialog";
import { openContextMenu } from "../context-menu";
import { showToast } from "../toast";
import { extractPastedFileCandidates, fileBadgeOf, type ComposerAttachment } from "../composer-attachments";
import { applyHashContextSelection, extractHashContextQuery } from "../context-refs";
import { searchProjectFiles } from "../project-files";
import { extractChatIdFromBusyKey } from "../chat-cleanup";
import type { PeerAgent, PeerChat, PeerProject, RemotePeerConfig, RemotePeerRuntime, RemoteTarget, RemoteWorkspaceTarget } from "../remote/types";
import type {
  AdapterInfo,
  AppModal,
  AvatarFrame,
  ChatThread,
  DescribeResult,
  Msg,
  PendingDirectEntry,
  PolicyTask,
  Project,
  ThreadRun,
  UiState,
} from "../types";
import {
  AGENT_COLORS,
  IS_WINDOWS,
  buildLinkContextMenuItems,
  busyKey,
  copyImageWithToast,
  copyTextWithToast,
  openFolderWithToast,
  openLocalPathWithToast,
  userDisplayName,
} from "../helpers";
import {
  THREAD_AGENT_ROLES,
  getMissingRoleAgents,
  normalizeParticipantRoles,
  parseThreadAgentRole,
  type ThreadAgentRole,
} from "../thread-roles";
import { AgentAvatar } from "./Icons";
import { Dashboard } from "./Dashboard";
import { MsgRow } from "./MsgRow";
import { ChatMessageList } from "./ChatMessageList";

import { TerminalArea } from "./TerminalArea";

export interface ChatPaneProps {
  ui: UiState;
  setUi: (action: React.SetStateAction<UiState>) => void;
  adapters: AdapterInfo[];
  agentList: AdapterInfo[];
  describes: Record<string, DescribeResult>;
  displayAvatars: Record<string, string>;
  avatarFrames: Record<string, AvatarFrame>;
  resolvedRemoteAvatars: Record<string, string>;
  busy: Record<string, boolean>;
  pendingList: { chat: ChatThread; labels: string[] }[];
  isRemoteActive: boolean;
  activeRemotePeer: RemotePeerConfig | null;
  activeRemoteRuntime: RemotePeerRuntime | null;
  activeRemote: RemoteTarget | null;
  activeRemoteWs: RemoteWorkspaceTarget | null;
  remoteStates: Record<string, RemotePeerRuntime>;
  activeRemoteChat: PeerChat | null;
  activeChat: ChatThread | null;
  activeMsgs: Msg[];
  activeRemoteMsgs: Msg[];
  showDashboard: boolean;
  partDragW: number | null;
  onPartResizeDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  replyDraft: Msg | null;
  setReplyDraft: React.Dispatch<React.SetStateAction<Msg | null>>;
  onDismissAwaitingDecision: (chatId: string) => void;
  onDismissRemoteAwaitingDecision?: (peerId: string, chatId: string) => void;
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
  composerAttachments: ComposerAttachment[];
  removeComposerAttachment: (chatId: string, key: string) => void;
  composerDragOver: boolean;
  setComposerDragOver: React.Dispatch<React.SetStateAction<boolean>>;
  composerZoom: { src: string; name: string } | null;
  setComposerZoom: React.Dispatch<React.SetStateAction<{ src: string; name: string } | null>>;
  attachLocalPaths: (chatId: string, rawPaths: string[], baseDir?: string, opts?: { silentOnError?: boolean }) => Promise<boolean>;
  attachClipboardFiles: (chatId: string, files: File[]) => Promise<void>;
  onComposerPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  displayMsgs: Msg[];
  activeRemoteWsProject: PeerProject | null;
  activeWorkspaceProject: Project | null;
  remoteAgentAdapterInfos: AdapterInfo[];
  winLabel: (k: string) => string;
  fmtReset: (sec: number) => string;
  mentionCandidates: AdapterInfo[];
  mentionSel: number;
  setMentionIdx: React.Dispatch<React.SetStateAction<number>>;
  setMentionClosed: React.Dispatch<React.SetStateAction<boolean>>;
  applyMention: (id: string) => void;
  cmdList: string | null;
  setCmdList: React.Dispatch<React.SetStateAction<string | null>>;
  cmdListOptions: readonly { readonly name: "model" | "effort" | "approval" | "reset"; readonly desc: string }[];
  cmdListSel: number;
  applyCmdList: (name: "model" | "effort" | "approval" | "reset") => void;
  cmdUi: { cmd: "model" | "effort" | "approval" | "reset"; agentId: string | null } | null;
  setCmdUi: React.Dispatch<React.SetStateAction<{ cmd: "model" | "effort" | "approval" | "reset"; agentId: string | null } | null>>;
  cmdOptions: { value: string; label: string; sub?: string; current?: boolean }[];
  cmdSel: number;
  setCmdIdx: React.Dispatch<React.SetStateAction<number>>;
  applyCmdOption: (opt: { value: string; label: string; sub?: string; current?: boolean }) => void;
  previewTargets: string[];
  openAppView: (msg: Msg) => Promise<void>;
  openBrowserUrl: (url: string) => void;
  resolvedTermTheme: ITheme;
  pendingDirect: React.MutableRefObject<Map<string, PendingDirectEntry[]>>;
  remoteAgentList: PeerAgent[];
  setModal: React.Dispatch<React.SetStateAction<AppModal>>;
  agentName: (id: string) => string;
  remoteAgentName: (id: string) => string;
  agentStatus: (id: string) => "busy" | "idle" | "unknown";
  dotStatus: (id: string) => "ok" | "low" | "out" | "unknown";
  dotTitle: (id: string) => string;
  participantsOf: (chat: ChatThread) => string[];
  remoteParticipantsOf: (chat: PeerChat) => string[];
  chatBusyAgents: (chatId: string) => string[];
  partModelEffort: (chat: ChatThread, id: string) => string;
  fmtTok: (n: number) => string;
  patchChat: (chatId: string, patch: Partial<ChatThread>) => void;
  setChatArchived: (chatId: string, archived: boolean) => void;
  deleteChat: (chatId: string) => void;
  interrupt: () => Promise<void>;
  stopSessions: () => Promise<void>;
  send: () => Promise<void>;
  sendRemoteMessage: () => void;
  heldComments: {id:string;text:string}[];
  removeHeldComment: (id:string)=>void;
  sendRemoteFrame: (peerId: string, frame: Record<string, unknown>) => void;
  toggleRemotePeerEnabled: (peerId: string, enabled: boolean) => void;
  reconnectRemotePeer: (peerId: string) => void;
  openDm: (agentId: string) => void;
  switchWorkspace: (ws: string) => void;
  activateChat: (chatId: string) => void;
  respondApproval: (m: Msg, decision: string) => Promise<void>;
  restoreBefore: (m: Msg) => void;
  pickCheckpoint: (m: Msg, x: number, y: number) => void;
  forkThread: (m: Msg) => void;
  respondChanges: (
    m: Msg,
    action: "merge" | "discard" | "diff" | "testlog" | "pr",
    remote?: boolean,
    prPayload?: { title: string; body: string; draft: boolean },
  ) => Promise<string | null>;
  worktreeCardAction: (
    m: Msg, action: "diff" | "testlog" | "pr", peerId: string,
    prPayload?: { title: string; body: string; draft: boolean },
  ) => Promise<string | null>;
  respondPolicy: (m: Msg, action: "run" | "cancel") => void;
  updatePolicyTask: (m: Msg, idx: number, patch: Partial<PolicyTask> | null) => void;
  toggleReaction: (m: Msg, emoji: string) => void;
  insertIntoComposer: (snippet: string) => void;
  insertMentionDirect: (agentId: string) => void;
  cancelQueuedDirect: (key: string, entry: PendingDirectEntry) => void;
  forceSendQueuedDirect: (key: string, entry: PendingDirectEntry) => void;
  startDrag: (kind: "left" | "right" | "term") => (ev: React.MouseEvent) => void;
}

export function ChatPane({
  ui,
  setUi,
  adapters,
  agentList,
  describes,
  displayAvatars,
  avatarFrames,
  resolvedRemoteAvatars,
  busy,
  pendingList,
  isRemoteActive,
  activeRemotePeer,
  activeRemoteRuntime,
  activeRemote,
  activeRemoteWs,
  remoteStates,
  activeRemoteChat,
  activeChat,
  activeMsgs,
  activeRemoteMsgs,
  showDashboard,
  partDragW,
  onPartResizeDown,
  input,
  setInput,
  replyDraft,
  setReplyDraft,
  onDismissAwaitingDecision,
  onDismissRemoteAwaitingDecision,
  composerRef,
  composerAttachments,
  removeComposerAttachment,
  composerDragOver,
  setComposerDragOver,
  composerZoom,
  setComposerZoom,
  attachLocalPaths,
  attachClipboardFiles,
  onComposerPaste,
  displayMsgs,
  activeRemoteWsProject,
  activeWorkspaceProject,
  remoteAgentAdapterInfos,
  winLabel,
  fmtReset,
  mentionCandidates,
  mentionSel,
  setMentionIdx,
  setMentionClosed,
  applyMention,
  cmdList,
  setCmdList,
  cmdListOptions,
  cmdListSel,
  applyCmdList,
  cmdUi,
  setCmdUi,
  cmdOptions,
  cmdSel,
  setCmdIdx,
  applyCmdOption,
  previewTargets,
  openAppView, openBrowserUrl,
  resolvedTermTheme,
  pendingDirect,
  remoteAgentList,
  setModal,
  agentName,
  remoteAgentName,
  agentStatus,
  dotStatus,
  dotTitle,
  participantsOf,
  remoteParticipantsOf,
  chatBusyAgents,
  partModelEffort,
  fmtTok,
  patchChat,
  setChatArchived,
  deleteChat,
  interrupt,
  stopSessions,
  send,
  sendRemoteMessage, heldComments, removeHeldComment,
  sendRemoteFrame,
  toggleRemotePeerEnabled,
  reconnectRemotePeer,
  openDm,
  switchWorkspace,
  activateChat,
  respondApproval,
  respondChanges,
  restoreBefore,
  pickCheckpoint,
  forkThread,
  worktreeCardAction,
  respondPolicy,
  updatePolicyTask,
  toggleReaction,
  insertIntoComposer,
  insertMentionDirect,
  cancelQueuedDirect,
  forceSendQueuedDirect,
  startDrag,
}: ChatPaneProps) {
  const chatId = isRemoteActive ? activeRemoteChat?.id : activeChat?.id;
  const chatKey = chatId ? JSON.stringify([isRemoteActive ? activeRemote?.peerId : null, chatId]) : null;
  const contextPeerId = isRemoteActive ? (activeRemoteRuntime?.status === "online" ? activeRemote?.peerId ?? null : null) : null;
  const contextRoot = isRemoteActive
    ? (activeRemoteRuntime?.status === "online" ? (activeRemoteChat?.cwd || activeRemoteWsProject?.folder || "") : "")
    : (activeChat?.cwd || activeWorkspaceProject?.folder || "");
  const [hashCursor, setHashCursor] = React.useState<number | null>(null);
  const [hashClosed, setHashClosed] = React.useState(false);
  const [hashIdx, setHashIdx] = React.useState(0);
  const [hashState, setHashState] = React.useState<{ key: string; items: string[] }>({ key: "", items: [] });
  const hashRange = !hashClosed && contextRoot && mentionCandidates.length === 0 && cmdList === null && !cmdUi
    ? extractHashContextQuery(input, hashCursor ?? input.length)
    : null;
  const hashQueryKey = hashRange ? JSON.stringify([contextPeerId, contextRoot, hashRange.query]) : "";
  React.useEffect(() => {
    if (!hashRange || !contextRoot) return;
    let live = true;
    const query = hashRange.query;
    const key = hashQueryKey;
    const timer = window.setTimeout(() => {
      void searchProjectFiles(contextPeerId, contextRoot, query).then((items) => {
        if (live) setHashState({ key, items: items.slice(0, 12) });
      }).catch(() => {
        if (live) setHashState({ key, items: [] });
      });
    }, 90);
    return () => { live = false; window.clearTimeout(timer); };
  }, [hashQueryKey, contextPeerId, contextRoot]);
  const hashCandidates = hashRange && hashState.key === hashQueryKey ? hashState.items : [];
  const hashLoading = Boolean(hashRange && hashState.key !== hashQueryKey);
  const hashSel = hashCandidates.length > 0 ? Math.min(hashIdx, hashCandidates.length - 1) : 0;
  const applyHashFile = (path: string) => {
    if (!hashRange) return;
    const next = applyHashContextSelection(input, hashRange, path);
    setInput(next.text);
    setHashCursor(next.cursor);
    setHashClosed(true);
    setHashIdx(0);
    if (!isRemoteActive && activeChat && contextRoot) {
      void attachLocalPaths(activeChat.id, [path], contextRoot, { silentOnError: true });
    }
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.cursor, next.cursor);
    });
  };
  const terminalScope = isRemoteActive && activeRemotePeer ? {
    peerId: activeRemotePeer.id,
    chatId: activeRemote?.chatId,
    projectId: activeRemoteWs?.projectId,
    cwd: activeRemote ? activeRemoteChat?.cwd : activeRemoteWs?.projectId ? activeRemoteWsProject?.folder : activeRemoteRuntime?.hostInfo?.defaultRoot,
  } : activeChat && !showDashboard ? { chatId: activeChat.id, cwd: activeChat.cwd } : null;
  return (
      <main className="center">
        {(() => {
          const hasAnyActiveChat = isRemoteActive ? Boolean(activeRemoteChat) : Boolean(activeChat);
          const remoteOnline = isRemoteActive && activeRemoteRuntime?.status === "online";
          const visibleParticipants = isRemoteActive && activeRemoteChat
            ? remoteParticipantsOf(activeRemoteChat)
            : activeChat ? participantsOf(activeChat).filter((id) => !ui.agentOff?.[id]) : [];
          const isDmChat = Boolean(isRemoteActive ? activeRemoteChat?.dmAgent : activeChat?.dmAgent);
          const isMultiAgent = !isDmChat && visibleParticipants.length >= 2;
          const currentParticipantRoles = isMultiAgent
            ? normalizeParticipantRoles(
                isRemoteActive ? activeRemoteChat?.participantRoles : activeChat?.participantRoles,
                visibleParticipants,
              )
            : {};
          const missingRoleAgents = isMultiAgent ? getMissingRoleAgents(visibleParticipants, currentParticipantRoles) : [];
          const setParticipantRole = (agentId: string, role: ThreadAgentRole | "") => {
            const nextRoles: Record<string, ThreadAgentRole> = { ...currentParticipantRoles };
            if (role) nextRoles[agentId] = role;
            else delete nextRoles[agentId];
            if (isRemoteActive && activeRemote && activeRemoteChat) {
              sendRemoteFrame(activeRemote.peerId, { type: "patch-chat", chatId: activeRemoteChat.id, participantRoles: nextRoles });
            } else if (activeChat) {
              patchChat(activeChat.id, { participantRoles: Object.keys(nextRoles).length > 0 ? nextRoles : undefined });
            }
          };
          const partPanelIsOpen = ui.partPanelOpen !== false;
          const activeBusyAgents = isRemoteActive && activeRemoteChat
            ? activeRemoteChat.busyAgents
            : activeChat ? chatBusyAgents(activeChat.id) : [];
          const hasSessions = isRemoteActive && activeRemoteChat
            ? activeRemoteChat.sessionAgents.length > 0
            : activeChat ? Object.keys(activeChat.sessions).length > 0 : false;
          const remotePartModelEffort = (chat: PeerChat, id: string): string => {
            const ag = remoteAgentList.find((a) => a.id === id);
            const models = ag?.models ?? [];
            const sp = activeRemoteRuntime?.summary?.sessionPrefs?.[`${chat.id}:${id}`];
            const modelId = sp?.model || ag?.model || models.find((m) => m.isDefault)?.id;
            const effModel = models.find((m) => m.id === modelId) ?? models.find((m) => m.isDefault) ?? models[0];
            const effort = sp?.effort || ag?.effort || effModel?.defaultEffort || undefined;
            return [modelId, effort].filter(Boolean).join(" ");
          };
          const activeRemoteAvatars = isRemoteActive
            ? resolvedRemoteAvatars
            : displayAvatars;
          const activeAvatars = activeRemoteAvatars;
          const activeFrames = isRemoteActive ? (activeRemoteRuntime?.avatarFrames ?? {}) : avatarFrames;
          const activeNameOf = isRemoteActive ? remoteAgentName : agentName;
          const onParticipantContextMenu = (e: React.MouseEvent, id: string) => {
            e.preventDefault();
            e.stopPropagation();
            const canMention = !(isRemoteActive && !remoteOnline);
            openContextMenu(e.clientX, e.clientY, [
              ...(canMention
                ? [
                    {
                      id: "part-mention",
                      label: t("@メンションを挿入"),
                      onSelect: () => insertMentionDirect(id),
                    },
                  ]
                : []),
              ...(!isRemoteActive && activeChat
                ? [
                    ...(activeChat.dmAgent !== id
                      ? [
                          {
                            id: "part-open-dm",
                            label: `💬 ${activeNameOf(id)} — ${t("チャットを開く")}`,
                            onSelect: () => openDm(id),
                          },
                        ]
                      : []),
                    ...(!activeChat.dmAgent
                      ? [
                          { type: "separator" as const },
                          {
                            id: "part-model",
                            label: t("モデルを変更"),
                            onSelect: () => {
                              setCmdUi({ cmd: "model", agentId: id });
                              setCmdIdx(0);
                              composerRef.current?.focus();
                            },
                          },
                          {
                            id: "part-effort",
                            label: t("推論レベルを変更"),
                            onSelect: () => {
                              setCmdUi({ cmd: "effort", agentId: id });
                              setCmdIdx(0);
                              composerRef.current?.focus();
                            },
                          },
                          {
                            id: "part-approval",
                            label: t("承認ポリシーを変更"),
                            onSelect: () => {
                              setCmdUi({ cmd: "approval", agentId: id });
                              setCmdIdx(0);
                              composerRef.current?.focus();
                            },
                          },
                          ...(visibleParticipants.length > 1
                            ? [
                                { type: "separator" as const },
                                {
                                  id: "part-remove",
                                  label: t("参加者から外す"),
                                  danger: true,
                                  onSelect: () => {
                                    patchChat(activeChat.id, {
                                      participants: visibleParticipants.filter((p) => p !== id),
                                    });
                                  },
                                },
                              ]
                            : []),
                        ]
                      : []),
                  ]
                : []),
              { type: "separator" },
              {
                id: "part-copy-mention",
                label: `${t("ID をコピー")} (@${id})`,
                onSelect: () => copyTextWithToast(`@${id}`),
              },
            ]);
          };
          return (
            <>
              <header className="chat-head">
                {isRemoteActive && activeRemotePeer ? (
                  <div
                    className="head-titles"
                    onContextMenu={(e) => {
                      if (!activeRemoteChat) return;
                      e.preventDefault();
                      e.stopPropagation();
                      openContextMenu(e.clientX, e.clientY, [
                        {
                          id: "head-rename",
                          label: `✏️ ${t("名前を変更")}`,
                          disabled: !remoteOnline,
                          onSelect: () =>
                            setModal({
                              kind: "renameRemoteChat",
                              peerId: activeRemotePeer.id,
                              chatId: activeRemoteChat.id,
                              currentTitle: activeRemoteChat.title,
                            }),
                        },
                        {
                          id: "head-copy-title",
                          label: t("スレッド名をコピー"),
                          onSelect: () => copyTextWithToast(activeRemoteChat.title),
                        },
                        {
                          id: "head-copy-cwd",
                          label: t("作業フォルダのパスをコピー"),
                          onSelect: () => copyTextWithToast(activeRemoteChat.cwd, t("パスをコピーしました")),
                        },
                        ...(!activeRemoteChat.dmAgent
                          ? [
                              {
                                id: "head-participants",
                                label: `👥 ${t("参加者を変更")}`,
                                disabled: !remoteOnline,
                                onSelect: () =>
                                  setModal({
                                    kind: "remoteParticipants",
                                    peerId: activeRemotePeer.id,
                                    chatId: activeRemoteChat.id,
                                  }),
                              },
                            ]
                          : []),
                        ...(hasSessions
                          ? [
                              { type: "separator" as const },
                              {
                                id: "head-stop-sessions",
                                label: t("セッションを終了"),
                                disabled: !remoteOnline,
                                onSelect: () =>
                                  sendRemoteFrame(activeRemotePeer.id, {
                                    type: "stop-sessions",
                                    chatId: activeRemoteChat.id,
                                  }),
                              },
                            ]
                          : []),
                      ]);
                    }}
                  >
                    <div className="head-title-row">
                      <span className="head-remote-badge">🌐 {activeRemotePeer.label}</span>
                      <div className="head-title" title={activeRemoteChat?.title ?? activeRemote?.chatId ?? ""}>
                        {activeRemoteChat?.title ?? activeRemote?.chatId ?? t("スレッドを選んでください")}
                      </div>
                    </div>
                    {activeRemoteChat && (
                      <div className="head-sub" title={activeRemoteChat.cwd}>{activeRemoteChat.cwd}</div>
                    )}
                  </div>
                ) : activeChat ? (
                  <div
                    className="head-titles"
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openContextMenu(e.clientX, e.clientY, [
                        {
                          id: "head-rename",
                          label: `✏️ ${t("名前を変更")}`,
                          onSelect: () => setModal({ kind: "renameThread", chatId: activeChat.id }),
                        },
                        {
                          id: "head-pin",
                          label: activeChat.pinned ? `📌 ${t("ピン留めを外す")}` : `📌 ${t("ピン留め")}`,
                          onSelect: () => patchChat(activeChat.id, { pinned: !activeChat.pinned }),
                        },
                        ...(!activeChat.dmAgent
                          ? [
                              {
                                id: "head-participants",
                                label: `👥 ${t("参加者を変更")}`,
                                onSelect: () => setModal({ kind: "participants", chatId: activeChat.id }),
                              },
                            ]
                          : []),
                        { type: "separator" },
                        {
                          id: "head-copy-title",
                          label: t("スレッド名をコピー"),
                          onSelect: () => copyTextWithToast(activeChat.title),
                        },
                        {
                          id: "head-open-cwd",
                          label: `📁 ${t("作業フォルダを開く")}`,
                          onSelect: () => openFolderWithToast(activeChat.cwd),
                        },
                        {
                          id: "head-copy-cwd",
                          label: t("作業フォルダのパスをコピー"),
                          onSelect: () => copyTextWithToast(activeChat.cwd, t("パスをコピーしました")),
                        },
                        {
                          id: "head-copy-id",
                          label: t("スレッド ID をコピー"),
                          onSelect: () => copyTextWithToast(activeChat.id),
                        },
                        { type: "separator" },
                        {
                          id: "head-archive",
                          label: `🗄 ${t("アーカイブ")}`,
                          onSelect: () => setChatArchived(activeChat.id, true),
                        },
                        ...(hasSessions
                          ? [
                              {
                                id: "head-stop-sessions",
                                label: t("セッションを終了"),
                                onSelect: () => { void stopSessions(); },
                              },
                            ]
                          : []),
                      ]);
                    }}
                  >
                    <div className="head-title" title={activeChat.title}>{activeChat.title}</div>
                    <div className="head-sub" title={activeChat.cwd}>{activeChat.cwd}</div>
                  </div>
                ) : (
                  <div className="head-titles">
                    <div className="head-title">{showDashboard ? t("ホーム ― ダッシュボード") : t("スレッドを選んでください")}</div>
                  </div>
                )}
                {hasAnyActiveChat && (
                  <>
                    <select
                      className="head-select"
                      value={isRemoteActive && activeRemoteChat ? activeRemoteChat.role : activeChat!.role}
                      disabled={hasSessions || (isRemoteActive && !remoteOnline)}
                      title={t("役割（セッション開始前に選択）")}
                      onChange={(e) => {
                        if (isRemoteActive && activeRemote && activeRemoteChat) {
                          sendRemoteFrame(activeRemote.peerId, { type: "patch-chat", chatId: activeRemoteChat.id, role: e.target.value });
                        } else if (activeChat) {
                          patchChat(activeChat.id, { role: e.target.value });
                        }
                      }}
                    >
                      <option value="edit">{t("実行")}</option>
                      <option value="plan">{t("計画")}</option>
                      <option value="verify">{t("検証")}</option>
                    </select>
                    {activeBusyAgents.length > 0 && (
                      <button
                        type="button"
                        className="head-pill warn"
                        disabled={isRemoteActive && !remoteOnline}
                        onClick={() => {
                          if (isRemoteActive && activeRemote && activeRemoteChat) {
                            sendRemoteFrame(activeRemote.peerId, { type: "interrupt", chatId: activeRemoteChat.id });
                          } else {
                            void interrupt();
                          }
                        }}
                      >
                        <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
                          <rect x="2" y="2" width="8" height="8" rx="1.5" fill="currentColor" />
                        </svg>
                        <span>{t("割り込み")}</span>
                      </button>
                    )}
                    {hasSessions && (
                      <button
                        type="button"
                        className="head-pill"
                        disabled={isRemoteActive && !remoteOnline}
                        onClick={() => {
                          if (isRemoteActive && activeRemote && activeRemoteChat) {
                            sendRemoteFrame(activeRemote.peerId, { type: "stop-sessions", chatId: activeRemoteChat.id });
                          } else {
                            void stopSessions();
                          }
                        }}
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                          <path d="M8 2.2v5.2" />
                          <path d="M4.6 4.4a5 5 0 1 0 6.8 0" />
                        </svg>
                        <span>{t("セッション終了")}</span>
                      </button>
                    )}
                  </>
                )}
                {hasAnyActiveChat && ui.partPanel !== false && (
                  <button
                    type="button"
                    className={`head-icon-btn head-part-btn${partPanelIsOpen ? " on" : ""}`}
                    title={partPanelIsOpen ? t("参加者パネルを閉じる") : t("参加者パネルを開く")}
                    aria-label={partPanelIsOpen ? t("参加者パネルを閉じる") : t("参加者パネルを開く")}
                    aria-expanded={partPanelIsOpen}
                    onClick={() => setUi((prev) => ({ ...prev, partPanelOpen: (prev.partPanelOpen ?? true) === false }))}
                  >
                    {!partPanelIsOpen && activeBusyAgents.length > 0 && <span className="part-busy-dot" aria-hidden="true" />}
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                      <circle cx="9" cy="7" r="3.5" />
                      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                      <path d="M16 3.13a3.5 3.5 0 0 1 0 6.74" />
                    </svg>
                    <span className="head-count">{visibleParticipants.length}</span>
                  </button>
                )}
                {hasAnyActiveChat && <span className="head-sep" aria-hidden="true" />}
                <div className="pane-toggles" role="group" aria-label={t("ペイン表示切替")}>
                  <button
                    type="button"
                    className={`pane-btn${ui.leftOpen ? " on" : ""}`}
                    title={ui.leftOpen ? t("左ペインを閉じる") : t("左ペインを開く")}
                    aria-label={ui.leftOpen ? t("左ペインを閉じる") : t("左ペインを開く")}
                    aria-pressed={ui.leftOpen}
                    onClick={() => setUi((prev) => ({ ...prev, leftOpen: !prev.leftOpen }))}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      {ui.leftOpen && <path d="M3.7 2h2.05v12H3.7A2.2 2.2 0 0 1 1.5 11.8V4.2A2.2 2.2 0 0 1 3.7 2Z" fill="currentColor" />}
                      <rect x="1.5" y="2" width="13" height="12" rx="2.2" stroke="currentColor" strokeWidth="1.35" />
                      <path d="M5.75 2v12" stroke="currentColor" strokeWidth="1.3" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className={`pane-btn${ui.termOpen ? " on" : ""}`}
                    title={!terminalScope ? t("スレッドを開くとターミナルを使えます") : ui.termOpen ? t("ターミナルを閉じる") : t("ターミナルを開く")}
                    disabled={!terminalScope}
                    aria-label={ui.termOpen ? t("ターミナルを閉じる") : t("ターミナルを開く")}
                    aria-pressed={ui.termOpen}
                    onClick={() => setUi((prev) => ({ ...prev, termOpen: !prev.termOpen }))}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      {ui.termOpen && <path d="M1.5 10h13v1.8a2.2 2.2 0 0 1-2.2 2.2H3.7a2.2 2.2 0 0 1-2.2-2.2V10Z" fill="currentColor" />}
                      <rect x="1.5" y="2" width="13" height="12" rx="2.2" stroke="currentColor" strokeWidth="1.35" />
                      <path d="M1.5 10h13" stroke="currentColor" strokeWidth="1.3" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className={`pane-btn${ui.rightOpen ? " on" : ""}`}
                    title={ui.rightOpen ? t("右ペインを閉じる") : t("右ペインを開く")}
                    aria-label={ui.rightOpen ? t("右ペインを閉じる") : t("右ペインを開く")}
                    aria-pressed={ui.rightOpen}
                    onClick={() => setUi((prev) => ({ ...prev, rightOpen: !prev.rightOpen, rightExpanded: false }))}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      {ui.rightOpen && <path d="M10.25 2h2.05a2.2 2.2 0 0 1 2.2 2.2v7.6a2.2 2.2 0 0 1-2.2 2.2h-2.05V2Z" fill="currentColor" />}
                      <rect x="1.5" y="2" width="13" height="12" rx="2.2" stroke="currentColor" strokeWidth="1.35" />
                      <path d="M10.25 2v12" stroke="currentColor" strokeWidth="1.3" />
                    </svg>
                  </button>
                </div>
              </header>

              {isRemoteActive && activeRemotePeer && !remoteOnline && (
                <div className={`remote-banner${activeRemoteRuntime?.status === "auth-error" ? " err" : ""}`}>
                  <span>
                    {activeRemoteRuntime?.status === "auth-error"
                      ? `${activeRemotePeer.label} ${t("の認証に失敗しました（再ペアリングまたは再接続してください）")}`
                      : `${activeRemotePeer.label} ${t("はオフラインです（読み取り専用）")}`}
                    {activeRemoteRuntime?.error ? ` — ${activeRemoteRuntime.error}` : ""}
                  </span>
                  <button
                    type="button"
                    className="mini on"
                    onClick={() => {
                      if (!activeRemotePeer.enabled) toggleRemotePeerEnabled(activeRemotePeer.id, true);
                      else reconnectRemotePeer(activeRemotePeer.id);
                    }}
                  >
                    {t("再接続")}
                  </button>
                </div>
              )}

              {hasAnyActiveChat && !(isRemoteActive ? activeRemoteChat?.dmAgent : activeChat?.dmAgent) && ui.partPanel === false && (
                <div className="participants-bar">
                  <span>{t("参加者：")}</span>
                  {visibleParticipants.map((id) => (
                    <span
                      key={id}
                      className="participant-chip"
                      onContextMenu={(e) => onParticipantContextMenu(e, id)}
                    >
                      <span className="thread-dot" style={{ background: AGENT_COLORS[id] ?? "#666" }} />
                      {activeNameOf(id)}
                      {isMultiAgent && (
                        <span className={`participant-role-tag${currentParticipantRoles[id] ? "" : " unset"}`}>
                          {currentParticipantRoles[id] ?? t("Role未決定")}
                        </span>
                      )}
                    </span>
                  ))}
                  {isMultiAgent && missingRoleAgents.length > 0 && (
                    <span className="participant-role-warn">{t("Role未決定（決定するまで開発に着手しません）")}</span>
                  )}
                  {isRemoteActive && activeRemote && activeRemoteChat ? (
                    <button className="mini" disabled={!remoteOnline} onClick={() => setModal({ kind: "remoteParticipants", peerId: activeRemote.peerId, chatId: activeRemoteChat.id })}>{t("変更")}</button>
                  ) : activeChat && (
                    <button className="mini" onClick={() => setModal({ kind: "participants", chatId: activeChat.id })}>{t("変更")}</button>
                  )}
                </div>
              )}
              {hasAnyActiveChat && ui.partPanel !== false && partPanelIsOpen && (
                <div className="participants-panel" style={{ width: partDragW ?? ui.partPanelW ?? 236, "--avatar-size": `${Math.round((ui.iconSize == null ? 40 : Math.max(32, ui.iconSize)) * 0.85)}px` } as React.CSSProperties}>
                  <div className="part-resize" onPointerDown={onPartResizeDown} title={t("ドラッグで幅を変更")} />
                  <div className="part-head">
                    <span className="part-head-title">{t("参加者")} ({visibleParticipants.length})</span>
                    <button
                      type="button"
                      className="mini part-close"
                      title={t("参加者パネルを閉じる")}
                      aria-label={t("参加者パネルを閉じる")}
                      onClick={() => setUi((prev) => ({ ...prev, partPanelOpen: false }))}
                    >✕</button>
                  </div>
                  {isMultiAgent && missingRoleAgents.length > 0 && (
                    <div className="part-role-banner" role="status">
                      {t("Role 未決定あり（全員決定するまで開発に着手しません）")}
                    </div>
                  )}
                  {visibleParticipants.map((id) => {
                    const me = isRemoteActive && activeRemoteChat
                      ? remotePartModelEffort(activeRemoteChat, id)
                      : activeChat ? partModelEffort(activeChat, id) : "";
                    const st = isRemoteActive && activeRemoteChat
                      ? (activeRemoteChat.busyAgents.includes(id) ? "busy" : remoteAgentList.find((a) => a.id === id)?.off ? "unknown" : "idle")
                      : agentStatus(id);
                    const chatKeyId = isRemoteActive && activeRemoteChat ? activeRemoteChat.id : activeChat!.id;
                    const ut = isRemoteActive
                      ? activeRemoteRuntime?.summary?.usageTotals?.[`${chatKeyId}:${id}`]
                      : ui.usageTotals?.[`${chatKeyId}:${id}`];
                    const total = ut ? ut.in + ut.cache + ut.out : 0;
                    const quota = isRemoteActive
                      ? (activeRemoteRuntime?.summary?.rateLimits?.[`${chatKeyId}:${id}`] ?? remoteAgentList.find((a) => a.id === id)?.rateLimits ?? undefined)
                      : ui.rateLimits?.[`${chatKeyId}:${id}`];
                    const primary = quota?.windows[0];
                    const quotaTitle = quota ? quota.windows.map((w) => `${winLabel(w.key)}: ${tf("残り {pct}%", { pct: Math.round(w.remaining * 100) })}${w.resetsAt ? tf("（{time} リセット）", { time: fmtReset(w.resetsAt) }) : ""}`).join(" / ") : "";
                    const tokTitle = ut && total > 0 ? tf("計 {total}（入力 {in}・キャッシュ {cache}・出力 {out}）", { total: total.toLocaleString(), in: ut.in.toLocaleString(), cache: ut.cache.toLocaleString(), out: ut.out.toLocaleString() }) : "";
                    return (
                      <div key={id} className={`part-row ${st}`} onContextMenu={(e) => onParticipantContextMenu(e, id)}>
                        <span className="part-ava" style={{ "--glow": AGENT_COLORS[id] ?? "#7dd3fc" } as React.CSSProperties}>
                          <AgentAvatar id={id} label={activeNameOf(id)} avatars={activeAvatars} frames={activeFrames} />
                        </span>
                        <div className="part-texts">
                          <div className="part-name">{activeNameOf(id)}</div>
                          {isMultiAgent && (
                            <select
                              className={`part-role-select${currentParticipantRoles[id] ? "" : " unset"}`}
                              aria-label={`${activeNameOf(id)} Role`}
                              disabled={isRemoteActive && !remoteOnline}
                              value={currentParticipantRoles[id] ?? ""}
                              onChange={(e) => setParticipantRole(id, parseThreadAgentRole(e.target.value) ?? "")}
                            >
                              <option value="">{t("Role未決定")}</option>
                              {THREAD_AGENT_ROLES.map((r) => (
                                <option key={r} value={r}>{r}</option>
                              ))}
                            </select>
                          )}
                          {me && <div className="part-model">{me}</div>}
                          {primary ? (
                            <div className={`part-model part-quota ${primary.remaining < 0.2 ? "low" : primary.remaining < 0.4 ? "mid" : ""}`} title={[quotaTitle, tokTitle].filter(Boolean).join(" / ")}>{tf("残り {pct}%", { pct: Math.round(primary.remaining * 100) })}</div>
                          ) : (
                            ut && total > 0 && <div className="part-model" title={tokTitle}>{fmtTok(total)} tok</div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {isRemoteActive && activeRemote && activeRemoteChat && !activeRemoteChat.dmAgent && (
                    <button className="mini part-edit" disabled={!remoteOnline} onClick={() => setModal({ kind: "remoteParticipants", peerId: activeRemote.peerId, chatId: activeRemoteChat.id })}>{t("参加者を変更")}</button>
                  )}
                  {!isRemoteActive && activeChat && !activeChat.dmAgent && (
                    <button className="mini part-edit" onClick={() => setModal({ kind: "participants", chatId: activeChat.id })}>{t("参加者を変更")}</button>
                  )}
                </div>
              )}
            </>
          );
        })()}
        <ChatMessageList key={chatKey} messages={chatKey ? displayMsgs : null} dashboard={showDashboard}
          terminalHeight={ui.termOpen ? ui.termH : 0}>
          {showDashboard && (
            <Dashboard ui={ui} adapters={agentList} describes={describes} agentName={agentName} agentStatus={agentStatus} dotStatus={dotStatus} dotTitle={dotTitle} avatars={displayAvatars} avatarFrames={avatarFrames} pending={pendingList} busy={busy}
              onOpenDm={openDm} onSwitchWs={switchWorkspace} onOpenChat={activateChat}
              onNewThread={() => setModal({ kind: "newThread" })}
              onAddProject={() => setModal({ kind: "project" })}
              onHireAgent={() => setModal({ kind: "hireAgent" })}
              onOpenFolder={openFolderWithToast}
              onCopyText={copyTextWithToast}
              onOpenAgentSettings={() => setModal({ kind: "settings", section: "agents" })}
              onArchiveProject={(pid) => setUi((prev) => ({ ...prev, projects: prev.projects.map((p) => (p.id === pid ? { ...p, archived: true } : p)) }))}
              onPinThread={(cid, pinned) => patchChat(cid, { pinned })}
              onRenameThread={(cid) => setModal({ kind: "renameThread", chatId: cid })}
              onArchiveThread={setChatArchived}
              onDeleteThread={async (chat) => {
                const ok = await confirm({
                  title: t("スレッドを削除"),
                  message: `「${chat.title}」${t("を削除しますか？（参加エージェントのセッションも終了します）")}`,
                  confirmLabel: t("削除する"),
                  cancelLabel: t("キャンセル"),
                  danger: true,
                });
                if (ok) deleteChat(chat.id);
              }} />
          )}
          {!showDashboard && !activeChat && !(isRemoteActive && activeRemoteChat) && (
            <div className="welcome">
              <div className="welcome-logo">A</div>
              <h1>{isRemoteActive && activeRemotePeer ? `${activeRemotePeer.label}${activeRemoteWsProject ? ` / ${activeRemoteWsProject.name}` : ""}` : "AURQIS"}</h1>
              <p>{t("左の一覧からスレッドを開くか、タブバーの＋で新規スレッドを作成してください。スレッドへの送信は既定で全エージェント宛、@名前で宛先を指定できます。")}</p>
            </div>
          )}
          {(activeChat || (isRemoteActive && activeRemoteChat)) && displayMsgs.length === 0 && (
            <div className="welcome"><p>{t("最初のメッセージを送ると、エージェントのセッションが始まります。")}</p></div>
          )}
          {isRemoteActive && activeRemote && activeRemoteChat
            ? activeRemoteMsgs.map((m) => (
                <MsgRow openBrowserUrl={openBrowserUrl}
                  key={JSON.stringify([activeRemote.peerId, activeRemote.chatId, m.id])}
                  m={m}
                  changesDisabled={activeRemoteRuntime?.status !== "online"}
                  peerId={activeRemote.peerId}
                  baseDir={activeRemoteChat.cwd || activeRemoteWsProject?.folder || undefined}
                  remoteMode
                  agentName={remoteAgentName}
                  defaultPrTitle={activeRemoteChat.title}
                  onApproval={(msg, decision) => {
                    if (msg.approval) {
                      sendRemoteFrame(activeRemote.peerId, {
                        type: "approval",
                        chatId: activeRemoteChat.id,
                        approvalId: msg.approval.approvalId,
                        decision,
                      });
                    }
                  }}
                  onChanges={async (msg, action, prPayload) => {
                    if (activeRemoteRuntime?.status !== "online") return t("リモートマシンがオフラインです");
                    if (action === "pr" || action === "diff" || action === "testlog") {
                      return worktreeCardAction(msg, action, activeRemote.peerId, prPayload);
                    }
                    if (action === "merge" || action === "discard") {
                      const peerId = activeRemote.peerId;
                      const chatId = activeRemoteChat.id;
                      const msgId = msg.id;
                      if (action === "discard") {
                        const ok = await confirm({
                          title: t("変更を破棄"),
                          message: t("この変更を破棄しますか？（worktree ごと削除され、元に戻せません）"),
                          confirmLabel: t("破棄する"),
                          cancelLabel: t("キャンセル"),
                          danger: true,
                        });
                        if (!ok) return;
                      }
                      sendRemoteFrame(peerId, {
                        type: "changes",
                        chatId,
                        msgId,
                        action,
                      });
                    }
                  }}
                  avatars={resolvedRemoteAvatars}
                  frames={activeRemoteRuntime?.avatarFrames ?? {}}
                  adapters={remoteAgentAdapterInfos}
                  runs={activeRemoteRuntime?.summary?.runs as Record<string, ThreadRun> | undefined}
                  onPolicy={(msg, action) => {
                    sendRemoteFrame(activeRemote.peerId, {
                      type: "policy",
                      chatId: activeRemoteChat.id,
                      msgId: msg.id,
                      action,
                    });
                  }}
                  onPolicyTask={(msg, idx, patch) => {
                    sendRemoteFrame(activeRemote.peerId, {
                      type: "policy-task",
                      chatId: activeRemoteChat.id,
                      msgId: msg.id,
                      idx,
                      patch,
                    });
                  }}
                  onReply={(msg) => setReplyDraft(msg)}
                  onReact={(msg, emoji) => {
                    sendRemoteFrame(activeRemote.peerId, {
                      type: "react",
                      chatId: activeRemoteChat.id,
                      msgId: msg.id,
                      emoji,
                    });
                  }}
                  onInsertToComposer={activeRemoteRuntime?.status === "online" ? insertIntoComposer : undefined}
                />
              ))
            : activeMsgs.map((m) => <MsgRow openAppView={openAppView} openBrowserUrl={openBrowserUrl} key={m.id} m={m} agentName={agentName} defaultPrTitle={activeChat?.title} baseDir={activeChat?.cwd || activeWorkspaceProject?.folder || undefined} onApproval={respondApproval} onChanges={(msg, action, prPayload) => respondChanges(msg, action, false, prPayload)} avatars={displayAvatars} frames={avatarFrames} adapters={adapters} runs={ui.runs} onPolicy={respondPolicy} onPolicyTask={updatePolicyTask} onReply={(msg) => setReplyDraft(msg)} onReact={toggleReaction} onRestoreBefore={restoreBefore} onPickCheckpoint={pickCheckpoint} onFork={forkThread} onInsertToComposer={insertIntoComposer} userName={userDisplayName(ui)} />)
          }
          {isRemoteActive && activeRemoteChat
            ? activeRemoteChat.busyAgents.map((a) => (
                <div key={a} className="typing"><AgentAvatar id={a} label={remoteAgentName(a)} avatars={resolvedRemoteAvatars} frames={activeRemoteRuntime?.avatarFrames ?? {}} /><span className="typing-dots">{tf("{name} が入力中…", { name: remoteAgentName(a) })}</span></div>
              ))
            : activeChat && chatBusyAgents(activeChat.id).map((a) => (
                <div key={a} className="typing"><AgentAvatar id={a} label={agentName(a)} avatars={displayAvatars} frames={avatarFrames} /><span className="typing-dots">{tf("{name} が入力中…", { name: agentName(a) })}</span></div>
              ))
          }
        </ChatMessageList>

        {(activeChat || (isRemoteActive && activeRemoteChat)) && (() => {
          const curChatId = isRemoteActive ? activeRemoteChat!.id : activeChat!.id;
          const curDmAgent = isRemoteActive ? activeRemoteChat!.dmAgent : activeChat!.dmAgent;
          const curNameOf = isRemoteActive ? remoteAgentName : agentName;
          const queuedDirect: { key: string; agentId: string; entry: PendingDirectEntry }[] = [];
          if (!isRemoteActive && activeChat) {
            for (const [k, entries] of pendingDirect.current) {
              if (extractChatIdFromBusyKey(k) !== activeChat.id) continue;
              const sep = k.lastIndexOf(":");
              const qAgent = sep >= 0 ? k.slice(sep + 1) : "";
              for (const entry of entries) queuedDirect.push({ key: k, agentId: qAgent, entry });
            }
            queuedDirect.sort((x, y) => x.entry.at - y.entry.at);
          }

          const remoteOffline = isRemoteActive && activeRemoteRuntime?.status !== "online";
          const allTargetsBusy = isRemoteActive && activeRemoteChat
            ? previewTargets.length > 0 && previewTargets.every((a) => activeRemoteChat.busyAgents.includes(a))
            : activeChat ? previewTargets.every((a) => busy[busyKey(activeChat.id, a)]) : false;
          const doSend = () => {
            if (isRemoteActive) sendRemoteMessage();
            else void send();
          };
          return (
          <div className="composer-wrap">
            {!isRemoteActive && cmdList !== null && activeChat && (
              <div className="mention-popup cmd-popup">
                <div className="cmd-head">{t("コマンド")}</div>
                {cmdListOptions.map((c, i) => (
                  <button key={c.name} className={i === cmdListSel ? "sel" : ""}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setCmdIdx(i)}
                    onClick={() => applyCmdList(c.name)}>
                    <span className="cmd-name">/{c.name}</span><span className="small" style={{ opacity: 0.75 }}>{c.desc}</span>
                  </button>
                ))}
                {cmdListOptions.length === 0 && <div className="cmd-empty dim small">{t("一致するコマンドはありません（/model・/effort・/approval）")}</div>}
              </div>
            )}
            {!isRemoteActive && cmdUi && activeChat && (
              <div className="mention-popup cmd-popup">
                <div className="cmd-head">/{cmdUi.cmd}{cmdUi.agentId ? ` — ${agentName(cmdUi.agentId)}` : ` — ${t("エージェントを選択")}`}</div>
                {cmdOptions.map((o, i) => (
                  <button key={o.value} className={i === cmdSel ? "sel" : ""}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setCmdIdx(i)}
                    onClick={() => applyCmdOption(o)}>
                    <span>{o.label}{o.current ? " ✓" : ""}</span>
                    {o.sub && <span className="dim small">{o.sub}</span>}
                  </button>
                ))}
                {cmdOptions.length === 0 && (
                  <div className="cmd-empty dim small">{cmdUi.cmd === "model" ? t("このアダプターはモデル一覧を申告していません") : cmdUi.cmd === "effort" ? t("このモデルは推論レベルの指定に対応していません") : t("対象のエージェントがいません")}</div>
                )}
              </div>
            )}
            {mentionCandidates.length > 0 && (
              <div className="mention-popup">
                {mentionCandidates.map((a, i) => (
                  <button key={a.id} className={i === mentionSel ? "sel" : ""}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setMentionIdx(i)}
                    onClick={() => applyMention(a.id)}>
                    <span className="thread-dot" style={{ background: AGENT_COLORS[a.id] ?? "#666" }} />@{a.id}（{curNameOf(a.id)}）
                  </button>
                ))}
              </div>
            )}
            {hashRange && (
              <div className="mention-popup cmd-popup">
                <div className="cmd-head">{t("ファイル参照")} #{hashRange.query}</div>
                {hashCandidates.map((path, i) => {
                  const name = path.split("/").pop() || path;
                  const badge = fileBadgeOf(name);
                  return (
                    <button key={path} className={i === hashSel ? "sel" : ""}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setHashIdx(i)}
                      onClick={() => applyHashFile(path)}>
                      <span className={`catt-badge tone-${badge.tone}`}>{badge.code}</span>
                      <span>{path}</span>
                    </button>
                  );
                })}
                {hashLoading && <div className="cmd-empty dim small">{t("読み込み中…")}</div>}
                {!hashLoading && hashCandidates.length === 0 && (
                  <div className="cmd-empty dim small">{t("一致するファイルがありません")}</div>
                )}
              </div>
            )}
            {(() => {
              const awaiting = isRemoteActive ? activeRemoteChat?.awaitingDecision : activeChat?.awaitingDecision;
              if (!awaiting || !curChatId) return null;
              const canDismiss = isRemoteActive
                ? Boolean(activeRemote && activeRemoteRuntime?.status === "online" && onDismissRemoteAwaitingDecision)
                : true;
              return (
                <div className="decision-banner" role="status">
                  <div className="decision-banner-main">
                    <span className="decision-banner-badge">{t("要決定")}</span>
                    <span className="decision-banner-text">
                      {t("オーナーの判断待ち")}（{curNameOf(awaiting.byAgentId)}）：{awaiting.summary}
                    </span>
                    <span className="decision-banner-hint dim small">{t("次の返信が確定事項（Decision Log）に記録されます")}</span>
                  </div>
                  {canDismiss && (
                    <button
                      className="mini"
                      title={t("決定待ち表示を解除")}
                      onClick={() => {
                        if (isRemoteActive && activeRemote) {
                          onDismissRemoteAwaitingDecision?.(activeRemote.peerId, curChatId);
                        } else {
                          onDismissAwaitingDecision(curChatId);
                        }
                      }}
                    >✕</button>
                  )}
                </div>
              );
            })()}
            {replyDraft && replyDraft.chatId === curChatId && (
              <div className="reply-bar">
                <span className="reply-bar-text">↩ {tf("{name} への返信：", { name: replyDraft.agentId ? curNameOf(replyDraft.agentId) : t("自分") })}{replyDraft.text.slice(0, 60)}</span>
                <button className="mini" onClick={() => setReplyDraft(null)}>✕</button>
              </div>
            )}
            {!isRemoteActive && activeChat && queuedDirect.length > 0 && (
              <div className="queue-stack">
                {queuedDirect.map(({ key, agentId, entry }) => (
                  <div className="queue-row" key={`${key}:${entry.at}:${entry.id ?? ""}`}>
                    <span className="queue-badge">{t("送信待ち")}</span>
                    <span className="queue-target">{agentName(agentId)}</span>
                    <span className="queue-text">{entry.text.slice(0, 80)}</span>
                    <span className="queue-age dim small">{new Date(entry.at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}</span>
                    <button className="mini" onClick={() => forceSendQueuedDirect(key, entry)}>{t("今すぐ送信")}</button>
                    <button className="mini" onClick={() => cancelQueuedDirect(key, entry)}>✕</button>
                  </div>
                ))}
              </div>
            )}

            <div className="target-preview">
              {t("送信先：")}{curDmAgent ? curNameOf(curDmAgent) : previewTargets.length ? previewTargets.map((a) => curNameOf(a)).join(currentLang() === "en" ? ", " : "、") : t("全員")}
              {!curDmAgent && previewTargets.length === 0 && t("（全員）")}
            </div>
            <div
              className={`composer-box${composerDragOver && !isRemoteActive && activeChat ? " drag-over" : ""}${composerAttachments.length > 0 ? " has-attachments" : ""}`}
              onDragOver={(e) => {
                if (isRemoteActive || !activeChat) return;
                if (e.dataTransfer?.types?.some((tp) => tp === "Files" || tp === "text/uri-list")) {
                  e.preventDefault();
                  setComposerDragOver(true);
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setComposerDragOver(false);
                }
              }}
              onDrop={(e) => {
                if (isRemoteActive || !activeChat) return;
                const dt = e.dataTransfer;
                if (!dt) return;
                const hasFiles = dt.files && dt.files.length > 0;
                const uriList = dt.getData("text/uri-list") ?? "";
                const plain = dt.getData("text/plain") ?? "";
                const uriCands = extractPastedFileCandidates("", uriList);
                const plainCands = !uriCands ? extractPastedFileCandidates(plain) : null;
                if (!hasFiles && !uriCands && !plainCands) return;
                e.preventDefault();
                e.stopPropagation();
                setComposerDragOver(false);
                const targetChat = activeChat;
                if (uriCands) {
                  void attachLocalPaths(targetChat.id, uriCands, targetChat.cwd);
                } else if (hasFiles) {
                  void attachClipboardFiles(targetChat.id, Array.from(dt.files));
                } else if (plainCands) {
                  void attachLocalPaths(targetChat.id, plainCands, targetChat.cwd);
                }
              }}
            >
              {composerAttachments.length > 0 && activeChat && (
                <div className="composer-attach-bar" role="list" aria-label={t("添付ファイル")}>
                  {composerAttachments.map((att) =>
                    att.kind === "image" ? (
                      <div
                        key={att.key}
                        className="catt-thumb-wrap"
                        role="listitem"
                        title={`${att.name}\n${att.path}`}
                        onClick={() => setComposerZoom({ src: att.dataUrl, name: att.name })}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openContextMenu(e.clientX, e.clientY, [
                            { id: "catt-zoom", label: `🔍 ${t("拡大表示")}`, onSelect: () => setComposerZoom({ src: att.dataUrl, name: att.name }) },
                            { id: "catt-copy-img", label: t("画像をコピー"), onSelect: () => copyImageWithToast(att.dataUrl) },
                            { id: "catt-copy-path", label: t("パスをコピー"), onSelect: () => copyTextWithToast(att.path, t("パスをコピーしました")) },
                            { type: "separator" },
                            { id: "catt-remove", label: t("添付を解除"), danger: true, onSelect: () => removeComposerAttachment(activeChat.id, att.key) },
                          ]);
                        }}
                      >
                        <img className="catt-thumb" src={att.dataUrl} alt={att.name} />
                        <button
                          type="button"
                          className="catt-remove"
                          title={t("添付を解除")}
                          aria-label={t("添付を解除")}
                          onClick={(e) => {
                            e.stopPropagation();
                            removeComposerAttachment(activeChat.id, att.key);
                          }}
                        >
                          ×
                        </button>
                      </div>
                    ) : (
                      <div
                        key={att.key}
                        className="catt-file"
                        role="listitem"
                        title={att.path}
                        onClick={() => openLocalPathWithToast(att.path, activeChat.cwd)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openContextMenu(e.clientX, e.clientY, [
                            ...buildLinkContextMenuItems(att.path, { baseDir: activeChat.cwd }),
                            { type: "separator" },
                            { id: "catt-remove", label: t("添付を解除"), danger: true, onSelect: () => removeComposerAttachment(activeChat.id, att.key) },
                          ]);
                        }}
                      >
                        <span className={`catt-badge tone-${fileBadgeOf(att.name, att.isDir).tone}`}>
                          {fileBadgeOf(att.name, att.isDir).code}
                        </span>
                        <span className="catt-name">{att.name}</span>
                        <button
                          type="button"
                          className="catt-remove"
                          title={t("添付を解除")}
                          aria-label={t("添付を解除")}
                          onClick={(e) => {
                            e.stopPropagation();
                            removeComposerAttachment(activeChat.id, att.key);
                          }}
                        >
                          ×
                        </button>
                      </div>
                    ),
                  )}
                </div>
              )}
              {heldComments.length>0 && <details className="review-held"><summary>{heldComments.length} {t("件の保留コメント")}</summary>
                <ul>{heldComments.map(note=><li key={note.id}><span>{note.text}</span>
                  <button type="button" aria-label={t("コメントを取り除く")} onClick={()=>removeHeldComment(note.id)}>×</button></li>)}</ul>
              </details>}
              <div className="composer pill">
                {!isRemoteActive && activeChat && (
                  <button className="pill-add" title={t("ファイルや画像を添付")} onClick={() => {
                    const targetChat = activeChat;
                    void invoke<string | null>("pick_file").then((picked) => {
                      if (picked) {
                        void attachLocalPaths(targetChat.id, [picked], targetChat.cwd);
                      }
                    }).catch(() => undefined);
                  }}>＋</button>
                )}
                {IS_WINDOWS && !remoteOffline && <button type="button" className="pill-add pill-mic" title={t("音声入力（Windows の音声入力を開きます）")} aria-label={t("音声入力")} onClick={() => {
                  composerRef.current?.focus();
                  invoke("start_dictation").catch(() => showToast(t("音声入力を開けませんでした。Win+H を押してください。"), "error"));
                }}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" /></svg>
                </button>}
                <textarea ref={composerRef} value={input} rows={1} disabled={remoteOffline} placeholder={remoteOffline ? `${activeRemotePeer?.label ?? ""} ${t("はオフラインです（読み取り専用）")}` : t("メッセージを送信（@で宛先指定、#でファイル参照、無指定は全員へ）")}
                  onPaste={onComposerPaste}
                  onClick={(e) => setHashCursor(e.currentTarget.selectionStart)}
                  onKeyUp={(e) => setHashCursor(e.currentTarget.selectionStart)}
                  onChange={(e) => {
                    const v = e.target.value;
                    setInput(v); setMentionIdx(0); setMentionClosed(false);
                    setHashCursor(e.target.selectionStart); setHashIdx(0); setHashClosed(false);
                    if (!isRemoteActive && activeChat) {
                      const cm = /^\/(model|effort|approval|reset)\s*$/.exec(v.trim());
                      if (cm) { setCmdUi({ cmd: cm[1] as "model" | "effort" | "approval" | "reset", agentId: activeChat.dmAgent }); setCmdIdx(0); setCmdList(null); }
                      else if (/^\/[a-z]*$/.test(v.trim())) { setCmdList(v.trim().slice(1)); setCmdIdx(0); setCmdUi(null); }
                      else if (!v.trimStart().startsWith("/")) { setCmdUi(null); setCmdList(null); }
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    if (!isRemoteActive && cmdList !== null) {
                      if (cmdListOptions.length > 0) {
                        if (e.key === "ArrowDown") { e.preventDefault(); setCmdIdx((cmdListSel + 1) % cmdListOptions.length); return; }
                        if (e.key === "ArrowUp") { e.preventDefault(); setCmdIdx((cmdListSel - 1 + cmdListOptions.length) % cmdListOptions.length); return; }
                        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") { e.preventDefault(); applyCmdList(cmdListOptions[cmdListSel].name); return; }
                      }
                      if (e.key === "Escape") { e.preventDefault(); setCmdList(null); return; }
                    }
                    if (!isRemoteActive && cmdUi) {
                      if (cmdOptions.length > 0) {
                        if (e.key === "ArrowDown") { e.preventDefault(); setCmdIdx((cmdSel + 1) % cmdOptions.length); return; }
                        if (e.key === "ArrowUp") { e.preventDefault(); setCmdIdx((cmdSel - 1 + cmdOptions.length) % cmdOptions.length); return; }
                        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") { e.preventDefault(); applyCmdOption(cmdOptions[cmdSel]); return; }
                      }
                      if (e.key === "Escape") { e.preventDefault(); setCmdUi(null); return; }
                    }
                    if (mentionCandidates.length > 0) {
                      if (e.key === "ArrowDown") { e.preventDefault(); setMentionIdx((mentionSel + 1) % mentionCandidates.length); return; }
                      if (e.key === "ArrowUp") { e.preventDefault(); setMentionIdx((mentionSel - 1 + mentionCandidates.length) % mentionCandidates.length); return; }
                      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") { e.preventDefault(); applyMention(mentionCandidates[mentionSel].id); return; }
                      if (e.key === "Escape") { e.preventDefault(); setMentionClosed(true); return; }
                    }
                    if (hashRange) {
                      if (hashCandidates.length > 0) {
                        if (e.key === "ArrowDown") { e.preventDefault(); setHashIdx((hashSel + 1) % hashCandidates.length); return; }
                        if (e.key === "ArrowUp") { e.preventDefault(); setHashIdx((hashSel - 1 + hashCandidates.length) % hashCandidates.length); return; }
                        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") { e.preventDefault(); applyHashFile(hashCandidates[hashSel]); return; }
                      }
                      if (e.key === "Escape") { e.preventDefault(); setHashClosed(true); return; }
                    }
                    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); doSend(); }
                  }} />
                <button className="pill-send" title={t("送信")} disabled={remoteOffline || (!input.trim() && composerAttachments.length === 0 && !heldComments.length) || allTargetsBusy} onClick={doSend}>↑</button>
              </div>
            </div>
            {composerZoom && (
              <div className="attach-zoom" onClick={(e) => { e.stopPropagation(); setComposerZoom(null); }}>
                <img src={composerZoom.src} alt={composerZoom.name} />
              </div>
            )}
          </div>
          );
        })()}

        <TerminalArea scope={terminalScope} open={ui.termOpen && !(ui.rightOpen && ui.rightExpanded)} height={ui.termH} theme={resolvedTermTheme}
          chats={ui.chats} peers={ui.remotePeers} remoteStates={remoteStates} onInsert={insertIntoComposer}
          onResize={startDrag("term")} onOpenLink={openBrowserUrl} onClose={() => setUi(prev => ({ ...prev, termOpen: false }))} />
      </main>
  );
}
