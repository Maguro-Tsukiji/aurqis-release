import React, { useState } from "react";
import { openContextMenu } from "../context-menu";
import { confirm } from "../confirm-dialog";
import {
  type PeerChat,
  type PeerProject,
  type RemotePeerConfig,
  type RemotePeerRuntime,
  type RemoteTarget,
  peerStatusLabel,
} from "./types";

function GlobeIco({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none" }}
    >
      <circle cx="12" cy="12" r="9.5" />
      <path d="M2.5 12h19" />
      <path d="M12 2.5a14.5 14.5 0 0 1 0 19 14.5 14.5 0 0 1 0-19Z" />
    </svg>
  );
}

function FolderIco({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{ flex: "none", verticalAlign: -2 }}
    >
      <path
        d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface RemoteThreadRowProps {
  peerId: string;
  chat: PeerChat;
  active: boolean;
  online: boolean;
  agentColors: Record<string, string>;
  menuKey: string;
  openMenu: string | null;
  setOpenMenu: (k: string | null) => void;
  deleteArm: string | null;
  setDeleteArm: (k: string | null) => void;
  onSelect: (peerId: string, chatId: string) => void;
  onPin: (peerId: string, chatId: string, pinned: boolean) => void;
  onRename: (peerId: string, chatId: string, currentTitle: string) => void;
  onParticipants: (peerId: string, chatId: string) => void;
  onArchive: (peerId: string, chatId: string, archived: boolean) => void;
  onDelete: (peerId: string, chatId: string) => void;
  onCopyText: (text: string, label?: string) => void;
  t: (s: string) => string;
}

function RemoteThreadRow({
  peerId,
  chat,
  active,
  online,
  agentColors,
  menuKey,
  openMenu,
  setOpenMenu,
  deleteArm,
  setDeleteArm,
  onSelect,
  onPin,
  onRename,
  onParticipants,
  onArchive,
  onDelete,
  onCopyText,
  t,
}: RemoteThreadRowProps) {
  const open = openMenu === menuKey;
  const close = () => {
    setOpenMenu(null);
    setDeleteArm(null);
  };
  const onThreadContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    close();
    openContextMenu(e.clientX, e.clientY, [
      {
        id: "rthread-open",
        label: t("開く"),
        onSelect: () => onSelect(peerId, chat.id),
      },
      {
        id: "rthread-pin",
        label: chat.pinned ? `📌 ${t("ピン留めを外す")}` : `📌 ${t("ピン留め")}`,
        disabled: !online,
        onSelect: () => onPin(peerId, chat.id, !chat.pinned),
      },
      {
        id: "rthread-rename",
        label: `✏️ ${t("名前を変更")}`,
        disabled: !online,
        onSelect: () => onRename(peerId, chat.id, chat.title),
      },
      ...(!chat.dmAgent
        ? [
            {
              id: "rthread-participants",
              label: `👥 ${t("参加者を変更")}`,
              disabled: !online,
              onSelect: () => onParticipants(peerId, chat.id),
            },
          ]
        : []),
      {
        id: "rthread-archive",
        label: chat.archived ? `📤 ${t("アーカイブ解除")}` : `🗄 ${t("アーカイブ")}`,
        disabled: !online,
        onSelect: () => onArchive(peerId, chat.id, !chat.archived),
      },
      { type: "separator" },
      {
        id: "rthread-copy-title",
        label: t("スレッド名をコピー"),
        onSelect: () => onCopyText(chat.title),
      },
      { type: "separator" },
      {
        id: "rthread-delete",
        label: `🗑 ${t("削除")}`,
        danger: true,
        disabled: !online,
        onSelect: async () => {
          const ok = await confirm({
            title: t("スレッドを削除"),
            message: `「${chat.title}」${t("を削除しますか？（参加エージェントのセッションも終了します）")}`,
            confirmLabel: t("削除する"),
            cancelLabel: t("キャンセル"),
            danger: true,
          });
          if (ok) onDelete(peerId, chat.id);
        },
      },
    ]);
  };
  return (
    <div
      className={`thread thread-row ${active ? "on" : ""} ${open ? "menu-open" : ""}`}
      title={chat.title}
      onClick={() => onSelect(peerId, chat.id)}
      onContextMenu={onThreadContextMenu}
    >
      <span
        className="thread-dot"
        style={{ background: chat.dmAgent ? (agentColors[chat.dmAgent] ?? "#666") : "#6c6ce5" }}
      />
      {chat.pinned && <span className="pin-mark">📌</span>}
      <span className="thread-title">{chat.title}</span>
      {chat.busyAgents.length > 0 && <span className="tab-busy" title={t("応答中")}>●</span>}
      {chat.pending > 0 && <span className="badge thread-badge">{chat.pending}</span>}
      <div className="menu-wrap" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="mini dots"
          onClick={() => (open ? close() : setOpenMenu(menuKey))}
        >
          …
        </button>
        {open && (
          <div className="menu">
            <button
              type="button"
              disabled={!online}
              onClick={() => {
                close();
                onPin(peerId, chat.id, !chat.pinned);
              }}
            >
              {chat.pinned ? `📌 ${t("ピン留めを外す")}` : `📌 ${t("ピン留め")}`}
            </button>
            <button
              type="button"
              disabled={!online}
              onClick={() => {
                close();
                onRename(peerId, chat.id, chat.title);
              }}
            >
              ✏️ {t("名前を変更")}
            </button>
            {!chat.dmAgent && (
              <button
                type="button"
                disabled={!online}
                onClick={() => {
                  close();
                  onParticipants(peerId, chat.id);
                }}
              >
                👥 {t("参加者を変更")}
              </button>
            )}
            <button
              type="button"
              disabled={!online}
              onClick={() => {
                close();
                onArchive(peerId, chat.id, !chat.archived);
              }}
            >
              {chat.archived ? `📤 ${t("アーカイブ解除")}` : `🗄 ${t("アーカイブ")}`}
            </button>
            {deleteArm === menuKey ? (
              <button
                type="button"
                className="danger"
                disabled={!online}
                onClick={() => {
                  close();
                  onDelete(peerId, chat.id);
                }}
              >
                🗑 {t("本当に削除する")}
              </button>
            ) : (
              <button
                type="button"
                className="danger"
                disabled={!online}
                onClick={() => setDeleteArm(menuKey)}
              >
                🗑 {t("削除")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export type RemoteProjectAction = "rename" | "memory" | "archive" | "delete";
type ProjectActionHandler = (peerId: string, project: PeerProject, action: RemoteProjectAction) => void;

interface RemoteProjectBlockProps {
  peerId: string;
  project: PeerProject;
  chats: PeerChat[];
  collapsed: boolean;
  activeRemote: RemoteTarget | null;
  online: boolean;
  filterQuery: string;
  agentColors: Record<string, string>;
  openMenu: string | null;
  setOpenMenu: (k: string | null) => void;
  deleteArm: string | null;
  setDeleteArm: (k: string | null) => void;
  onToggleCollapse: () => void;
  onSelectProject: () => void;
  onProjectAction: ProjectActionHandler;
  onNewThread: () => void;
  onSelectChat: (peerId: string, chatId: string) => void;
  onPinChat: (peerId: string, chatId: string, pinned: boolean) => void;
  onRenameChat: (peerId: string, chatId: string, currentTitle: string) => void;
  onEditParticipants: (peerId: string, chatId: string) => void;
  onArchiveChat: (peerId: string, chatId: string, archived: boolean) => void;
  onDeleteChat: (peerId: string, chatId: string) => void;
  onCopyText: (text: string, label?: string) => void;
  t: (s: string) => string;
}

function RemoteProjectBlock({
  peerId,
  project,
  chats,
  collapsed,
  activeRemote,
  online,
  filterQuery,
  agentColors,
  openMenu,
  setOpenMenu,
  deleteArm,
  setDeleteArm,
  onToggleCollapse,
  onSelectProject,
  onProjectAction,
  onNewThread,
  onSelectChat,
  onPinChat,
  onRenameChat,
  onEditParticipants,
  onArchiveChat,
  onDeleteChat,
  onCopyText,
  t,
}: RemoteProjectBlockProps) {
  const [showArchived, setShowArchived] = useState(false);
  const q = filterQuery.trim().toLowerCase();
  const projectChats = chats.filter((c) => c.projectId === project.id && !c.dmAgent);
  const activeThreads = projectChats
    .filter((c) => !c.archived)
    .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false));
  const archivedThreads = projectChats.filter((c) => c.archived);
  const projMatched =
    !q ||
    project.name.toLowerCase().includes(q) ||
    project.folder.toLowerCase().includes(q);
  const visibleThreads =
    !q || projMatched
      ? activeThreads
      : activeThreads.filter((c) => c.title.toLowerCase().includes(q));
  if (q && !projMatched && visibleThreads.length === 0) return null;
  const expanded = q ? true : !collapsed;

  const showProjectMenu = (x: number, y: number) => {
    setOpenMenu(null);
    setDeleteArm(null);
    openContextMenu(x, y, [
      { id: "rproj-open", label: t("ワークスペースを開く"), onSelect: onSelectProject },
      { id: "rproj-new-thread", label: t("このプロジェクトで新規スレッド"), disabled: !online, onSelect: onNewThread },
      { id: "rproj-toggle", label: collapsed ? t("展開する") : t("折りたたむ"), onSelect: onToggleCollapse },
      { type: "separator" },
      { id: "rproj-rename", label: t("名前変更"), disabled: !online, onSelect: () => onProjectAction(peerId, project, "rename") },
      { id: "rproj-copy-path", label: t("パスをコピー"), onSelect: () => onCopyText(project.folder, t("パスをコピーしました")) },
      { id: "rproj-memory", label: t("プロジェクトメモリ"), disabled: !online, onSelect: () => onProjectAction(peerId, project, "memory") },
      { id: "rproj-archive", label: t(project.archived ? "アーカイブ解除" : "アーカイブ"), disabled: !online, onSelect: () => onProjectAction(peerId, project, "archive") },
      { type: "separator" },
      { id: "rproj-delete", label: t("削除"), danger: true, disabled: !online, onSelect: async () => {
        const ok = await confirm({ title: t("プロジェクトを削除"), message: `「${project.name}」${t("をリストから削除しますか？")}`,
          confirmLabel: t("削除する"), cancelLabel: t("キャンセル"), danger: true });
        if (ok) onProjectAction(peerId, project, "delete");
      } },
    ]);
  };
  return (
    <div className="proj remote-proj">
      <div className="proj-row" onContextMenu={(e) => {
        e.preventDefault(); e.stopPropagation(); showProjectMenu(e.clientX, e.clientY);
      }}>
        <button type="button" className="mini" onClick={onToggleCollapse}>
          {expanded ? "▾" : "▸"}
        </button>
        <span className="proj-folder">
          <FolderIco size={14} />
        </span>
        <span
          className="proj-name clickable"
          title={`${project.folder}（${t("クリックでワークスペース切替")}）`}
          onClick={onSelectProject}
        >
          {project.name}{project.archived && <span className="dim small"> · {t("アーカイブ済み")}</span>}
        </span>
        <button
          type="button"
          className="mini"
          title={t("このプロジェクトで新規スレッド")}
          disabled={!online}
          onClick={onNewThread}
        >
          ＋
        </button>
        <button type="button" className="mini dots" aria-label={t("プロジェクトの操作")} onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          showProjectMenu(rect.left, rect.bottom);
        }}>…</button>
      </div>
      {expanded && (
        <div className="threads">
          {visibleThreads.map((c) => (
            <RemoteThreadRow
              key={c.id}
              peerId={peerId}
              chat={c}
              active={activeRemote?.peerId === peerId && activeRemote.chatId === c.id}
              online={online}
              agentColors={agentColors}
              menuKey={`rthread:${peerId}:${c.id}`}
              openMenu={openMenu}
              setOpenMenu={setOpenMenu}
              deleteArm={deleteArm}
              setDeleteArm={setDeleteArm}
              onSelect={onSelectChat}
              onPin={onPinChat}
              onRename={onRenameChat}
              onParticipants={onEditParticipants}
              onArchive={onArchiveChat}
              onDelete={onDeleteChat}
              onCopyText={onCopyText}
              t={t}
            />
          ))}
          {visibleThreads.length === 0 && <div className="dim small">{t("スレッドなし")}</div>}
          {!q && archivedThreads.length > 0 && (
            <>
              <button
                type="button"
                className="archived-toggle"
                onClick={() => setShowArchived((v) => !v)}
              >
                {showArchived ? "▾" : "▸"} {t("アーカイブ済み")}（{archivedThreads.length}）
              </button>
              {showArchived &&
                archivedThreads.map((c) => (
                  <RemoteThreadRow
                    key={c.id}
                    peerId={peerId}
                    chat={c}
                    active={activeRemote?.peerId === peerId && activeRemote.chatId === c.id}
                    online={online}
                    agentColors={agentColors}
                    menuKey={`rthread:${peerId}:${c.id}`}
                    openMenu={openMenu}
                    setOpenMenu={setOpenMenu}
                    deleteArm={deleteArm}
                    setDeleteArm={setDeleteArm}
                    onSelect={onSelectChat}
                    onPin={onPinChat}
                    onRename={onRenameChat}
                    onParticipants={onEditParticipants}
                    onArchive={onArchiveChat}
                    onDelete={onDeleteChat}
                    onCopyText={onCopyText}
                    t={t}
                  />
                ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export interface RemotePeerSectionProps {
  peers: RemotePeerConfig[];
  remoteStates: Record<string, RemotePeerRuntime>;
  activeRemote: RemoteTarget | null;
  filterQuery: string;
  agentColors: Record<string, string>;
  onSelectRemoteChat: (peerId: string, chatId: string) => void;
  onSelectRemoteProject: (peerId: string, projectId: string) => void;
  onProjectAction: ProjectActionHandler;
  onAddProject: (peerId: string) => void;
  onNewRemoteThread: (peerId: string, projectId: string | null) => void;
  onTogglePeerCollapsed: (peerId: string) => void;
  onToggleProjectCollapsed: (peerId: string, projectId: string) => void;
  onReconnectPeer: (peerId: string) => void;
  onTogglePeerEnabled: (peerId: string, enabled: boolean) => void;
  onRenamePeer: (peerId: string, currentLabel: string) => void;
  onRemovePeer: (peerId: string) => void;
  onPinRemoteChat: (peerId: string, chatId: string, pinned: boolean) => void;
  onRenameRemoteChat: (peerId: string, chatId: string, currentTitle: string) => void;
  onEditRemoteParticipants: (peerId: string, chatId: string) => void;
  onArchiveRemoteChat: (peerId: string, chatId: string, archived: boolean) => void;
  onDeleteRemoteChat: (peerId: string, chatId: string) => void;
  onAddPeer: () => void;
  onCopyText: (text: string, label?: string) => void;
  t: (s: string) => string;
}

export function RemotePeerSection({
  peers,
  remoteStates,
  activeRemote,
  filterQuery,
  agentColors,
  onSelectRemoteChat,
  onSelectRemoteProject,
  onProjectAction,
  onAddProject,
  onNewRemoteThread,
  onTogglePeerCollapsed,
  onToggleProjectCollapsed,
  onReconnectPeer,
  onTogglePeerEnabled,
  onRenamePeer,
  onRemovePeer,
  onPinRemoteChat,
  onRenameRemoteChat,
  onEditRemoteParticipants,
  onArchiveRemoteChat,
  onDeleteRemoteChat,
  onAddPeer,
  onCopyText,
  t,
}: RemotePeerSectionProps) {
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [deleteArm, setDeleteArm] = useState<string | null>(null);
  const [showArchivedProjects, setShowArchivedProjects] = useState<Record<string, boolean>>({});
  const [showArchivedByPeer, setShowArchivedByPeer] = useState<Record<string, boolean>>({});
  const q = filterQuery.trim().toLowerCase();

  if (peers.length === 0) {
    if (q) return null;
    return (
      <div className="remote-add-wrap">
        <button type="button" className="remote-add-btn" onClick={onAddPeer}>
          <GlobeIco size={13} />
          <span>{t("＋ リモートマシンを追加")}</span>
        </button>
      </div>
    );
  }

  const visiblePeers = peers.filter((peer) => {
    if (!q) return true;
    if (peer.label.toLowerCase().includes(q)) return true;
    const summary = remoteStates[peer.id]?.summary;
    if (!summary) return false;
    return (
      summary.projects.some(
        (p) => !p.archived && (p.name.toLowerCase().includes(q) || p.folder.toLowerCase().includes(q)),
      ) ||
      summary.chats.some((c) => !c.archived && !c.dmAgent && c.title.toLowerCase().includes(q))
    );
  });

  if (q && visiblePeers.length === 0) return null;

  return (
    <div className="remote-sec">
      {openMenu && (
        <div
          className="menu-overlay"
          onClick={() => {
            setOpenMenu(null);
            setDeleteArm(null);
          }}
        />
      )}
      <div className="sec-title row">
        <span className="sec-label">
          {t("リモートマシン")}
          <span className="sec-count">{visiblePeers.length}</span>
        </span>
        <span className="sec-actions">
          <button
            type="button"
            className="mini"
            title={t("リモートマシンを追加")}
            onClick={onAddPeer}
          >
            ＋
          </button>
        </span>
      </div>

      {visiblePeers.map((peer) => {
        const rt = remoteStates[peer.id];
        const status = peer.enabled ? (rt?.status ?? "offline") : "off";
        const online = peer.enabled && status === "online";
        const summary = rt?.summary;
        const peerMatched = Boolean(q && peer.label.toLowerCase().includes(q));
        const innerFilter = peerMatched ? "" : q;
        const expanded = q ? true : !peer.collapsed;
        const peerMenuKey = `rpeer:${peer.id}`;
        const peerMenuOpen = openMenu === peerMenuKey;
        const archivedProjectCount = summary?.projects.filter((p) => p.archived).length ?? 0;
        const visibleProjects = (summary?.projects ?? []).filter((p) => !p.archived || showArchivedProjects[peer.id]);
        const unassignedActive = (summary?.chats ?? [])
          .filter((c) => c.projectId === null && !c.dmAgent && !c.archived)
          .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false));
        const filteredUnassigned = innerFilter
          ? unassignedActive.filter((c) => c.title.toLowerCase().includes(innerFilter))
          : unassignedActive;
        const unassignedArchived = (summary?.chats ?? []).filter(
          (c) => c.projectId === null && !c.dmAgent && c.archived,
        );
        const totalPending = (summary?.chats ?? []).reduce(
          (acc, c) => acc + (!c.archived ? c.pending : 0),
          0,
        );
        const statusText = peerStatusLabel(status, peer.enabled, t);
        const dotClass = !peer.enabled
          ? "off"
          : status === "online"
            ? "online"
            : status === "connecting"
              ? "connecting"
              : status === "auth-error"
                ? "auth-error"
                : "offline";

        return (
          <div key={peer.id} className="remote-peer">
            <div
              className={`remote-peer-head${peerMenuOpen ? " menu-open" : ""}`}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setOpenMenu(null);
                setDeleteArm(null);
                openContextMenu(e.clientX, e.clientY, [
                  {
                    id: "rpeer-add-project", label: `＋ ${t("プロジェクトを追加")}`, disabled: !online, onSelect: () => onAddProject(peer.id),
                  },
                  {
                    id: "rpeer-toggle-collapse",
                    label: expanded ? t("折りたたむ") : t("展開する"),
                    onSelect: () => onTogglePeerCollapsed(peer.id),
                  },
                  ...(peer.enabled
                    ? [
                        {
                          id: "rpeer-reconnect",
                          label: `↻ ${t("再接続")}`,
                          onSelect: () => onReconnectPeer(peer.id),
                        },
                      ]
                    : []),
                  {
                    id: "rpeer-toggle-enabled",
                    label: peer.enabled ? `⏸ ${t("切断")}` : `▶ ${t("接続")}`,
                    onSelect: () => onTogglePeerEnabled(peer.id, !peer.enabled),
                  },
                  {
                    id: "rpeer-rename",
                    label: `✏️ ${t("名前変更")}`,
                    onSelect: () => onRenamePeer(peer.id, peer.label),
                  },
                  { type: "separator" },
                  {
                    id: "rpeer-copy-url",
                    label: t("URL をコピー"),
                    onSelect: () => onCopyText(peer.url, t("URL をコピーしました")),
                  },
                  { type: "separator" },
                  {
                    id: "rpeer-remove",
                    label: `🗑 ${t("削除")}`,
                    danger: true,
                    onSelect: async () => {
                      const ok = await confirm({
                        title: t("リモートマシンを削除"),
                        message: `「${peer.label}」${t("をリストから削除しますか？")}`,
                        confirmLabel: t("削除する"),
                        cancelLabel: t("キャンセル"),
                        danger: true,
                      });
                      if (ok) onRemovePeer(peer.id);
                    },
                  },
                ]);
              }}
            >
              <button
                type="button"
                className="mini"
                onClick={() => onTogglePeerCollapsed(peer.id)}
              >
                {expanded ? "▾" : "▸"}
              </button>
              <span className="remote-peer-ico">
                <GlobeIco size={13} />
              </span>
              <span
                className="remote-peer-label"
                title={`${peer.label} (${peer.url}) — ${statusText}${rt?.error ? `: ${rt.error}` : ""}`}
                onClick={() => onTogglePeerCollapsed(peer.id)}
              >
                {peer.label}
              </span>
              <span
                className={`remote-status-dot ${dotClass}`}
                title={rt?.error ? `${statusText}: ${rt.error}` : statusText}
                aria-label={statusText}
              />
              {totalPending > 0 && <span className="badge thread-badge">{totalPending}</span>}
              {peer.enabled && (
                <button
                  type="button"
                  className="mini remote-head-act"
                  title={t("再接続")}
                  aria-label={t("再接続")}
                  onClick={() => onReconnectPeer(peer.id)}
                >
                  ↻
                </button>
              )}
              <div className="menu-wrap" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="mini remote-head-act"
                  onClick={() => {
                    if (peerMenuOpen) {
                      setOpenMenu(null);
                      setDeleteArm(null);
                    } else {
                      setOpenMenu(peerMenuKey);
                    }
                  }}
                >
                  …
                </button>
                {peerMenuOpen && (
                  <div className="menu">
                    <button type="button" disabled={!online} onClick={() => { setOpenMenu(null); onAddProject(peer.id); }}>
                      ＋ {t("プロジェクトを追加")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        onRenamePeer(peer.id, peer.label);
                      }}
                    >
                      ✏️ {t("名前変更")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        onTogglePeerEnabled(peer.id, !peer.enabled);
                      }}
                    >
                      {peer.enabled ? `⏸ ${t("切断")}` : `▶ ${t("接続")}`}
                    </button>
                    {peer.enabled && (
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenu(null);
                          onReconnectPeer(peer.id);
                        }}
                      >
                        ↻ {t("再接続")}
                      </button>
                    )}
                    {deleteArm === peerMenuKey ? (
                      <button
                        type="button"
                        className="danger"
                        onClick={() => {
                          setOpenMenu(null);
                          setDeleteArm(null);
                          onRemovePeer(peer.id);
                        }}
                      >
                        🗑 {t("本当に削除する")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="danger"
                        onClick={() => setDeleteArm(peerMenuKey)}
                      >
                        🗑 {t("削除")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {expanded && (
              <div className="remote-peer-body">
                {!peer.enabled ? (
                  <div className="remote-peer-note">
                    <span>{t("切断中")}</span>
                    <button
                      type="button"
                      className="mini"
                      onClick={() => onTogglePeerEnabled(peer.id, true)}
                    >
                      {t("接続")}
                    </button>
                  </div>
                ) : status === "auth-error" ? (
                  <div className="remote-peer-note err">
                    <span>! {rt?.error || t("認証エラー")}</span>
                    <button
                      type="button"
                      className="mini"
                      onClick={() => onReconnectPeer(peer.id)}
                    >
                      {t("再接続")}
                    </button>
                  </div>
                ) : !summary ? (
                  <div className="remote-peer-note">
                    <span>
                      {status === "connecting" ? t("接続中…") : status === "online" ? t("読み込み中…") : t("オフライン")}
                    </span>
                    {status !== "connecting" && (
                      <button
                        type="button"
                        className="mini"
                        onClick={() => onReconnectPeer(peer.id)}
                      >
                        {t("再接続")}
                      </button>
                    )}
                  </div>
                ) : (
                  <>
                    {status !== "online" && (
                      <div className="remote-peer-note">
                        <span>{statusText}</span>
                        <button
                          type="button"
                          className="mini"
                          onClick={() => onReconnectPeer(peer.id)}
                        >
                          {t("再接続")}
                        </button>
                      </div>
                    )}
                    {archivedProjectCount > 0 && <button type="button" className="archived-toggle"
                      aria-expanded={Boolean(showArchivedProjects[peer.id])}
                      onClick={() => setShowArchivedProjects((prev) => ({ ...prev, [peer.id]: !prev[peer.id] }))}>
                      {showArchivedProjects[peer.id] ? "▾" : "▸"} {t("アーカイブ済みプロジェクト")}（{archivedProjectCount}）
                    </button>}
                    {visibleProjects.map((proj) => (
                      <RemoteProjectBlock
                        key={proj.id}
                        peerId={peer.id}
                        project={proj}
                        chats={summary.chats}
                        collapsed={Boolean(peer.collapsedProjects?.[proj.id])}
                        activeRemote={activeRemote}
                        online={online}
                        filterQuery={innerFilter}
                        agentColors={agentColors}
                        openMenu={openMenu}
                        setOpenMenu={setOpenMenu}
                        deleteArm={deleteArm}
                        setDeleteArm={setDeleteArm}
                        onToggleCollapse={() => onToggleProjectCollapsed(peer.id, proj.id)}
                        onSelectProject={() => onSelectRemoteProject(peer.id, proj.id)}
                        onProjectAction={onProjectAction}
                        onNewThread={() => onNewRemoteThread(peer.id, proj.id)}
                        onSelectChat={onSelectRemoteChat}
                        onPinChat={onPinRemoteChat}
                        onRenameChat={onRenameRemoteChat}
                        onEditParticipants={onEditRemoteParticipants}
                        onArchiveChat={onArchiveRemoteChat}
                        onDeleteChat={onDeleteRemoteChat}
                        onCopyText={onCopyText}
                        t={t}
                      />
                    ))}
                    {(!innerFilter || filteredUnassigned.length > 0) && (
                      <>
                        <div className="remote-sub-title">
                          <span>{t("スレッド（プロジェクトなし）")}</span>
                          <button
                            type="button"
                            className="mini"
                            title={t("新規スレッド")}
                            disabled={!online}
                            onClick={() => onNewRemoteThread(peer.id, null)}
                          >
                            ＋
                          </button>
                        </div>
                        {filteredUnassigned.map((c) => (
                          <RemoteThreadRow
                            key={c.id}
                            peerId={peer.id}
                            chat={c}
                            active={activeRemote?.peerId === peer.id && activeRemote.chatId === c.id}
                            online={online}
                            agentColors={agentColors}
                            menuKey={`rthread:${peer.id}:${c.id}`}
                            openMenu={openMenu}
                            setOpenMenu={setOpenMenu}
                            deleteArm={deleteArm}
                            setDeleteArm={setDeleteArm}
                            onSelect={onSelectRemoteChat}
                            onPin={onPinRemoteChat}
                            onRename={onRenameRemoteChat}
                            onParticipants={onEditRemoteParticipants}
                            onArchive={onArchiveRemoteChat}
                            onDelete={onDeleteRemoteChat}
                            onCopyText={onCopyText}
                            t={t}
                          />
                        ))}
                        {!innerFilter && unassignedArchived.length > 0 && (
                          <>
                            <button
                              type="button"
                              className="archived-toggle"
                              onClick={() =>
                                setShowArchivedByPeer((prev) => ({
                                  ...prev,
                                  [peer.id]: !prev[peer.id],
                                }))
                              }
                            >
                              {showArchivedByPeer[peer.id] ? "▾" : "▸"} {t("アーカイブ済み")}（
                              {unassignedArchived.length}）
                            </button>
                            {showArchivedByPeer[peer.id] &&
                              unassignedArchived.map((c) => (
                                <RemoteThreadRow
                                  key={c.id}
                                  peerId={peer.id}
                                  chat={c}
                                  active={
                                    activeRemote?.peerId === peer.id && activeRemote.chatId === c.id
                                  }
                                  online={online}
                                  agentColors={agentColors}
                                  menuKey={`rthread:${peer.id}:${c.id}`}
                                  openMenu={openMenu}
                                  setOpenMenu={setOpenMenu}
                                  deleteArm={deleteArm}
                                  setDeleteArm={setDeleteArm}
                                  onSelect={onSelectRemoteChat}
                                  onPin={onPinRemoteChat}
                                  onRename={onRenameRemoteChat}
                                  onParticipants={onEditRemoteParticipants}
                                  onArchive={onArchiveRemoteChat}
                                  onDelete={onDeleteRemoteChat}
                                  onCopyText={onCopyText}
                                  t={t}
                                />
                              ))}
                          </>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}

      {!q && (
        <div className="remote-add-wrap">
          <button type="button" className="remote-add-btn" onClick={onAddPeer}>
            <GlobeIco size={13} />
            <span>{t("＋ リモートマシンを追加")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
