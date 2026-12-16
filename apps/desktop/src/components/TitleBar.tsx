import React from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import iconUrl from "../assets/icon.png";
import { t } from "../i18n";
import { openContextMenu, type ContextMenuItem } from "../context-menu";
import { closeOtherTabIds, closeRightTabIds } from "../tab-actions";
import type {
  PeerProject,
  RemotePeerConfig,
  RemotePeerRuntime,
  RemoteTarget,
  RemoteWorkspaceTarget,
} from "../remote/types";
import type { AppModal, ChatThread, Project, UiState } from "../types";
import {
  AGENT_COLORS,
  HOME_WS,
  IS_MAC,
  copyTextWithToast,
  openFolderWithToast,
} from "../helpers";

export interface TitleBarProps {
  ui: UiState;
  setUi: (action: React.SetStateAction<UiState>) => void;
  macFullscreen: boolean;
  openQuickOpen: () => void;
  onTitlebarDoubleClick: (e: React.MouseEvent<HTMLElement>) => void;
  wsMenuOpen: boolean;
  setWsMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  isRemoteActive: boolean;
  activeRemotePeer: RemotePeerConfig | null;
  activeRemoteWs: RemoteWorkspaceTarget | null;
  activeRemoteWsProject: PeerProject | null;
  activeRemoteRuntime: RemotePeerRuntime | null;
  activeRemote: RemoteTarget | null;
  activeRemoteWsKey: string | null;
  activeRemoteWsTabs: string[];
  activeWorkspaceProject: Project | null;
  remoteStates: Record<string, RemotePeerRuntime>;
  wsTabs: ChatThread[];
  showDashboard: boolean;
  setModal: React.Dispatch<React.SetStateAction<AppModal>>;
  switchWorkspace: (ws: string) => void;
  switchRemoteWorkspace: (peerId: string, projectId: string | null) => void;
  activateRemoteChat: (peerId: string, chatId: string, projectIdOverride?: string | null) => void;
  closeRemoteTab: (peerId: string, chatId: string, wsKeyOverride?: string) => void;
  createRemoteChat: (peerId: string, projectId: string | null) => void;
  sendRemoteFrame: (peerId: string, frame: Record<string, unknown>) => void;
  activateDashboard: () => void;
  activateChat: (chatId: string) => void;
  patchChat: (chatId: string, patch: Partial<ChatThread>) => void;
  setChatArchived: (chatId: string, archived: boolean) => void;
  closeTab: (chatId: string) => void;
  newThreadHere: () => void;
  chatBusyAgents: (chatId: string) => string[];
  stopChatSessions: (chat: ChatThread) => Promise<void>;
  closeMultipleTabs: (ws: string, transform: (tabs: string[]) => string[]) => void;
  closeMultipleRemoteTabs: (peerId: string, wsKey: string, transform: (tabs: string[]) => string[]) => void;
}

