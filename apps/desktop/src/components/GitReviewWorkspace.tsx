import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirm } from "../confirm-dialog";
import { openContextMenu } from "../context-menu";
import { agentEditTurns } from "../diff-review";
import { copyTextWithToast, openLocalPathWithToast } from "../helpers";
import { t } from "../i18n";
import { invokeOnTarget } from "../remote/rpc";
import type { Msg } from "../types";
import { ReviewDiff, type ReviewDestination } from "./ReviewDiff";
import "./GitReviewWorkspace.css";

type Section = "staged" | "unstaged" | "untracked" | "branch";
type Entry = { path: string; section: Section; status: string };
type Snapshot = { root: string; prefix: string; branch: string; branches: string[]; defaultBase: string | null; files: Entry[]; revision: string; canCommit?: boolean };
type FileEntry = Entry & { cwd: string; root: string; origin?: string; base?: string };
type Patch = { patch: string; fingerprint: string | null; hiddenLines: number };
type RetryPush = { kind: "push"; commit: string; branch: string };
type Action = RetryPush | { kind: "stage" | "unstage"; path: string } | { kind: "discard"; path: string; fingerprint: string }
  | { kind: "commit"; message: string; amend: boolean; push: boolean; revision: string };
type Mode = "uncommitted" | "branch" | "agent";

function label(section: Section) {
  return section === "staged" ? t("ステージ済み") : section === "branch" ? t("ブランチ差分") : t("未ステージ");
}
function fileKey(file: FileEntry) { return JSON.stringify([file.cwd, file.section, file.path]); }
function matchesAgentFile(path: string, snap: Snapshot, reported: Set<string>) {
  return reported.has(path.slice(snap.prefix.length)) && path.startsWith(snap.prefix)
    || reported.has(snap.root.replace(/\\/g, "/") + "/" + path);
}

