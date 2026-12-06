import React from "react";
import { t, currentLang } from "../i18n";
import { confirm } from "../confirm-dialog";
import { openContextMenu } from "../context-menu";
import { showToast } from "../toast";
import type { ProjectCommand } from "../remote/projects";
import { RemotePeerSection } from "../remote/RemotePeerSection";
import { hasRemoteSearchMatch, type RemotePeerRuntime, type RemoteTarget } from "../remote/types";
import type { AppModal, AvatarFrame, ChatThread, Msg, UiState } from "../types";
import {
  AGENT_COLORS,
  USER_AVATAR_ID,
  copyTextWithToast,
  openFolderWithToast,
  userDisplayName,
} from "../helpers";
import { FolderIco, NavIco, UserAvatar } from "./Icons";
import { ProjectBlock, ThreadRow } from "./SidebarItems";

export interface LeftSidebarProps {
  ui: UiState;
  setUi: (action: React.SetStateAction<UiState>) => void;
  sidebarFilter: string;
  setSidebarFilter: React.Dispatch<React.SetStateAction<string>>;
  showDashboard: boolean;
  pendingTotal: number;
  pendingByChat: Map<string, Msg[]>;
  isRemoteActive: boolean;
  remoteStates: Record<string, RemotePeerRuntime>;
  activeRemote: RemoteTarget | null;
  menuFor: string | null;
  setMenuFor: React.Dispatch<React.SetStateAction<string | null>>;
  threadMenuFor: string | null;
  setThreadMenuFor: React.Dispatch<React.SetStateAction<string | null>>;
  deleteArm: string | null;
  setDeleteArm: React.Dispatch<React.SetStateAction<string | null>>;
  showArchivedProjects: boolean;
  setShowArchivedProjects: React.Dispatch<React.SetStateAction<boolean>>;
  showArchivedHome: boolean;
  setShowArchivedHome: React.Dispatch<React.SetStateAction<boolean>>;
  modal: AppModal;
  setModal: React.Dispatch<React.SetStateAction<AppModal>>;
  displayAvatars: Record<string, string>;
  avatarFrames: Record<string, AvatarFrame>;
  activateDashboard: () => void;
  newThreadHere: () => void;
  patchChat: (chatId: string, patch: Partial<ChatThread>) => void;
  setChatArchived: (chatId: string, archived: boolean) => void;
  deleteChat: (chatId: string) => void;
  activateChat: (chatId: string) => void;
  switchWorkspace: (ws: string) => void;
  createChat: (projectId: string | null, dmAgent?: string | null, participants?: string[], title?: string, cwdOverride?: string) => string;
  activateRemoteChat: (peerId: string, chatId: string, projectIdOverride?: string | null) => void;
  switchRemoteWorkspace: (peerId: string, projectId: string | null) => void;
  createRemoteChat: (peerId: string, projectId: string | null) => void;
  reconnectRemotePeer: (peerId: string) => void;
  mutateRemoteProject: (peerId: string, command: ProjectCommand) => Promise<string>;
  toggleRemotePeerEnabled: (peerId: string, enabled: boolean) => void;
  removeRemotePeer: (peerId: string) => void;
  sendRemoteFrame: (peerId: string, frame: Record<string, unknown>) => void;
  closeRemoteTab: (peerId: string, chatId: string, wsKeyOverride?: string) => void;
  stopChatSessions: (chat: ChatThread) => Promise<void>;
}

