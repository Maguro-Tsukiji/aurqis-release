import React, { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t, currentLang, tf } from "../i18n";
import { confirm } from "../confirm-dialog";
import { openContextMenu } from "../context-menu";
import type { AppModal, ChatThread, Project, UiState } from "../types";
import { AGENT_COLORS, copyTextWithToast, openFolderWithToast, pendingCount } from "../helpers";
import { FolderIco } from "./Icons";

export function ThreadRow({ c, active, pending, menuFor, setMenuFor, deleteArm, setDeleteArm, setModal, patchChat, onSelect, onArchive, onDelete, onStopSessions }: {
  c: ChatThread; active: boolean;
  menuFor: string | null; setMenuFor: (v: string | null) => void;
  deleteArm: string | null; setDeleteArm: (v: string | null) => void;
  pending?: number;
  setModal: (m: AppModal) => void;
  patchChat: (chatId: string, patch: Partial<ChatThread>) => void;
  onSelect: (id: string) => void;
  onArchive: (id: string, archived: boolean) => void;
  onDelete: (id: string) => void;
  onStopSessions?: (chat: ChatThread) => void;
}) {
  const open = menuFor === c.id;
  const close = () => { setMenuFor(null); setDeleteArm(null); };
  const onThreadContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    close();
    const hasSess = Object.keys(c.sessions).length > 0;
    openContextMenu(e.clientX, e.clientY, [
      ...(!active
        ? [{ id: "thread-open", label: t("開く"), onSelect: () => onSelect(c.id) }]
        : []),
      {
        id: "thread-pin",
        label: c.pinned ? `📌 ${t("ピン留めを外す")}` : `📌 ${t("ピン留め")}`,
        onSelect: () => patchChat(c.id, { pinned: !c.pinned }),
      },
      {
        id: "thread-rename",
        label: `✏️ ${t("名前を変更")}`,
        onSelect: () => setModal({ kind: "renameThread", chatId: c.id }),
      },
      ...(!c.dmAgent
        ? [
            {
              id: "thread-participants",
              label: `👥 ${t("参加者を変更")}`,
              onSelect: () => setModal({ kind: "participants", chatId: c.id }),
            },
          ]
        : []),
      {
        id: "thread-archive",
        label: c.archived ? `📤 ${t("アーカイブ解除")}` : `🗄 ${t("アーカイブ")}`,
        onSelect: () => onArchive(c.id, !c.archived),
      },
      ...(hasSess && onStopSessions
        ? [
            {
              id: "thread-stop-sessions",
              label: t("セッションを終了"),
              onSelect: () => onStopSessions(c),
            },
          ]
        : []),
      { type: "separator" },
      {
        id: "thread-copy-title",
        label: t("スレッド名をコピー"),
        onSelect: () => copyTextWithToast(c.title),
      },
      {
        id: "thread-open-cwd",
        label: `📁 ${t("作業フォルダを開く")}`,
        onSelect: () => openFolderWithToast(c.cwd),
      },
      {
        id: "thread-copy-cwd",
        label: t("作業フォルダのパスをコピー"),
        onSelect: () => copyTextWithToast(c.cwd, t("パスをコピーしました")),
      },
      { type: "separator" },
      {
        id: "thread-delete",
        label: `🗑 ${t("削除")}`,
        danger: true,
        onSelect: async () => {
          const ok = await confirm({
            title: t("スレッドを削除"),
            message: `「${c.title}」${t("を削除しますか？（参加エージェントのセッションも終了します）")}`,
            confirmLabel: t("削除する"),
            cancelLabel: t("キャンセル"),
            danger: true,
          });
          if (ok) onDelete(c.id);
        },
      },
    ]);
  };
  return (
    <div className={`thread thread-row ${active ? "on" : ""} ${open ? "menu-open" : ""}`} title={c.title} onClick={() => onSelect(c.id)} onContextMenu={onThreadContextMenu}>
      <span className="thread-dot" style={{ background: c.dmAgent ? (AGENT_COLORS[c.dmAgent] ?? "#666") : "#6c6ce5" }} />
      {c.pinned && <span className="pin-mark">📌</span>}
      <span className="thread-title">{c.title}</span>
      {!!pending && pending > 0 && <span className="badge thread-badge">{pending}</span>}
      <div className="menu-wrap" onClick={(e) => e.stopPropagation()}>
        <button className="mini dots" onClick={() => (open ? close() : setMenuFor(c.id))}>…</button>
        {open && (
          <div className="menu">
            <button onClick={() => { close(); patchChat(c.id, { pinned: !c.pinned }); }}>{c.pinned ? t("📌 ピン留めを外す") : t("📌 ピン留め")}</button>
            <button onClick={() => { close(); setModal({ kind: "renameThread", chatId: c.id }); }}>{t("✏️ 名前を変更")}</button>
            {!c.dmAgent && <button onClick={() => { close(); setModal({ kind: "participants", chatId: c.id }); }}>{t("👥 参加者を変更")}</button>}
            <button onClick={() => { close(); onArchive(c.id, !c.archived); }}>{c.archived ? t("📤 アーカイブ解除") : t("🗄 アーカイブ")}</button>
            {deleteArm === c.id
              ? <button className="danger" onClick={() => { close(); onDelete(c.id); }}>{t("🗑 本当に削除する")}</button>
              : <button className="danger" onClick={() => setDeleteArm(c.id)}>{t("🗑 削除")}</button>}
          </div>
        )}
      </div>
    </div>
  );
}

