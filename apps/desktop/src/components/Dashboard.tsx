import { isFailureNote } from "../stored-text";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { currentLang, t } from "../i18n";
import { openContextMenu } from "../context-menu";
import type { AdapterInfo, AvatarFrame, ChatThread, DescribeResult, UiState } from "../types";
import { adapterIdOf, nowTime } from "../helpers";
import { AgentAvatar, FolderIco } from "./Icons";

export function Dashboard({ ui, adapters, describes, agentName, agentStatus, dotStatus, dotTitle, avatars, avatarFrames, pending, busy, onOpenDm, onSwitchWs, onOpenChat, onNewThread, onAddProject, onHireAgent, onOpenFolder, onCopyText, onOpenAgentSettings, onArchiveProject, onPinThread, onRenameThread, onArchiveThread, onDeleteThread }: {
  ui: UiState; adapters: AdapterInfo[]; describes: Record<string, DescribeResult>; avatars: Record<string, string>; avatarFrames: Record<string, AvatarFrame>;
  agentName: (id: string) => string; agentStatus: (id: string) => "busy" | "idle" | "unknown";
  dotStatus: (id: string) => "ok" | "low" | "out" | "unknown"; dotTitle: (id: string) => string;
  pending: { chat: ChatThread; labels: string[] }[];
  busy: Record<string, boolean>;
  onOpenDm: (id: string) => void; onSwitchWs: (ws: string) => void; onOpenChat: (id: string) => void; onAddProject: () => void; onNewThread: () => void; onHireAgent: () => void;
  onOpenFolder: (path: string) => void;
  onCopyText: (text: string, label?: string) => void;
  onOpenAgentSettings: () => void;
  onArchiveProject: (projectId: string) => void;
  onPinThread: (chatId: string, pinned: boolean) => void;
  onRenameThread: (chatId: string) => void;
  onArchiveThread: (chatId: string, archived: boolean) => void;
  onDeleteThread: (chat: ChatThread) => void;
}) {
  const [gitCounts, setGitCounts] = useState<Record<string, number | null>>({});
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const entries = await Promise.all(
        ui.projects.map(async (p): Promise<[string, number | null]> => {
          try {
            const s = await invoke<string>("git_status", { cwd: p.folder });
            return [p.id, s.split("\n").filter((l) => l.trim() && !l.startsWith("##")).length];
          } catch {
            return [p.id, null];
          }
        }),
      );
      if (!cancelled) setGitCounts(Object.fromEntries(entries));
    })();
    return () => { cancelled = true; };
  }, [ui.projects]);

  const isEn = currentLang() === "en";
  const lastTs = (chatId: string): number => {
    let ts = 0;
    for (const m of ui.messages) if (m.chatId === chatId && m.ts > ts) ts = m.ts;
    return ts;
  };
  const preview = (chatId: string): string => {
    const ms = ui.messages.filter((m) => m.chatId === chatId && (m.kind === "agent" || m.kind === "user"));
    if (!ms.length) return t("（まだメッセージなし）");
    const last = ms[ms.length - 1];
    return (
      last.text.slice(0, 60) ||
      (last.attachments?.length ? `🖼 ${last.attachments[0].name}` : "") ||
      (last.files?.length ? `📄 ${last.files[0].name}` : "") ||
      t("（まだメッセージなし）")
    );
  };
  const projectName = (c: ChatThread): string => c.dmAgent ? "DM" : c.projectId ? (ui.projects.find((p) => p.id === c.projectId)?.name ?? "?") : t("ホーム");

  // Per-thread status for the state list: pending approvals win,
  // then a live turn, then the last turn's failure (a system line
  // starting with 失敗: that no later post has superseded), then
  // settled. Elapsed time rides along so a stalled thread is visible
  // at a glance.
  type ThreadStatus = { key: "pending" | "busy" | "error" | "done" | "new"; label: string; detail?: string };
  const threadStatus = (c: ChatThread): ThreadStatus => {
    const pend = pending.find((p) => p.chat.id === c.id);
    if (pend) return { key: "pending", label: t("承認待ち"), detail: pend.labels.join(" / ") };
    const busyAgents = Object.keys(busy)
      .filter((k) => busy[k] && k.startsWith(`${c.id}:`))
      .map((k) => agentName(k.slice(c.id.length + 1)));
    if (busyAgents.length) {
      return {
        key: "busy",
        label: t("進行中"),
        detail: isEn ? `${busyAgents.join(", ")} responding` : `${busyAgents.join("、")} が応答中`,
      };
    }
    let lastPost = 0;
    let lastFail = 0;
    let lastFailText = "";
    for (const m of ui.messages) {
      if (m.chatId !== c.id) continue;
      if (m.kind === "agent" || m.kind === "user") { if (m.ts > lastPost) lastPost = m.ts; }
      if (isFailureNote(m)) { if (m.ts > lastFail) { lastFail = m.ts; lastFailText = m.text; } }
    }
    if (lastFail > lastPost) return { key: "error", label: t("エラー"), detail: lastFailText.slice(0, 60) };
    if (lastPost > 0) return { key: "done", label: t("完了") };
    return { key: "new", label: t("未開始") };
  };
  const ago = (ts: number): string => {
    if (!ts) return "";
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return t("たった今");
    if (s < 3600) return isEn ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 60)}分前`;
    if (s < 86400) return isEn ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 3600)}時間前`;
    return isEn ? `${Math.floor(s / 86400)}d ago` : `${Math.floor(s / 86400)}日前`;
  };
  const allThreads = [...ui.chats]
    .map((c) => ({ c, t: Math.max(lastTs(c.id), c.createdAt), st: threadStatus(c) }))
    .sort((a, b) => b.t - a.t);
  const statusCounts = allThreads.reduce<Record<string, number>>((acc, x) => ({ ...acc, [x.st.key]: (acc[x.st.key] ?? 0) + 1 }), {});
  const pendingTotalCount = pending.reduce((n, p) => n + p.labels.length, 0);

  const connected = adapters.filter((a) => agentStatus(a.id) !== "unknown").length;
  const steps = [
    { done: connected > 0, title: t("エージェントを接続する"), hint: t("Claude Code や Codex などの CLI をこの PC に入れてログインしておくと、自動で見つかります。"), action: t("エージェント設定"), run: onOpenAgentSettings },
    { done: ui.projects.length > 0, title: t("プロジェクトを追加する"), hint: t("エージェントに作業させたいフォルダを選びます。"), action: t("プロジェクトを追加"), run: onAddProject },
    { done: ui.chats.length > 0, title: t("最初のスレッドを作る"), hint: t("参加するエージェントを選んで、やりたいことを送ります。"), action: t("新規スレッド"), run: onNewThread },
  ];
  const nextStep = steps.findIndex((s) => !s.done);

  return (
    <div className="dashboard">
      {ui.chats.length === 0 && (
        <section className="start" aria-labelledby="start-title">
          <h2 className="dash-h" id="start-title">{t("はじめかた")}</h2>
          <ol className="start-steps">
            {steps.map((s, i) => (
              <li key={s.title} className={s.done ? "done" : i === nextStep ? "next" : undefined}>
                <span className="start-mark" aria-hidden="true">{s.done ? "✓" : i + 1}</span>
                <span className="start-text"><strong>{s.title}</strong>{s.done && <span className="sr-only">{t("完了")}</span>}<span className="dim small">{s.hint}</span></span>
                {!s.done && <button type="button" className="dash-btn" onClick={s.run}>{s.action}</button>}
              </li>
            ))}
          </ol>
        </section>
      )}
      {pending.length > 0 && (
        <>
          <h2 className="dash-h">{isEn ? `${t("対応待ち")} (${pendingTotalCount})` : `対応待ち（${pendingTotalCount}件）`}</h2>
          <div className="dash-pending">
            {pending.map(({ chat, labels }) => (
              <button
                key={chat.id}
                className="dash-recent-row"
                onClick={() => onOpenChat(chat.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openContextMenu(e.clientX, e.clientY, [
                    { id: "dash-pend-open", label: t("開く"), onSelect: () => onOpenChat(chat.id) },
                    { id: "dash-pend-copy", label: t("スレッド名をコピー"), onSelect: () => onCopyText(chat.title) },
                  ]);
                }}
              >
                <span className="badge">{labels.length}</span>
                <span className="dash-recent-main">
                  <span className="dash-recent-title">{chat.title} <span className="dim">― {projectName(chat)}</span></span>
                  <span className="dash-recent-preview">{labels.join(" / ")}</span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
      <h2 className="dash-h">{t("エージェント")} <button className="mini" onClick={onHireAgent}>＋ {t("追加")}</button></h2>
      <div className="dash-grid">
        {adapters.map((a) => (
          <div
            key={a.id}
            className="dash-card"
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              openContextMenu(e.clientX, e.clientY, [
                { id: "dash-agent-dm", label: `💬 ${t("チャットを開く")}`, onSelect: () => onOpenDm(a.id) },
                { id: "dash-agent-settings", label: `⚙️ ${t("エージェント設定")}`, onSelect: onOpenAgentSettings },
                { type: "separator" },
                { id: "dash-agent-copy-id", label: t("ID をコピー"), onSelect: () => onCopyText(a.id) },
              ]);
            }}
          >
            <div className="dash-card-head">
              <AgentAvatar id={a.id} label={agentName(a.id)} avatars={avatars} frames={avatarFrames} />
              <span className="dash-card-title">{agentName(a.id)}</span>
              <span className={`dot ${dotStatus(a.id)}`} title={dotTitle(a.id)} />
            </div>
            <div className="dash-meta">
              {agentStatus(a.id) === "busy" ? t("応答中") : agentStatus(a.id) === "idle" ? t("接続OK") : t("未確認")}
              {describes[adapterIdOf(ui, a.id)]?.models
                ? isEn
                  ? ` · ${describes[adapterIdOf(ui, a.id)].models!.length} models`
                  : ` ・ モデル ${describes[adapterIdOf(ui, a.id)].models!.length}件`
                : ""}
              {describes[adapterIdOf(ui, a.id)]?.capabilities
                ? isEn
                  ? ` · ${Object.values(describes[adapterIdOf(ui, a.id)].capabilities!).filter(Boolean).length} features`
                  : ` ・ 機能 ${Object.values(describes[adapterIdOf(ui, a.id)].capabilities!).filter(Boolean).length}件`
                : ""}
            </div>
            <button className="dash-btn" onClick={() => onOpenDm(a.id)}>{t("チャットを開く")}</button>
          </div>
        ))}
      </div>

      <h2 className="dash-h">{isEn ? "Projects" : "プロジェクト"} <button className="mini" onClick={onAddProject}>＋ {t("追加")}</button></h2>
      <div className="dash-grid">
        {ui.projects.filter((p) => !p.archived).map((p) => (
          <div
            key={p.id}
            className="dash-card clickable"
            onClick={() => onSwitchWs(p.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              openContextMenu(e.clientX, e.clientY, [
                { id: "dash-proj-open", label: t("ワークスペースを開く"), onSelect: () => onSwitchWs(p.id) },
                { id: "dash-proj-folder", label: `📁 ${t("フォルダを開く")}`, onSelect: () => onOpenFolder(p.folder) },
                { id: "dash-proj-copy", label: t("パスをコピー"), onSelect: () => onCopyText(p.folder, t("パスをコピーしました")) },
                { type: "separator" },
                { id: "dash-proj-archive", label: `🗄 ${t("アーカイブ")}`, onSelect: () => onArchiveProject(p.id) },
              ]);
            }}
            title={t("ワークスペースを開く")}
          >
            <div className="dash-card-head"><span className="dash-card-title"><FolderIco size={15} /> {p.name}</span></div>
            <div className="dash-meta">{p.folder}</div>
            <div className="dash-meta">
              {isEn
                ? `${ui.chats.filter((c) => c.projectId === p.id).length} threads`
                : `スレッド ${ui.chats.filter((c) => c.projectId === p.id).length}件`}
              {gitCounts[p.id] === null
                ? isEn ? " · git unavailable" : " ・ git未確認"
                : gitCounts[p.id] !== undefined
                  ? isEn ? ` · ${gitCounts[p.id]} uncommitted` : ` ・ 未コミット変更 ${gitCounts[p.id]}件`
                  : isEn ? " · checking git…" : " ・ git確認中…"}
            </div>
          </div>
        ))}
        {ui.projects.filter((p) => !p.archived).length === 0 && <p className="dim">{t("プロジェクトがありません")}</p>}
      </div>

      <h2 className="dash-h">{t("スレッドの状態")}</h2>
      <div className="dash-status-summary">
        {(["busy", "pending", "error", "done", "new"] as const).filter((k) => statusCounts[k]).map((k) => (
          <span key={k} className={`status-chip st-${k}`}>{k === "busy" ? t("進行中") : k === "pending" ? t("承認待ち") : k === "error" ? t("エラー") : k === "done" ? t("完了") : t("未開始")} {statusCounts[k]}</span>
        ))}
      </div>
      <div className="dash-recent">
        {allThreads.map(({ c, t: lastAt, st }) => (
          <button
            key={c.id}
            className="dash-recent-row"
            onClick={() => onOpenChat(c.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              openContextMenu(e.clientX, e.clientY, [
                { id: "dash-thread-open", label: t("開く"), onSelect: () => onOpenChat(c.id) },
                { id: "dash-thread-pin", label: c.pinned ? `📌 ${t("ピン留めを外す")}` : `📌 ${t("ピン留め")}`, onSelect: () => onPinThread(c.id, !c.pinned) },
                { id: "dash-thread-rename", label: `✏️ ${t("名前を変更")}`, onSelect: () => onRenameThread(c.id) },
                { id: "dash-thread-archive", label: c.archived ? `📤 ${t("アーカイブ解除")}` : `🗄 ${t("アーカイブ")}`, onSelect: () => onArchiveThread(c.id, !c.archived) },
                { type: "separator" },
                { id: "dash-thread-copy", label: t("スレッド名をコピー"), onSelect: () => onCopyText(c.title) },
                { id: "dash-thread-cwd", label: `📁 ${t("作業フォルダを開く")}`, onSelect: () => onOpenFolder(c.cwd) },
                { type: "separator" },
                { id: "dash-thread-delete", label: `🗑 ${t("削除")}`, danger: true, onSelect: () => onDeleteThread(c) },
              ]);
            }}
          >
            <span className={`status-chip st-${st.key}`}>{st.label}</span>
            <span className="dash-recent-main">
              <span className="dash-recent-title">{c.title} <span className="dim">― {projectName(c)}</span></span>
              <span className="dash-recent-preview">{st.detail ?? preview(c.id)}</span>
            </span>
            <span className="dim small">{lastAt ? (isEn ? `${nowTime(lastAt)} (${ago(lastAt)})` : `${nowTime(lastAt)}（${ago(lastAt)}）`) : ""}</span>
          </button>
        ))}
        {allThreads.length === 0 && <p className="dim">{t("まだスレッドがありません。タブバーの＋から作成できます。")}</p>}
      </div>
    </div>
  );
}