export function LeftSidebar({
  ui,
  setUi,
  sidebarFilter,
  setSidebarFilter,
  showDashboard,
  pendingTotal,
  pendingByChat,
  isRemoteActive,
  remoteStates,
  activeRemote,
  menuFor,
  setMenuFor,
  threadMenuFor,
  setThreadMenuFor,
  deleteArm,
  setDeleteArm,
  showArchivedProjects,
  setShowArchivedProjects,
  showArchivedHome,
  setShowArchivedHome,
  modal,
  setModal,
  displayAvatars,
  avatarFrames,
  activateDashboard,
  newThreadHere,
  patchChat,
  setChatArchived,
  deleteChat,
  activateChat,
  switchWorkspace,
  createChat,
  activateRemoteChat,
  switchRemoteWorkspace,
  createRemoteChat,
  reconnectRemotePeer,
  mutateRemoteProject,
  toggleRemotePeerEnabled,
  removeRemotePeer,
  sendRemoteFrame,
  closeRemoteTab,
  stopChatSessions,
}: LeftSidebarProps) {
        const q = sidebarFilter.trim().toLowerCase();
        const activeProjects = ui.projects.filter((p) => !p.archived);
        const archivedProjects = ui.projects.filter((p) => p.archived);
        const allCollapsed = activeProjects.length > 0 && activeProjects.every((p) => p.collapsed);
        const filteredProjects = q
          ? activeProjects.filter((p) => (
            p.name.toLowerCase().includes(q)
            || p.folder.toLowerCase().includes(q)
            || ui.chats.some((c) => c.projectId === p.id && !c.archived && c.title.toLowerCase().includes(q))
          ))
          : activeProjects;
        const unassignedActive = [...ui.chats.filter((c) => c.projectId === null && !c.dmAgent && !c.archived)]
          .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false));
        const filteredUnassigned = q
          ? unassignedActive.filter((c) => c.title.toLowerCase().includes(q))
          : unassignedActive;
        const unassignedArchived = ui.chats.filter((c) => c.projectId === null && !c.dmAgent && c.archived);
        const remoteMatches = hasRemoteSearchMatch(ui.remotePeers ?? [], remoteStates, q);
        const noSearchMatches = Boolean(q) && filteredProjects.length === 0 && filteredUnassigned.length === 0 && !remoteMatches;
        return (
        <aside className="left" style={{ width: ui.leftW }}>
          <div className="left-top">
            <button className={`dash-link ${showDashboard ? "on" : ""}`} onClick={activateDashboard}>
              <svg className="dash-ico" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="dashGrad" x1="0" y1="0" x2="24" y2="24" gradientUnits="userSpaceOnUse"><stop offset="0" style={{ stopColor: "var(--accent)" }} /><stop offset="1" style={{ stopColor: "var(--accent2)" }} /></linearGradient></defs><rect x="3" y="3" width="8.5" height="12" rx="2.5" fill="url(#dashGrad)" /><rect x="12.5" y="3" width="8.5" height="6" rx="2.5" fill="currentColor" opacity="0.5" /><rect x="12.5" y="10" width="8.5" height="11" rx="2.5" fill="currentColor" opacity="0.28" /><rect x="3" y="16" width="8.5" height="5" rx="2.5" fill="currentColor" opacity="0.28" /></svg>
              <span>{t("ダッシュボード")}</span>
              {pendingTotal > 0 && <span className="badge">{pendingTotal}</span>}
            </button>
            <button className="new-chat" onClick={newThreadHere}>
              <svg className="new-chat-ico" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
              <span>{t("新規チャット")}</span>
            </button>
            <div className="left-search">
              <svg className="left-search-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
              <input type="text" value={sidebarFilter} onChange={(e) => setSidebarFilter(e.target.value)} placeholder={t("プロジェクト・スレッドを絞り込み…")} />
              {sidebarFilter && (
                <button type="button" className="left-search-clear" title={t("検索をクリア")} aria-label={t("検索をクリア")} onClick={() => setSidebarFilter("")}>×</button>
              )}
            </div>
          </div>
          <div className="left-scroll">
            {(!q || filteredProjects.length > 0) && (
              <>
                <div className="sec-title row">
                  <span className="sec-label">{t("プロジェクト")}<span className="sec-count">{q ? filteredProjects.length : activeProjects.length}</span></span>
                  <span className="sec-actions">
                    {!q && activeProjects.length >= 2 && (
                      <button
                        className="mini"
                        title={allCollapsed ? t("すべて展開") : t("すべて折りたたむ")}
                        aria-label={allCollapsed ? t("すべて展開") : t("すべて折りたたむ")}
                        onClick={() => setUi((prev) => ({ ...prev, projects: prev.projects.map((p) => (p.archived ? p : { ...p, collapsed: !allCollapsed })) }))}
                      >
                        {allCollapsed ? (
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4.5 6.5 8 3l3.5 3.5M4.5 9.5 8 13l3.5-3.5" /></svg>
                        ) : (
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4.5 3.5 8 7l3.5-3.5M4.5 12.5 8 9l3.5 3.5" /></svg>
                        )}
                      </button>
                    )}
                    <button className="mini" title={t("プロジェクトを追加")} onClick={() => setModal({ kind: "project" })}>＋</button>
                  </span>
                </div>
                <div className="projects">
                  {filteredProjects.map((p) => (
                    <ProjectBlock key={p.id} p={p} ui={ui} setUi={setUi} menuFor={menuFor} setMenuFor={setMenuFor} setModal={setModal}
                      threadMenuFor={threadMenuFor} setThreadMenuFor={setThreadMenuFor}
                      deleteArm={deleteArm} setDeleteArm={setDeleteArm}
                      patchChat={patchChat} onArchiveChat={setChatArchived} onDeleteChat={deleteChat}
                      onStopSessions={stopChatSessions}
                      onSelectChat={activateChat}
                      onSelectProject={() => switchWorkspace(p.id)}
                      onNewThread={() => createChat(p.id)}
                      activeChatId={isRemoteActive ? null : ui.activeChatId}
                      filterQuery={q} />
                  ))}
                  {!q && archivedProjects.length > 0 && (
                    <>
                      <button className="archived-toggle" onClick={() => setShowArchivedProjects((v) => !v)}>
                        {showArchivedProjects ? "▾" : "▸"} {currentLang() === "en" ? `Archived projects (${archivedProjects.length})` : `アーカイブ済みプロジェクト（${archivedProjects.length}）`}
                      </button>
                      {showArchivedProjects && archivedProjects.map((p) => (
                        <div
                          key={p.id}
                          className="proj-row archived"
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            openContextMenu(e.clientX, e.clientY, [
                              {
                                id: "arch-proj-restore",
                                label: `📤 ${t("アーカイブ解除")}`,
                                onSelect: () =>
                                  setUi((prev) => ({
                                    ...prev,
                                    projects: prev.projects.map((x) => (x.id === p.id ? { ...x, archived: false } : x)),
                                  })),
                              },
                              {
                                id: "arch-proj-open-folder",
                                label: `📁 ${t("フォルダを開く")}`,
                                onSelect: () => openFolderWithToast(p.folder),
                              },
                              {
                                id: "arch-proj-copy-path",
                                label: t("パスをコピー"),
                                onSelect: () => copyTextWithToast(p.folder, t("パスをコピーしました")),
                              },
                              { type: "separator" },
                              {
                                id: "arch-proj-delete",
                                label: `🗑 ${t("削除")}`,
                                danger: true,
                                onSelect: async () => {
                                  const ok = await confirm({
                                    title: t("プロジェクトを削除"),
                                    message: currentLang() === "en"
                                      ? `Remove project "${p.name}" from the list? (Local files on disk are not deleted.)`
                                      : `「${p.name}」を一覧から削除しますか？（ディスク上のフォルダやファイルは削除されません）`,
                                    confirmLabel: t("削除する"),
                                    cancelLabel: t("キャンセル"),
                                    danger: true,
                                  });
                                  if (!ok) return;
                                  setUi((prev) => ({
                                    ...prev,
                                    projects: prev.projects.filter((x) => x.id !== p.id),
                                    chats: prev.chats.map((c) => (c.projectId === p.id ? { ...c, projectId: null } : c)),
                                  }));
                                },
                              },
                            ]);
                          }}
                        >
                          <span className="proj-folder"><FolderIco size={15} /></span>
                          <span className="proj-name">{p.name}{t("（アーカイブ）")}</span>
                          <button className="mini" onClick={() => setUi((prev) => ({ ...prev, projects: prev.projects.map((x) => (x.id === p.id ? { ...x, archived: false } : x)) }))}>{t("戻す")}</button>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              </>
            )}
            {(!q || filteredUnassigned.length > 0) && (
              <>
                <div className="sec-title">{t("スレッド（プロジェクトなし）")}</div>
                {filteredUnassigned.map((c) => (
                  <ThreadRow key={c.id} c={c} active={!isRemoteActive && c.id === ui.activeChatId} pending={pendingByChat.get(c.id)?.length ?? 0}
                    menuFor={threadMenuFor} setMenuFor={setThreadMenuFor}
                    deleteArm={deleteArm} setDeleteArm={setDeleteArm}
                    setModal={setModal} patchChat={patchChat}
                    onSelect={activateChat} onArchive={setChatArchived} onDelete={deleteChat}
                    onStopSessions={stopChatSessions} />
                ))}
                {!q && unassignedArchived.length > 0 && (
                  <>
                    <button className="archived-toggle" onClick={() => setShowArchivedHome((v) => !v)}>
                      {showArchivedHome ? "▾" : "▸"} {currentLang() === "en" ? `Archived (${unassignedArchived.length})` : `アーカイブ済み（${unassignedArchived.length}）`}
                    </button>
                    {showArchivedHome && unassignedArchived.map((c) => (
                      <ThreadRow key={c.id} c={c} active={!isRemoteActive && c.id === ui.activeChatId} pending={pendingByChat.get(c.id)?.length ?? 0}
                        menuFor={threadMenuFor} setMenuFor={setThreadMenuFor}
                        deleteArm={deleteArm} setDeleteArm={setDeleteArm}
                        setModal={setModal} patchChat={patchChat}
                        onSelect={activateChat} onArchive={setChatArchived} onDelete={deleteChat}
                        onStopSessions={stopChatSessions} />
                    ))}
                  </>
                )}
              </>
            )}
            <RemotePeerSection
              peers={ui.remotePeers ?? []}
              remoteStates={remoteStates}
              activeRemote={activeRemote}
              filterQuery={q}
              agentColors={AGENT_COLORS}
              onSelectRemoteChat={activateRemoteChat}
              onSelectRemoteProject={switchRemoteWorkspace}
              onAddProject={(peerId) => setModal({ kind: "addRemoteProject", peerId })}
              onProjectAction={(peerId, project, action) => {
                if (action === "memory" || action === "rename") {
                  setModal({ kind: "editRemoteProject", peerId, projectId: project.id, mode: action });
                } else {
                  const command: ProjectCommand = action === "archive"
                    ? { type: "archive-project", projectId: project.id, archived: !project.archived }
                    : { type: "delete-project", projectId: project.id };
                  void mutateRemoteProject(peerId, command).catch((e) => showToast(e instanceof Error ? e.message : String(e), "error"));
                }
              }}
              onNewRemoteThread={createRemoteChat}
              onTogglePeerCollapsed={(peerId) =>
                setUi((prev) => ({
                  ...prev,
                  remotePeers: (prev.remotePeers ?? []).map((p) => (p.id === peerId ? { ...p, collapsed: !p.collapsed } : p)),
                }))
              }
              onToggleProjectCollapsed={(peerId, projectId) =>
                setUi((prev) => ({
                  ...prev,
                  remotePeers: (prev.remotePeers ?? []).map((p) =>
                    p.id === peerId
                      ? { ...p, collapsedProjects: { ...(p.collapsedProjects ?? {}), [projectId]: !p.collapsedProjects?.[projectId] } }
                      : p,
                  ),
                }))
              }
              onReconnectPeer={reconnectRemotePeer}
              onTogglePeerEnabled={toggleRemotePeerEnabled}
              onRenamePeer={(peerId, currentLabel) => setModal({ kind: "renameRemotePeer", peerId, currentLabel })}
              onRemovePeer={removeRemotePeer}
              onPinRemoteChat={(peerId, chatId, pinned) => sendRemoteFrame(peerId, { type: "pin-chat", chatId, pinned })}
              onRenameRemoteChat={(peerId, chatId, currentTitle) => setModal({ kind: "renameRemoteChat", peerId, chatId, currentTitle })}
              onEditRemoteParticipants={(peerId, chatId) => setModal({ kind: "remoteParticipants", peerId, chatId })}
              onArchiveRemoteChat={(peerId, chatId, archived) => sendRemoteFrame(peerId, { type: "archive-chat", chatId, archived })}
              onDeleteRemoteChat={(peerId, chatId) => {
                sendRemoteFrame(peerId, { type: "delete-chat", chatId });
                closeRemoteTab(peerId, chatId);
              }}
              onAddPeer={() => setModal({ kind: "addRemotePeer" })}
              onCopyText={copyTextWithToast}
              t={t}
            />
            {noSearchMatches && <div className="left-empty">{t("一致する項目がありません")}</div>}
          </div>
          <div className="left-bottom">
            <button
              className={`settings-btn${modal?.kind === "settings" ? " on" : ""}`}
              aria-pressed={modal?.kind === "settings"}
              onClick={() => {
                setModal((m) => (m?.kind === "settings" ? null : { kind: "settings" }));
              }}
            >
              <NavIco kind="gear" size={16} /> {t("設定")}
            </button>
            <div className="account"><UserAvatar label={userDisplayName(ui)} src={displayAvatars[USER_AVATAR_ID]} frame={avatarFrames[USER_AVATAR_ID]} /> {userDisplayName(ui)}{t("（ローカル）")}</div>
          </div>
        </aside>
        );
}