export function ProjectBlock({ p, ui, setUi, menuFor, setMenuFor, setModal, threadMenuFor, setThreadMenuFor, deleteArm, setDeleteArm, patchChat, onArchiveChat, onDeleteChat, onStopSessions, onSelectChat, onSelectProject, onNewThread, activeChatId, filterQuery }: {
  p: Project; ui: UiState; setUi: React.Dispatch<React.SetStateAction<UiState>>;
  menuFor: string | null; setMenuFor: (v: string | null) => void;
  setModal: (m: AppModal) => void; onSelectChat: (id: string) => void; onSelectProject: () => void; onNewThread: () => void;
  threadMenuFor: string | null; setThreadMenuFor: (v: string | null) => void;
  deleteArm: string | null; setDeleteArm: (v: string | null) => void;
  patchChat: (chatId: string, patch: Partial<ChatThread>) => void;
  onArchiveChat: (id: string, archived: boolean) => void;
  onDeleteChat: (id: string) => void;
  onStopSessions?: (chat: ChatThread) => void;
  activeChatId?: string | null;
  filterQuery?: string;
}) {
  const [showArchived, setShowArchived] = useState(false);
  const q = (filterQuery ?? "").trim().toLowerCase();
  const threads = ui.chats.filter((c) => c.projectId === p.id);
  const allVisibleThreads = threads.filter((c) => !c.archived)
    .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false));
  const archivedThreads = threads.filter((c) => c.archived);
  const projMatched = !q || p.name.toLowerCase().includes(q) || p.folder.toLowerCase().includes(q);
  const visibleThreads = !q || projMatched
    ? allVisibleThreads
    : allVisibleThreads.filter((c) => c.title.toLowerCase().includes(q));
  if (q && !projMatched && visibleThreads.length === 0) return null;
  const expanded = q ? true : !p.collapsed;
  const dragStart = (e: React.DragEvent) => { e.dataTransfer.setData("text/project-id", p.id); };
  const drop = (e: React.DragEvent) => {
    e.preventDefault();
    const fromId = e.dataTransfer.getData("text/project-id");
    if (!fromId || fromId === p.id) return;
    setUi((prev) => {
      const list = [...prev.projects];
      const from = list.findIndex((x) => x.id === fromId); const to = list.findIndex((x) => x.id === p.id);
      const [moved] = list.splice(from, 1); list.splice(to, 0, moved);
      return { ...prev, projects: list };
    });
  };
  const onProjContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuFor(null);
    openContextMenu(e.clientX, e.clientY, [
      {
        id: "proj-open-ws",
        label: t("ワークスペースを開く"),
        onSelect: onSelectProject,
      },
      {
        id: "proj-new-thread",
        label: t("このプロジェクトで新規スレッド"),
        onSelect: onNewThread,
      },
      { type: "separator" },
      {
        id: "proj-open-folder",
        label: t("フォルダを開く"),
        onSelect: () => openFolderWithToast(p.folder),
      },
      {
        id: "proj-memory",
        label: t("プロジェクトメモリ"),
        onSelect: () => setModal({ kind: "memory", projectId: p.id }),
      },
      {
        id: "proj-rename",
        label: `✏️ ${t("名前変更")}`,
        onSelect: () => setModal({ kind: "rename", projectId: p.id }),
      },
      {
        id: "proj-copy-path",
        label: t("パスをコピー"),
        onSelect: () => copyTextWithToast(p.folder, t("パスをコピーしました")),
      },
      { type: "separator" },
      {
        id: "proj-archive",
        label: `🗄 ${t("アーカイブ")}`,
        onSelect: () => setUi((prev) => ({ ...prev, projects: prev.projects.map((x) => (x.id === p.id ? { ...x, archived: true } : x)) })),
      },
      {
        id: "proj-delete",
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
  };
  return (
    <div className="proj" draggable onDragStart={dragStart} onDragOver={(e) => e.preventDefault()} onDrop={drop}>
      <div className="proj-row" onContextMenu={onProjContextMenu}>
        <button className="mini" onClick={() => setUi((prev) => ({ ...prev, projects: prev.projects.map((x) => (x.id === p.id ? { ...x, collapsed: !x.collapsed } : x)) }))}>{expanded ? "▾" : "▸"}</button>
        <span className="proj-folder"><FolderIco size={15} /></span>
        <span className="proj-name clickable" title={tf("{folder}（クリックでワークスペース切替）", { folder: p.folder })} onClick={onSelectProject}>{p.name}</span>
        <button className="mini" title={t("このプロジェクトで新規スレッド")} onClick={onNewThread}>＋</button>
        <div className="menu-wrap">
          <button className="mini" onClick={() => setMenuFor(menuFor === p.id ? null : p.id)}>…</button>
          {menuFor === p.id && (
            <div className="menu">
              <button onClick={() => { setMenuFor(null); setModal({ kind: "rename", projectId: p.id }); }}>{t("名前変更")}</button>
              <button onClick={() => { setMenuFor(null); void invoke("open_folder", { path: p.folder }).catch(() => undefined); }}>{t("フォルダを開く")}</button>
              <button onClick={() => { setMenuFor(null); setModal({ kind: "memory", projectId: p.id }); }}>{t("プロジェクトメモリ")}</button>
              <button onClick={() => { setMenuFor(null); setUi((prev) => ({ ...prev, projects: prev.projects.map((x) => (x.id === p.id ? { ...x, archived: true } : x)) })); }}>{t("アーカイブ")}</button>
              <button onClick={() => { setMenuFor(null); setUi((prev) => ({ ...prev, projects: prev.projects.filter((x) => x.id !== p.id), chats: prev.chats.map((c) => (c.projectId === p.id ? { ...c, projectId: null } : c)) })); }}>{t("削除")}</button>
            </div>
          )}
        </div>
      </div>
      {expanded && (
        <div className="threads">
          {visibleThreads.map((c) => (
            <ThreadRow key={c.id} c={c} active={c.id === (activeChatId === undefined ? ui.activeChatId : activeChatId)} pending={pendingCount(ui, c.id)}
              menuFor={threadMenuFor} setMenuFor={setThreadMenuFor}
              deleteArm={deleteArm} setDeleteArm={setDeleteArm}
              setModal={setModal} patchChat={patchChat}
              onSelect={onSelectChat} onArchive={onArchiveChat} onDelete={onDeleteChat}
              onStopSessions={onStopSessions} />
          ))}
          {visibleThreads.length === 0 && <div className="dim small">{t("スレッドなし")}</div>}
          {!q && archivedThreads.length > 0 && (
            <>
              <button className="archived-toggle" onClick={() => setShowArchived((v) => !v)}>
                {showArchived ? "▾" : "▸"} {tf("アーカイブ済み（{n}）", { n: archivedThreads.length })}
              </button>
              {showArchived && archivedThreads.map((c) => (
                <ThreadRow key={c.id} c={c} active={c.id === (activeChatId === undefined ? ui.activeChatId : activeChatId)} pending={pendingCount(ui, c.id)}
                  menuFor={threadMenuFor} setMenuFor={setThreadMenuFor}
                  deleteArm={deleteArm} setDeleteArm={setDeleteArm}
                  setModal={setModal} patchChat={patchChat}
                  onSelect={onSelectChat} onArchive={onArchiveChat} onDelete={onDeleteChat}
                  onStopSessions={onStopSessions} />
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
