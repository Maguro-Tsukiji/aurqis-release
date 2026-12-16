import { useEffect, useRef, useState } from "react";
import { confirm } from "../confirm-dialog";
import { copyTextWithToast, openExternalUrl } from "../helpers";
import { t, tf } from "../i18n";
import {
  connectTracker, disconnectTracker, TRACKER_NAMES, TRACKER_TOKEN_PAGES, trackerError, trackerIssues, trackerState,
  type TrackerId, type TrackerIssue, type TrackerState,
} from "../issue-trackers";
import { openContextMenu } from "../context-menu";
import { ExternalLinkIco } from "./Icons";

const IDS: TrackerId[] = ["linear", "jira"];

function ConnectForm({ tracker, onConnected }: { tracker: TrackerId; onConnected: (state: TrackerState) => void }) {
  const [token, setToken] = useState("");
  const [site, setSite] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const jira = tracker === "jira";
  const ready = token.trim() && (!jira || (site.trim() && email.trim()));

  async function connect() {
    setBusy(true);
    setError("");
    try {
      onConnected(await connectTracker(tracker, token, site, email));
    } catch (reason) {
      setError(trackerError(reason));
      setBusy(false);
    }
  }

  return <form className="auto-form" onSubmit={(e) => { e.preventDefault(); if (ready && !busy) void connect(); }}>
    <p className="dim small">{tf("{name} の API キーで接続します。キーはこの端末にだけ保存され、{name} 以外には送りません。", { name: TRACKER_NAMES[tracker] })}</p>
    {jira && <>
      <label htmlFor="trk-site">{t("サイト")}</label>
      <input id="trk-site" value={site} placeholder="example.atlassian.net" spellCheck={false} onChange={(e) => setSite(e.target.value)} />
      <label htmlFor="trk-email">{t("メールアドレス")}</label>
      <input id="trk-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
    </>}
    <label htmlFor="trk-token">{t("API キー")}</label>
    <input id="trk-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
    {error && <p className="small" role="alert">{error}</p>}
    <div className="auto-actions">
      <button type="button" className="mini" onClick={() => openExternalUrl(TRACKER_TOKEN_PAGES[tracker])}>{t("API キーの発行ページを開く")}</button>
      <button type="submit" className="mini on" disabled={!ready || busy}>{busy ? t("接続中…") : t("接続")}</button>
    </div>
  </form>;
}

function IssueList({ tracker, canCreate, onCreateThread }: {
  tracker: TrackerId; canCreate: boolean; onCreateThread: (issue: TrackerIssue) => void;
}) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ issues: TrackerIssue[]; search: string; error?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef(0);

  async function load(search: string) {
    const seq = ++request.current;
    setLoading(true);
    let next: typeof result;
    try { next = { issues: await trackerIssues(tracker, search), search }; }
    catch (reason) { next = { issues: [], search, error: trackerError(reason) }; }
    if (seq !== request.current) return;
    setResult(next);
    setLoading(false);
  }
  useEffect(() => {
    void load("");
    return () => { request.current++; };
  }, [tracker]);

  return <>
    <form className="trk-search" onSubmit={(e) => { e.preventDefault(); void load(query.trim()); }}>
      <input type="search" value={query} aria-label={t("課題を検索")} placeholder={t("課題を検索（空欄なら自分の担当）")} onChange={(e) => setQuery(e.target.value)} />
      <button type="submit" className="mini" disabled={loading}>{loading ? t("読み込み中…") : query.trim() ? t("検索") : t("更新")}</button>
    </form>
    {!canCreate && <div className="gh-notice muted">{t("スレッドを作るには、プロジェクトかスレッドを開いてください")}</div>}
    {result?.error && <div className="gh-notice muted" role="alert">{result.error}</div>}
    {result && !result.error && !result.issues.length && <div className="gh-empty-sec dim small">{result.search ? t("一致する課題はありません") : t("自分が担当の未完了の課題はありません")}</div>}
    {result?.issues.map((issue) => <div key={issue.key} className="gh-item" onContextMenu={(e) => {
      e.preventDefault();
      e.stopPropagation();
      openContextMenu(e.clientX, e.clientY, [
        { id: "trk-thread", label: t("スレッド作成"), disabled: !canCreate, onSelect: () => onCreateThread(issue) },
        { id: "trk-open", label: t("ブラウザで開く"), onSelect: () => openExternalUrl(issue.url) },
        { id: "trk-url", label: t("URL をコピー"), onSelect: () => copyTextWithToast(issue.url, t("URL をコピーしました")) },
        ...(issue.branch ? [{ id: "trk-branch", label: t("ブランチ名をコピー"), onSelect: () => copyTextWithToast(issue.branch, t("コピーしました")) }] : []),
      ]);
    }}>
      <div className="gh-item-top"><span className="gh-num">{issue.key}</span><span className="gh-item-title" title={issue.title}>{issue.title}</span></div>
      <div className="gh-labels">{[issue.status, issue.priority, ...issue.labels.slice(0, 4)].filter(Boolean).map((label, i) => <span key={i} className="gh-label">{label}</span>)}</div>
      <div className="gh-item-actions">
        <button type="button" className="gh-act-btn" disabled={!canCreate} onClick={() => onCreateThread(issue)}>{t("スレッド作成")}</button>
        <button type="button" className="gh-icon-btn" title={t("ブラウザで開く")} aria-label={t("ブラウザで開く")} onClick={() => openExternalUrl(issue.url)}><ExternalLinkIco size={12} /></button>
      </div>
    </div>)}
  </>;
}

export function IssueTrackerPane({ canCreate, onCreateThread }: { canCreate: boolean; onCreateThread: (issue: TrackerIssue) => void }) {
  const [accounts, setAccounts] = useState<TrackerState | null>(null);
  const [tracker, setTracker] = useState<TrackerId>("linear");
  const [error, setError] = useState("");
  useEffect(() => {
    trackerState().then((state) => {
      setAccounts(state);
      if (!state.linear && state.jira) setTracker("jira");
    }, (reason) => setError(String(reason)));
  }, []);
  const account = accounts?.[tracker];

  async function disconnect() {
    const ok = await confirm({ title: t("接続を解除"), message: tf("{name} の API キーをこの端末から削除しますか？", { name: TRACKER_NAMES[tracker] }), confirmLabel: t("解除する"), danger: true });
    if (ok) disconnectTracker(tracker).then(setAccounts, (reason) => setError(String(reason)));
  }

  return <div className="gh-pane trk-pane">
    <div className="trk-tabs" role="group" aria-label={t("課題管理サービス")}>
      {IDS.map((id) => <button key={id} type="button" className={`mini${tracker === id ? " on" : ""}`} aria-pressed={tracker === id} onClick={() => setTracker(id)}>{TRACKER_NAMES[id]}</button>)}
      {account && <><span className="dim small trk-account" title={account.site || undefined}>{account.name}</span>
        <button type="button" className="mini" onClick={() => void disconnect()}>{t("接続を解除")}</button></>}
    </div>
    {error && <div className="gh-notice muted" role="alert">{error}</div>}
    {accounts && (account
      ? <IssueList key={tracker} tracker={tracker} canCreate={canCreate} onCreateThread={onCreateThread} />
      : <ConnectForm key={tracker} tracker={tracker} onConnected={setAccounts} />)}
  </div>;
}