export function TitleBar({
  ui,
  setUi,
  macFullscreen,
  openQuickOpen,
  onTitlebarDoubleClick,
  wsMenuOpen,
  setWsMenuOpen,
  isRemoteActive,
  activeRemotePeer,
  activeRemoteWs,
  activeRemoteWsProject,
  activeRemoteRuntime,
  activeRemote,
  activeRemoteWsKey,
  activeRemoteWsTabs,
  activeWorkspaceProject,
  remoteStates,
  wsTabs,
  showDashboard,
  setModal,
  switchWorkspace,
  switchRemoteWorkspace,
  activateRemoteChat,
  closeRemoteTab,
  createRemoteChat,
  sendRemoteFrame,
  activateDashboard,
  activateChat,
  patchChat,
  setChatArchived,
  closeTab,
  newThreadHere,
  chatBusyAgents,
  stopChatSessions,
  closeMultipleTabs,
  closeMultipleRemoteTabs,
}: TitleBarProps) {
  return (
      <header className={`titlebar${IS_MAC ? (macFullscreen ? " mac fullscreen" : " mac") : ""}`} data-tauri-drag-region onDoubleClick={onTitlebarDoubleClick}>
        {!IS_MAC && (
          <img className="tb-icon" src={iconUrl} alt="AURQIS" data-tauri-drag-region />
        )}
        <div className="ws-dd-wrap">
          <button
            className="ws-button"
            onClick={() => setWsMenuOpen((v) => !v)}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const items: ContextMenuItem[] = isRemoteActive && activeRemotePeer && activeRemoteWs
                ? [
                    ...(activeRemoteWsProject?.folder
                      ? [
                          {
                            id: "ws-copy-path",
                            label: t("フォルダパスをコピー"),
                            onSelect: () => copyTextWithToast(activeRemoteWsProject.folder, t("パスをコピーしました")),
                          },
                          { type: "separator" as const },
                        ]
                      : []),
                    {
                      id: "ws-switch",
                      label: t("ワークスペースを切り替え"),
                      onSelect: () => setWsMenuOpen(true),
                    },
                  ]
                : [
                    ...(activeWorkspaceProject
                      ? [
                          {
                            id: "ws-open-folder",
                            label: `📁 ${t("フォルダを開く")}`,
                            onSelect: () => openFolderWithToast(activeWorkspaceProject.folder),
                          },
                          {
                            id: "ws-copy-path",
                            label: t("パスをコピー"),
                            onSelect: () => copyTextWithToast(activeWorkspaceProject.folder, t("パスをコピーしました")),
                          },
                          {
                            id: "ws-memory",
                            label: t("プロジェクトメモリ"),
                            onSelect: () => setModal({ kind: "memory", projectId: activeWorkspaceProject.id }),
                          },
                          { type: "separator" as const },
                        ]
                      : []),
                    {
                      id: "ws-switch",
                      label: t("ワークスペースを切り替え"),
                      onSelect: () => setWsMenuOpen(true),
                    },
                    {
                      id: "ws-add-proj",
                      label: `＋ ${t("プロジェクトを追加")}`,
                      onSelect: () => setModal({ kind: "project" }),
                    },
                  ];
              openContextMenu(e.clientX, e.clientY, items);
            }}
          >
            {isRemoteActive && activeRemotePeer && activeRemoteWs ? (
              <span className="ws-button-remote">
                <span className="ws-button-peer">🌐 {activeRemotePeer.label}</span>
                <span className="ws-button-name">
                  {activeRemoteWs.projectId === null
                    ? t("プロジェクトなし")
                    : (activeRemoteWsProject?.name ?? activeRemoteWs.projectId)}
                </span>
              </span>
            ) : (
              <span className="ws-button-name">{ui.activeWorkspace === HOME_WS ? t("ホーム") : (ui.projects.find((p) => p.id === ui.activeWorkspace)?.name ?? t("ホーム"))}</span>
            )}
            <span className="ws-caret">▾</span>
          </button>
          {wsMenuOpen && (
            <>
              <div className="ws-overlay" onClick={() => setWsMenuOpen(false)} />
              <div className="ws-menu">
                <div className="ws-menu-title">{t("ワークスペース")}</div>
                <button className={!isRemoteActive && ui.activeWorkspace === HOME_WS ? "on" : ""} onClick={() => { setWsMenuOpen(false); switchWorkspace(HOME_WS); }}>
                  {t("ホーム（ダッシュボード）")}{!isRemoteActive && ui.activeWorkspace === HOME_WS ? " ✓" : ""}
                </button>
                {ui.projects.filter((p) => !p.archived).map((p) => (
                  <button key={p.id} className={!isRemoteActive && ui.activeWorkspace === p.id ? "on" : ""} title={p.folder}
                    onClick={() => { setWsMenuOpen(false); switchWorkspace(p.id); }}>
                    {p.name}{!isRemoteActive && ui.activeWorkspace === p.id ? " ✓" : ""}
                  </button>
                ))}
                {(ui.remotePeers ?? []).map((peer) => {
                  const rt = remoteStates[peer.id];
                  const status = peer.enabled ? (rt?.status ?? "offline") : "off";
                  const dotCls = !peer.enabled
                    ? "off"
                    : status === "online"
                      ? "online"
                      : status === "connecting"
                        ? "connecting"
                        : status === "auth-error"
                          ? "auth-error"
                          : "offline";
                  const rProjects = (rt?.summary?.projects ?? []).filter((p) => !p.archived);
                  const hasUnassigned = (rt?.summary?.chats ?? []).some((c) => c.projectId === null && !c.dmAgent && !c.archived);
                  const isUnassignedSel = activeRemoteWs?.peerId === peer.id && activeRemoteWs.projectId === null;
                  return (
                    <React.Fragment key={peer.id}>
                      <div className="ws-menu-sep" />
                      <div className="ws-menu-title">
                        <span className={`remote-status-dot ${dotCls}`} />
                        <span>🌐 {peer.label}</span>
                      </div>
                      {rProjects.map((rp) => {
                        const isSel = activeRemoteWs?.peerId === peer.id && activeRemoteWs.projectId === rp.id;
                        return (
                          <button
                            key={rp.id}
                            className={isSel ? "on" : ""}
                            title={`${peer.label} — ${rp.folder}`}
                            onClick={() => {
                              setWsMenuOpen(false);
                              switchRemoteWorkspace(peer.id, rp.id);
                            }}
                          >
                            {rp.name}{isSel ? " ✓" : ""}
                          </button>
                        );
                      })}
                      {(hasUnassigned || isUnassignedSel) && (
                        <button
                          className={isUnassignedSel ? "on" : ""}
                          onClick={() => {
                            setWsMenuOpen(false);
                            switchRemoteWorkspace(peer.id, null);
                          }}
                        >
                          {t("プロジェクトなし（その他）")}{isUnassignedSel ? " ✓" : ""}
                        </button>
                      )}
                      {rProjects.length === 0 && !hasUnassigned && !isUnassignedSel && (
                        <div className="ws-menu-peer-empty">
                          {rt?.summary ? t("リモートプロジェクトなし") : (peer.enabled ? t("接続待機中…") : t("無効"))}
                        </div>
                      )}
                    </React.Fragment>
                  );
                })}
                <div className="ws-menu-sep" />
                <button onClick={() => { setWsMenuOpen(false); setModal({ kind: "project" }); }}>{t("＋ プロジェクトを追加")}</button>
              </div>
            </>
          )}
        </div>
        <div
          className="tb-tabs"
          data-tauri-drag-region
          onContextMenu={(e) => {
            if ((e.target as HTMLElement | null)?.closest(".tab, .tab-add")) return;
            e.preventDefault();
            e.stopPropagation();
            const hasTabs = isRemoteActive ? activeRemoteWsTabs.length > 0 : wsTabs.length > 0;
            openContextMenu(e.clientX, e.clientY, [
              {
                id: "tb-new-thread",
                label: `＋ ${t("このワークスペースで新規スレッド")}`,
                disabled: isRemoteActive && activeRemoteRuntime?.status !== "online",
                onSelect: () => {
                  if (isRemoteActive && activeRemoteWs) {
                    createRemoteChat(activeRemoteWs.peerId, activeRemoteWs.projectId);
                  } else {
                    newThreadHere();
                  }
                },
              },
              ...(hasTabs
                ? [
                    {
                      id: "tb-close-all",
                      label: t("すべてのタブを閉じる"),
                      onSelect: () => {
                        if (isRemoteActive && activeRemoteWs && activeRemoteWsKey) {
                          closeMultipleRemoteTabs(activeRemoteWs.peerId, activeRemoteWsKey, () => []);
                        } else {
                          closeMultipleTabs(ui.activeWorkspace, () => []);
                        }
                      },
                    },
                  ]
                : []),
              { type: "separator" },
              {
                id: "tb-toggle-left",
                label: ui.leftOpen ? t("左ペインを閉じる") : t("左ペインを開く"),
                onSelect: () => setUi((prev) => ({ ...prev, leftOpen: !prev.leftOpen })),
              },
              {
                id: "tb-toggle-term",
                label: ui.termOpen ? t("ターミナルを閉じる") : t("ターミナルを開く"),
                onSelect: () => setUi((prev) => ({ ...prev, termOpen: !prev.termOpen })),
              },
              {
                id: "tb-toggle-right",
                label: ui.rightOpen ? t("右ペインを閉じる") : t("右ペインを開く"),
                onSelect: () => setUi((prev) => ({ ...prev, rightOpen: !prev.rightOpen, rightExpanded: false })),
              },
            ]);
          }}
        >
          {isRemoteActive && activeRemotePeer && activeRemoteWs && activeRemoteWsKey ? (
            <>
              {activeRemoteWsTabs.map((chatId, tabIdx) => {
                const rChat = activeRemoteRuntime?.summary?.chats.find((c) => c.id === chatId);
                const title = rChat?.title ?? chatId;
                const isTabActive = activeRemote?.peerId === activeRemoteWs.peerId && activeRemote.chatId === chatId;
                return (
                  <div
                    key={`peer:${activeRemoteWs.peerId}:${chatId}`}
                    className={`tab ${isTabActive ? "on" : ""}`}
                    onClick={() => activateRemoteChat(activeRemoteWs.peerId, chatId, activeRemoteWs.projectId)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const online = activeRemoteRuntime?.status === "online";
                      openContextMenu(e.clientX, e.clientY, [
                        ...(rChat
                          ? [
                              {
                                id: "tab-rename",
                                label: `✏️ ${t("名前を変更")}`,
                                disabled: !online,
                                onSelect: () =>
                                  setModal({
                                    kind: "renameRemoteChat",
                                    peerId: activeRemoteWs.peerId,
                                    chatId,
                                    currentTitle: title,
                                  }),
                              },
                            ]
                          : []),
                        {
                          id: "tab-copy-title",
                          label: t("スレッド名をコピー"),
                          onSelect: () => copyTextWithToast(title),
                        },
                        ...(rChat?.cwd
                          ? [
                              {
                                id: "tab-copy-cwd",
                                label: t("作業フォルダのパスをコピー"),
                                onSelect: () => copyTextWithToast(rChat.cwd, t("パスをコピーしました")),
                              },
                            ]
                          : []),
                        ...(rChat && rChat.busyAgents.length > 0
                          ? [
                              { type: "separator" as const },
                              {
                                id: "tab-stop-sessions",
                                label: t("セッションを終了"),
                                disabled: !online,
                                onSelect: () =>
                                  sendRemoteFrame(activeRemoteWs.peerId, { type: "stop-sessions", chatId }),
                              },
                            ]
                          : []),
                        { type: "separator" },
                        {
                          id: "tab-close",
                          label: t("タブを閉じる"),
                          onSelect: () => closeRemoteTab(activeRemoteWs.peerId, chatId, activeRemoteWsKey),
                        },
                        {
                          id: "tab-close-others",
                          label: t("他のタブを閉じる"),
                          disabled: activeRemoteWsTabs.length <= 1,
                          onSelect: () =>
                            closeMultipleRemoteTabs(activeRemoteWs.peerId, activeRemoteWsKey, (tabs) =>
                              closeOtherTabIds(tabs, chatId),
                            ),
                        },
                        {
                          id: "tab-close-right",
                          label: t("右側のタブを閉じる"),
                          disabled: tabIdx >= activeRemoteWsTabs.length - 1,
                          onSelect: () =>
                            closeMultipleRemoteTabs(activeRemoteWs.peerId, activeRemoteWsKey, (tabs) =>
                              closeRightTabIds(tabs, chatId),
                            ),
                        },
                        {
                          id: "tab-close-all",
                          label: t("すべて閉じる"),
                          onSelect: () => closeMultipleRemoteTabs(activeRemoteWs.peerId, activeRemoteWsKey, () => []),
                        },
                      ]);
                    }}
                    title={`${activeRemotePeer.label} — ${title}`}
                  >
                    <span className="thread-dot" style={{ background: rChat?.dmAgent ? (AGENT_COLORS[rChat.dmAgent] ?? "#666") : "#6c6ce5" }} />
                    <span className="tab-title">{title}</span>
                    {(rChat?.busyAgents.length ?? 0) > 0 && <span className="tab-busy">●</span>}
                    <button
                      className="tab-close"
                      title={t("タブを閉じる（スレッドは残ります）")}
                      onClick={(e) => {
                        e.stopPropagation();
                        closeRemoteTab(activeRemoteWs.peerId, chatId, activeRemoteWsKey);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
              <button
                className="tab-add"
                title={t("このワークスペースで新規スレッド")}
                disabled={activeRemoteRuntime?.status !== "online"}
                onClick={() => createRemoteChat(activeRemoteWs.peerId, activeRemoteWs.projectId)}
              >
                ＋
              </button>
            </>
          ) : (
            <>
              {ui.activeWorkspace === HOME_WS && (
                <div
                  className={`tab ${showDashboard ? "on" : ""}`}
                  onClick={activateDashboard}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openContextMenu(e.clientX, e.clientY, [
                      {
                        id: "dash-tab-new",
                        label: `＋ ${t("このワークスペースで新規スレッド")}`,
                        onSelect: newThreadHere,
                      },
                      ...(wsTabs.length > 0
                        ? [
                            { type: "separator" as const },
                            {
                              id: "dash-tab-close-chats",
                              label: t("チャットタブをすべて閉じる"),
                              onSelect: () => closeMultipleTabs(HOME_WS, () => []),
                            },
                          ]
                        : []),
                    ]);
                  }}
                  title={t("ダッシュボード")}
                >
                  <span className="tab-title">{t("ダッシュボード")}</span>
                </div>
              )}
              {wsTabs.map((c, tabIdx) => (
                <div
                  key={c.id}
                  className={`tab ${c.id === ui.activeChatId ? "on" : ""}`}
                  onClick={() => activateChat(c.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const hasSess = Object.keys(c.sessions).length > 0;
                    openContextMenu(e.clientX, e.clientY, [
                      {
                        id: "tab-pin",
                        label: c.pinned ? `📌 ${t("ピン留めを外す")}` : `📌 ${t("ピン留め")}`,
                        onSelect: () => patchChat(c.id, { pinned: !c.pinned }),
                      },
                      {
                        id: "tab-rename",
                        label: `✏️ ${t("名前を変更")}`,
                        onSelect: () => setModal({ kind: "renameThread", chatId: c.id }),
                      },
                      {
                        id: "tab-archive",
                        label: `🗄 ${t("アーカイブ")}`,
                        onSelect: () => setChatArchived(c.id, true),
                      },
                      ...(hasSess
                        ? [
                            {
                              id: "tab-stop-sessions",
                              label: t("セッションを終了"),
                              onSelect: () => { void stopChatSessions(c); },
                            },
                          ]
                        : []),
                      { type: "separator" },
                      {
                        id: "tab-copy-title",
                        label: t("スレッド名をコピー"),
                        onSelect: () => copyTextWithToast(c.title),
                      },
                      {
                        id: "tab-open-cwd",
                        label: `📁 ${t("作業フォルダを開く")}`,
                        onSelect: () => openFolderWithToast(c.cwd),
                      },
                      {
                        id: "tab-copy-cwd",
                        label: t("作業フォルダのパスをコピー"),
                        onSelect: () => copyTextWithToast(c.cwd, t("パスをコピーしました")),
                      },
                      { type: "separator" },
                      {
                        id: "tab-close",
                        label: t("タブを閉じる"),
                        onSelect: () => closeTab(c.id),
                      },
                      {
                        id: "tab-close-others",
                        label: t("他のタブを閉じる"),
                        disabled: wsTabs.length <= 1,
                        onSelect: () =>
                          closeMultipleTabs(ui.activeWorkspace, (tabs) => closeOtherTabIds(tabs, c.id)),
                      },
                      {
                        id: "tab-close-right",
                        label: t("右側のタブを閉じる"),
                        disabled: tabIdx >= wsTabs.length - 1,
                        onSelect: () =>
                          closeMultipleTabs(ui.activeWorkspace, (tabs) => closeRightTabIds(tabs, c.id)),
                      },
                      {
                        id: "tab-close-all",
                        label: t("すべて閉じる"),
                        onSelect: () => closeMultipleTabs(ui.activeWorkspace, () => []),
                      },
                    ]);
                  }}
                  title={c.title}
                >
                  <span className="thread-dot" style={{ background: c.dmAgent ? (AGENT_COLORS[c.dmAgent] ?? "#666") : "#6c6ce5" }} />
                  <span className="tab-title">{c.title}</span>
                  {chatBusyAgents(c.id).length > 0 && <span className="tab-busy">●</span>}
                  <button className="tab-close" title={t("タブを閉じる（スレッドは残ります）")} onClick={(e) => { e.stopPropagation(); closeTab(c.id); }}>×</button>
                </div>
              ))}
              <button className="tab-add" title={t("このワークスペースで新規スレッド")} onClick={newThreadHere}>＋</button>
            </>
          )}
        </div>
        <button type="button" className="title-quick-open" aria-label={t("クイックオープン")} aria-haspopup="dialog"
          title={t("クイックオープン")} onClick={openQuickOpen}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="10" cy="10" r="6.5" /><path d="m15 15 5.5 5.5" />
          </svg>
          <kbd>{IS_MAC ? "⌘K" : "Ctrl+K"}</kbd>
        </button>
        {!IS_MAC && (
          <div className="win-controls">
            <button title={t("最小化")} onClick={() => { void getCurrentWindow().minimize().catch(() => undefined); }}>―</button>
            <button title={t("最大化 / 戻す")} onClick={() => { void getCurrentWindow().toggleMaximize().catch(() => undefined); }}>▢</button>
            <button className="win-close" title={t("閉じる")} onClick={() => { void getCurrentWindow().close().catch(() => undefined); }}>✕</button>
          </div>
        )}
      </header>
  );
}
