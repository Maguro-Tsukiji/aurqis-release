import { useEffect, useMemo, useState } from "react";
import { t } from "../i18n";
import type { FileChange, Msg, ThreadRun } from "../types";
import { conversationOverview, type OverviewFile, type WorktreeSnapshot } from "../conversation-overview";
import type { OpenProjectFile } from "../project-files";
import { invokeOnTarget } from "../remote/rpc";

export function ConversationOverview({ chatId, root, peerId, messages, runs, busy, openFile, openUrl, openTasks, openDiff }: {
  chatId: string; root: string; peerId: string | null; messages: Msg[]; runs: ThreadRun[]; busy: string[];
  openFile: OpenProjectFile; openUrl: (url:string)=>void; openTasks: ()=>void; openDiff: ()=>void;
}) {
  const [snapshots, setSnapshots] = useState<Record<string, WorktreeSnapshot>>({});
  const worktrees = useMemo(() => {
    const needed = new Map<string,string>();
    for (const m of messages) {
      if (m.chatId !== chatId) continue;
      if (m.changedFiles?.length && m.sessionId) needed.set(m.sessionId, m.id);
      if (m.changes) {
        if (m.changes.fileChanges || m.changes.decision) needed.delete(m.changes.sessionId);
        else needed.set(m.changes.sessionId, m.id);
      }
    }
    return JSON.stringify([...needed]);
  }, [messages, chatId]);
  useEffect(() => {
    let live = true;
    const ids: [string,string][] = JSON.parse(worktrees);
    if (ids.length) {
      void Promise.all(ids.map(async ([id]) => {
        try { return [id, await invokeOnTarget<WorktreeSnapshot>(peerId, "worktree_status", {sessionId:id})] as const; }
        catch { return [id, {}] as const; }
      })).then(rows => { if (live) setSnapshots(Object.fromEntries(rows)); });
    } else setSnapshots({});
    return () => { live = false; };
  }, [peerId, chatId, worktrees]);
  const overview = useMemo(() => conversationOverview(chatId,root,messages,snapshots), [chatId,root,messages,snapshots]);
  const currentPaths = useMemo(
    () => JSON.stringify(overview.files.filter(file => file.root === root && file.liveRevision).map(file => [file.path, file.liveRevision])),
    [overview.files, root],
  );
  const [current, setCurrent] = useState<{key: string; counts: Map<string,FileChange>}>();
  const scope = useMemo(() => JSON.stringify([peerId,root,chatId,currentPaths]), [peerId,root,chatId,currentPaths]);
  useEffect(() => {
    let live = true;
    const paths = (JSON.parse(currentPaths) as [string,string][]).map(([path]) => path);
    if (!root || !paths.length) return;
    void (async () => {
      const counts = new Map<string,FileChange>();
      for (let start = 0; live && start < paths.length; start += 64) {
        const measured = await invokeOnTarget<FileChange[]>(peerId, "project_file_changes", {root, paths: paths.slice(start,start + 64)});
        for (const file of measured) counts.set(file.path,file);
      }
      if (live) setCurrent({key:scope,counts});
    })().catch(() => { /* Already recorded paths remain visible offline. */ });
    return () => { live = false; };
  }, [peerId,root,scope,currentPaths]);
  const files = useMemo(() => overview.files.map(file => {
    const latest = file.liveRevision && current?.key === scope ? current.counts.get(file.path) : undefined;
    return latest ? { ...file,...latest } : file;
  }), [overview.files, current, scope]);
  const documents = useMemo(
    () => files.filter(f => /\.(?:md|markdown|mdown)$/i.test(f.path) && !f.removed && !f.unavailable),
    [files],
  );
  const currentRuns = runs.filter(run => run.chatId === chatId && run.phase !== "done");
  function fileButton(file: OverviewFile) {
    const key = JSON.stringify([file.root,file.path]);
    return <button className="pf-overview-row" type="button" key={key} title={file.liveRevision ? file.path + " · " + t("現在の作業差分") : file.path} onClick={() => {
      if (file.removed || file.unavailable) openDiff();
      else openFile({ root:file.root, path:file.path, peerId });
    }}><span>{file.path}</span>{file.added !== null && <small className="pf-add">+{file.added}</small>}
      {file.deleted !== null && <small className="pf-del">−{file.deleted}</small>}
      {file.unavailable && <small>{t("破棄済み")}</small>}{file.removed && <small>{t("削除済み")}</small>}
    </button>;
  }
  return <section className="pf-overview">
    <h3>{t("この会話の変更")}</h3>
    {files.length ? files.map(fileButton) : <p>{t("変更の記録はありません")}</p>}
    <h3>{t("生成ドキュメント")}</h3>
    {documents.length ? documents.map(fileButton) : <p>{t("ドキュメントの記録はありません")}</p>}
    <h3>{t("共有リンク")}</h3>
    {overview.urls.length ? overview.urls.map(url => <button className="pf-overview-row" type="button" key={url}
      title={url} onClick={() => openUrl(url)}><span>{url}</span></button>) : <p>{t("共有リンクはありません")}</p>}
    <h3>{t("実行中のタスク")}</h3>
    {currentRuns.map(run => {
      const live = run.tasks.filter(task => task.status === "running" || task.status === "queued");
      return <div key={run.id}>{live.length ? live.map((task,index) => <button type="button" className="pf-overview-row" key={index} onClick={openTasks}>
        <span>{task.title}</span><small>{t(task.status === "running" ? "実行中" : "待機中")}</small></button>)
        : <button type="button" className="pf-overview-row" onClick={openTasks}>{run.request || run.approach}</button>}</div>;
    })}
    {busy.map((agent, index) => <button className="pf-overview-row" key={index} type="button" onClick={openTasks}>{agent} · {t("応答中")}</button>)}
    {!currentRuns.length && !busy.length && <p>{t("実行中のタスクはありません")}</p>}
  </section>;
}