// Expanding or searching every file can exceed the host's concurrent RPC limit.
function reviewQueue() {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async function schedule<T>(job: () => Promise<T>): Promise<T> {
    if (running < 4) running++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await job(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

interface ReviewFileProps extends ReviewDestination {
  schedule: ReturnType<typeof reviewQueue>;
  peerId: string | null;
  file: FileEntry; fileId: string; open: boolean; onToggle: (id: string, nextOpen: boolean) => void; split: boolean; query: string; whitespace: boolean;
  base?: string; version: number; canMutate: boolean; busy: boolean; active: boolean;
  run: (action: Action) => void; ask?: (path: string) => void;
}

const ReviewFile = React.memo(function ReviewFile({ file, fileId, open, onToggle, peerId, schedule, split, query, whitespace, base, version, canMutate, busy, active, run, ask, ...destination }: ReviewFileProps) {
  const [context, setContext] = useState(3);
  const [result, setResult] = useState<{ key: string; data?: Patch; error?: string }>();
  const fetch = active && (open || !!query);
  const key = JSON.stringify([peerId, file.cwd, file.path, file.section, base, whitespace, context, version]);
  useEffect(() => {
    if (!fetch) return;
    let live = true;
    void schedule(async () => {
      if (!live) return;
      try {
        const data = await invokeOnTarget<Patch>(peerId, "git_review_patch", {
          cwd: file.cwd, options: { path: file.path, section: file.section, base, ignoreWhitespace: whitespace, context }
        });
        if (live) setResult({ key, data });
      } catch (error) {
        if (live) setResult({ key, error: String(error) });
      }
    });
    return () => { live = false; };
  }, [key, fetch, peerId, schedule, file.cwd, file.path, file.section, base, whitespace, context, version]);
  const patch = result?.key === key ? result.data : undefined;
  const error = result?.key === key ? result.error : null;
  const searchHit = useMemo(() => {
    if (!query) return false;
    const needle = query.toLocaleLowerCase();
    return file.path.toLocaleLowerCase().includes(needle)
      || Boolean(patch?.patch.toLocaleLowerCase().includes(needle));
  }, [file.path, patch?.patch, query]);
  if (query && patch && !searchHit) return null;
  const expanded = open || searchHit;
  const displayed = patch ?? result?.data;
  return <section className="review-file">
    <div className="review-file-head" onContextMenu={event => {
      event.preventDefault(); event.stopPropagation();
      openContextMenu(event.clientX, event.clientY, [
        ...(!peerId ? [{ label: t("ファイルを開く"), onSelect: () => openLocalPathWithToast(file.path, file.root) }, { label: t("フォルダ内で表示"), onSelect: () => openLocalPathWithToast(file.path, file.root, true) }] : []),
        { label: t("パスをコピー"), onSelect: () => copyTextWithToast(file.path, t("パスをコピーしました")) },
        ...(ask ? [{ label: t("このファイルについて質問"), onSelect: () => ask(file.path) }] : []),
      ]);
    }}>
      <button className="review-file-toggle" aria-expanded={expanded} onClick={() => onToggle(fileId, !open)} title={file.path}>
        <span aria-hidden="true">{expanded ? "▾" : "▸"}</span> <code>{file.status}</code> {file.path}
      </button>
      {canMutate && <>
        <button type="button" disabled={busy} aria-label={file.section === "staged" ? t("ステージから戻す") : t("ステージする")}
          title={file.section === "staged" ? t("ステージから戻す") : t("ステージする")}
          onClick={() => run({ kind: file.section === "staged" ? "unstage" : "stage", path: file.path })}>{file.section === "staged" ? "−" : "+"}</button>
        {file.section !== "staged" && <button disabled={busy || whitespace || !patch?.fingerprint} title={whitespace ? t("破棄するには空白変更を表示してください") : t("差分を開いて確認してから破棄します")}
          onClick={() => { if (patch?.fingerprint) run({ kind: "discard", path: file.path, fingerprint: patch.fingerprint }); }}>{t("破棄")}</button>}
      </>}
    </div>
    {expanded && !patch && <p role={error ? "alert" : "status"}>{error || t("読み込み中…")}</p>}
    {expanded && displayed && (
      <>
        <ReviewDiff diff={displayed.patch} hidden={!active || !patch} loading={!patch} split={split} query={query} {...destination} onContextMenu={event => {
          event.preventDefault(); event.stopPropagation();
          const sel = window.getSelection()?.toString();
          openContextMenu(event.clientX, event.clientY, [
            ...(sel ? [{ label: t("選択テキストをコピー"), onSelect: () => copyTextWithToast(sel) }] : []),
            { label: t("差分をすべてコピー"), onSelect: () => copyTextWithToast(displayed.patch) },
          ]);
        }} />
        {patch && patch.hiddenLines > 0 && context < 100000 && <button className="review-more" onClick={() => setContext(c => Math.min(100000, c + Math.min(patch.hiddenLines, 30)))}>
          ＋ {Math.min(patch.hiddenLines, 30)} {t("行のコンテキストを展開")}</button>}
      </>)}
  </section>;
});

function ReviewCommitForm({ staged, busy, revision, resetSeq, onCommit }: {
  staged: FileEntry[]; busy: boolean; revision: string; resetSeq: number;
  onCommit: (action: Action) => void;
}) {
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [push, setPush] = useState(false);
  useEffect(() => {
    if (resetSeq === 0) return;
    setMessage("");
    setAmend(false);
    setPush(false);
  }, [resetSeq]);
  function suggestMessage() {
    const first = staged[0];
    if (!first) return;
    const verb = first.status === "A" ? "Add" : first.status === "D" ? "Remove" : "Update";
    setMessage(staged.length === 1 ? `${verb} ${first.path}` : `Update ${first.path} (+${staged.length - 1})`);
  }
  return <form className="review-commit" onSubmit={e => { e.preventDefault(); if (message.trim()) onCommit({ kind: "commit", message, amend, push, revision }); }}>
    <input aria-label={t("コミットメッセージ")} placeholder={t("コミットメッセージ")} value={message} onChange={e => setMessage(e.target.value)} />
    <button type="button" disabled={!staged.length || busy} onClick={suggestMessage}>{t("メッセージを生成")}</button>
    <label><input type="checkbox" checked={amend} onChange={e => setAmend(e.target.checked)} /> {t("直前のコミットを修正")}</label>
    <label><input type="checkbox" checked={push} onChange={e => setPush(e.target.checked)} /> {t("プッシュ")}</label>
    <button className="primary" disabled={busy || !message.trim() || !staged.length && !amend}>{t("コミット")}</button>
  </form>;
}

interface Props extends ReviewDestination {
  cwd: string; online: boolean; peerId: string | null; messages: Msg[]; refreshKey: number; visible: boolean; onLegacy: () => Promise<void>; onFileCount: (count: number | null) => void;
  legacy: () => React.ReactNode; onRefresh: () => Promise<void>; ask?: (path: string) => void;
}

export function GitReviewWorkspace({ cwd, online, peerId, messages, refreshKey, visible, onLegacy, onFileCount, legacy, onRefresh, ask, ...destination }: Props) {
  const [mode, setMode] = useState<Mode>("uncommitted");
  const [branch, setBranch] = useState("");
  const [turn, setTurn] = useState("");
  const [split, setSplit] = useState(false);
  const [whitespace, setWhitespace] = useState(false);
  const [query, setQuery] = useState("");
  const [fold, setFold] = useState<"first" | "all" | "none">("first");
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [commitResetSeq, setCommitResetSeq] = useState(0);
  const [pushPending, setPushPending] = useState<RetryPush | null>(null);
  const mounted = useRef(false), pending = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const schedule = useMemo(reviewQueue, [peerId, cwd]);
  const turns = useMemo(() => agentEditTurns(messages), [messages]);
  const sourceKey = useMemo(() => {
    if (mode !== "agent") return "";
    const sources = new Map<string | null, { paths: Set<string>; isolated: boolean }>();
    for (const item of turns) {
      if (turn && item.id !== turn) continue;
      for (const { sessionId, paths, isolated } of item.sources) {
        const source = sources.get(sessionId) ?? { paths: new Set<string>(), isolated };
        paths.forEach(path => source.paths.add(path.replace(/^\.\//, "")));
        sources.set(sessionId, source);
      }
    }
    return JSON.stringify([...sources].map(([id, source]) => [id, source.isolated, [...source.paths]]));
  }, [mode, turn, turns]);
  const key = JSON.stringify([cwd, peerId, mode, branch, sourceKey]);
  const enabled = online && visible && !!cwd;
  const [result, setResult] = useState<{
    key: string; generation: number; snap?: Snapshot; files?: FileEntry[]; base?: string; error?: string; unsupported?: boolean; warning?: string;
  }>();
  const [needsFreshSnapshot, setNeedsFreshSnapshot] = useState(true);
  useEffect(() => {
    if (!enabled) {
      setNeedsFreshSnapshot(true);
      return;
    }
    let live = true;
    async function load() {
      const get = (dir: string, compare = false, compareBase = branch) => invokeOnTarget<Snapshot>(peerId, "git_review_snapshot", {
        cwd: dir, options: { compare, base: compare ? compareBase || undefined : undefined }
      });
      const snap = await get(cwd, mode === "branch");
      const base = mode === "branch" ? branch || snap.defaultBase || undefined : undefined;
      let files: FileEntry[] = snap.files.map(file => ({ ...file, cwd, root: snap.root }));
      let warning = "";
      if (mode === "agent") {
        const sources = JSON.parse(sourceKey) as [string | null, boolean, string[]][];
        files = [];
        const isolated = await Promise.allSettled(sources.map(async ([sessionId, isolated, paths]) => {
          const reported = new Set(paths);
          let tree = snap;
          let workingDirectory = cwd;
          let origin: string | undefined;
          const committed: FileEntry[] = [];
          const matching = (view: Snapshot) => view.files.filter(file => matchesAgentFile(file.path, view, reported))
            .map(file => ({ ...file, cwd: workingDirectory, root: view.root, origin }));
          if (sessionId) {
            const info = await invokeOnTarget<{ path?: string; hasWorktree: boolean; ahead?: number }>(peerId, "worktree_status", { sessionId });
            if (info.hasWorktree && info.path) {
              origin = sessionId;
              workingDirectory = info.path;
              tree = await get(workingDirectory);
              if (info.ahead && snap.branch) {
                const changes = await get(workingDirectory, true, snap.branch);
                committed.push(...matching(changes).map(file => ({ ...file, base: snap.branch })));
              }
            } else if (isolated) return [];
          }
          return [...matching(tree), ...committed];
        }));
        for (const block of isolated) {
          if (block.status === "fulfilled") files.push(...block.value);
          else warning = String(block.reason);
        }
      }
      if (mode === "agent") files = [...new Map(files.map(file => [fileKey(file), file])).values()];
      if (live) {
        setResult(prev => ({ key, snap, files, base, warning, generation: (prev?.generation ?? 0) + 1 }));
        setNeedsFreshSnapshot(false);
        if (mode !== "branch") onFileCount(new Set(snap.files.map(file => file.path)).size);
      }
    }
    void load().catch(error => {
      if (!live) return;
      const message = String(error);
      const unsupported = /許可されていない RPC コマンド|unknown command|command .*not found|not implement.*git_review_snapshot/i.test(message);
      onFileCount(null);
      setResult(prev => ({ key, error: message, unsupported, generation: (prev?.generation ?? 0) + 1 }));
    });
    return () => { live = false; };
  }, [key, enabled, cwd, peerId, mode, branch, sourceKey, refreshKey, onFileCount]);
  const unsupported = result?.key === key && result.unsupported;
  const lastLegacyLoad = useRef(0);
  useEffect(() => {
    if (!enabled || !unsupported || lastLegacyLoad.current === result.generation) return;
    lastLegacyLoad.current = result.generation;
    void onLegacy();
  }, [enabled, unsupported, result, onLegacy]);
  const snap = result?.key === key ? result.snap : undefined;
  const files = result?.key === key ? result.files ?? [] : [];
  const staged = files.filter(file => file.section === "staged");
  const refresh = () => { void onRefresh(); };
  async function run(action: Action) {
    if (pending.current || !mounted.current || !snap || !enabled || needsFreshSnapshot || mode !== "uncommitted") return;
    pending.current = true;
    setBusy(true);
    try {
      if (action.kind === "discard") {
        const accepted = await confirm({
          title: t("ファイルの変更を破棄"),
          message: [peerId ? t("リモート") : t("ローカル"), snap.root, action.path,
          t("未ステージの変更を破棄します。未追跡ファイルは削除されます。")].join("\n"),
          confirmLabel: t("破棄"),
          danger: true,
        });
        if (!accepted) return;
      }
      if (action.kind === "commit" && action.amend) {
        const accepted = await confirm({
          title: t("直前のコミットを書き換え"),
          message: [snap.root, snap.branch || "HEAD", action.message].join("\n"),
          confirmLabel: t("書き換える"),
        });
        if (!accepted) return;
      }
      if (!mounted.current) return;
      setNotice("");
      const out = await invokeOnTarget<{ commit?: string; pushError?: string }>(peerId, "git_review_action", { cwd, options: action }, 180000);
      if (!mounted.current) return;
      if (action.kind === "push") {
        setPushPending(null);
        setNotice(t("Push しました"));
      } else if (out.commit) {
        setCommitResetSeq(n => n + 1);
        setPushPending(out.pushError ? { kind: "push", commit: out.commit, branch: snap.branch } : null);
        setNotice([t("コミット済み"), out.commit.slice(0, 12), out.pushError].filter(Boolean).join(" "));
      }
      refresh();
    } catch (error) {
      if (mounted.current) {
        setNotice(String(error));
        refresh();
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const runRef = useRef(run);
  runRef.current = run;
  const runAction = useCallback((action: Action) => { void runRef.current(action); }, []);
  const toggleFile = useCallback((id: string, nextOpen: boolean) => {
    setOverrides(prev => ({ ...prev, [id]: nextOpen }));
  }, []);
  const groups = useMemo(() => {
    const map = new Map<string, { key: string; origin: string; section: Section; entries: FileEntry[] }>();
    for (const f of files) {
      const origin = f.origin ?? "";
      const section: Section = f.section === "untracked" ? "unstaged" : f.section;
      const gKey = `${origin}\0${section}`;
      let group = map.get(gKey);
      if (!group) {
        group = { key: gKey, origin, section, entries: [] };
        map.set(gKey, group);
      }
      group.entries.push(f);
    }
    return [...map.values()];
  }, [files]);
  const trimmedQuery = query.trim();

  if (!cwd || unsupported) return <>{legacy()}</>;
  function setLayout(next: "all" | "none") {
    setFold(next);
    setOverrides({});
  }
  return <>{!online && <p className="diff-status-bar">{t("リモートマシンがオフラインのため差分を取得できません")}</p>}<div hidden={!online} className="git-review">
    <div className="review-tools">
      <select aria-label={t("比較対象")} value={mode} onChange={e => { setMode(e.target.value as Mode); setNotice(""); }}>
        <option value="uncommitted">{t("未コミット")}</option><option value="branch">{t("ブランチ比較")}</option><option value="agent">{t("エージェント編集")}</option>
      </select>
      <button type="button" onClick={refresh} title={t("Git情報を更新")} aria-label={t("Git情報を更新")}>↻</button>
      <select aria-label={t("差分の表示形式")} value={split ? "split" : "stacked"} onChange={e => setSplit(e.target.value === "split")}>
        <option value="stacked">{t("縦並び")}</option><option value="split">{t("左右分割")}</option></select>
      <label><input type="checkbox" checked={whitespace} onChange={e => setWhitespace(e.target.checked)} /> {t("空白変更を無視")}</label>
      <button type="button" onClick={() => setLayout("none")}>{t("すべて折りたたむ")}</button>
      <button type="button" onClick={() => setLayout("all")}>{t("すべて展開")}</button>
      <input type="search" aria-label={t("差分内を検索")} placeholder={t("差分内を検索")} value={query} onChange={e => setQuery(e.target.value)} />
      {mode === "branch" && snap && <label>{t("ベース")} <select value={result?.base || ""} onChange={e => setBranch(e.target.value)}>
        {snap.branches.map(b => <option key={b}>{b}</option>)}</select> → {snap.branch || "HEAD"}</label>}
      {mode === "agent" && <label>{t("対象ターン")} <select value={turn} onChange={e => setTurn(e.target.value)}>
        <option value="">{t("すべてのターン")}</option>{turns.map((item, i) => <option key={item.id} value={item.id}>{i + 1} · {item.label}</option>)}</select></label>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {mode === "uncommitted" && pushPending &&
      <button disabled={busy} onClick={() => void run(pushPending)}>{t("Push を再試行")}</button>}
    {mode === "uncommitted" && snap?.canCommit === false && <p>{t("コミットするには共有されたリポジトリルートを選択してください")}</p>}
    {mode === "uncommitted" && snap && snap.canCommit !== false && <ReviewCommitForm
      staged={staged} busy={busy} revision={snap.revision} resetSeq={commitResetSeq} onCommit={runAction} />}
    {result?.key === key && (/not a git repository/i.test(result.error ?? "")
      ? <p className="dim">{t("このフォルダは Git リポジトリではないため、差分を表示できません。")}</p>
      : (result.error || result.warning) && <p role="alert">{result.error || result.warning}</p>)}
    {!snap && result?.key !== key && <p>{t("読み込み中…")}</p>}
    {snap && !files.length && <p className="dim">{t("（差分なし）")}</p>}
    {groups.map(({ key: groupKey, origin, section, entries }) => (
      <section key={groupKey} className="review-group"><h4>{label(section)} · {entries.length}{origin && ` · ${t("作業ツリー")} ${origin}`}</h4>
        {entries.map((file, idx) => {
          const id = fileKey(file); const open = overrides[id] ?? (fold === "all" || (fold === "first" && idx === 0));
          return <ReviewFile key={JSON.stringify([key, id])} {...destination} file={file} fileId={id} peerId={peerId} schedule={schedule} open={open} onToggle={toggleFile} split={split}
            base={file.base ?? result?.base} query={trimmedQuery} whitespace={whitespace} version={result!.generation} active={enabled && !needsFreshSnapshot} canMutate={mode === "uncommitted"} busy={busy} run={runAction} ask={ask} />;
        })}</section>
    ))}
  </div></>;
}
