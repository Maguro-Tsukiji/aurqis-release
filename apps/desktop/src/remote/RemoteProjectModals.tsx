import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { inferRepoFolderName } from "../helpers";
import type { GitHubRepo } from "../types";
import type { PeerProject } from "./types";
import { invokeOnTarget } from "./rpc";

interface DirListing {
  path: string;
  parent: string | null;
  roots: string[];
  entries: { name: string; path: string; isDir: boolean; isGitRepo: boolean }[];
}

interface ModalTarget {
  peerId: string;
  peerLabel: string;
  online: boolean;
  onClose: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function RemoteFolderPicker({ peerId, initialPath, online, onSelect }: {
  peerId: string; initialPath: string; online: boolean; onSelect: (path: string | null) => void;
}) {
  const [pathInput, setPathInput] = useState(initialPath);
  const [location, setLocation] = useState({ path: initialPath, hidden: false });
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState("");
  const navigate = (path: string, hidden = location.hidden) => {
    setPathInput(path);
    onSelect(null);
    setListing(null);
    setLocation({ path, hidden });
  };
  useEffect(() => {
    let current = true;
    setError("");
    setListing(null);
    onSelect(null);
    if (online) {
      void invokeOnTarget<DirListing>(peerId, "fs_list_dir", { path: location.path, showHidden: location.hidden }).then((data) => {
        if (!current) return;
        setListing(data);
        setPathInput(data.path);
        onSelect(data.path);
      }).catch((e) => { if (current) setError(errorMessage(e)); });
    }
    return () => { current = false; };
  }, [peerId, location, online, onSelect]);
  const loading = online && !listing && !error;
  return <>
    <label htmlFor="remote-folder-path">{t("リモートフォルダ")}</label>
    <div className="folder-row">
      <input id="remote-folder-path" value={pathInput} disabled={!online || loading} onChange={(e) => {
        setPathInput(e.target.value);
        onSelect(e.target.value === listing?.path ? listing.path : null);
      }} onKeyDown={(e) => { if (e.key === "Enter") navigate(pathInput.trim()); }} />
      <button type="button" disabled={!online || loading} onClick={() => navigate(pathInput.trim())}>{t("移動")}</button>
    </div>
    <div className="remote-dir-tools">
      {listing?.roots.map((root) => <button type="button" className="mini" key={root} disabled={!online}
        onClick={() => navigate(root)}>{root}</button>)}
      <label><input type="checkbox" checked={location.hidden} disabled={!online}
        onChange={(e) => navigate(listing?.path ?? location.path, e.target.checked)} />{t("隠しフォルダを表示")}</label>
    </div>
    {error && <p role="alert" className="gh-notice err">{error}</p>}
    {loading && <p className="dim small">{t("読み込み中…")}</p>}
    {listing && <div className="gh-repo-list" aria-label={t("フォルダ一覧")}>
      {listing.parent && <button type="button" className="gh-repo-row" disabled={!online} onClick={() => navigate(listing.parent!)}>↑ ..</button>}
      {listing.entries.map((entry) => <button type="button" key={entry.path} className="gh-repo-row" disabled={!online} onClick={() => navigate(entry.path)}>
        <span>📁 {entry.name}</span>{entry.isGitRepo && <span className="dim small">Git</span>}
      </button>)}
      {!listing.entries.length && <div className="gh-repo-empty dim small">{t("サブフォルダはありません")}</div>}
    </div>}
  </>;
}

function RemoteRepoPicker({ peerId, online, disabled, url, onChange }: {
  peerId: string; online: boolean; disabled: boolean; url: string; onChange: (url: string) => void;
}) {
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!online) return;
    let current = true;
    setLoading(true);
    setError("");
    void invokeOnTarget<{ repos: GitHubRepo[]; error: string | null; ghAuthed: boolean }>(peerId, "github_list_repos")
      .then((res) => {
        if (!current) return;
        setRepos(res.repos);
        setError(res.error || (!res.ghAuthed ? t("リポジトリ一覧の取得には gh CLI（ログイン済み）が必要です。下の欄に Git URL（https://github.com/owner/repo.git）または owner/repo を直接入力して clone できます。") : ""));
      }).catch((err) => { if (current) setError(errorMessage(err)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [peerId, online]);
  const matches = repos.filter((r) => r.nameWithOwner.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <label htmlFor="remote-repo-search">{t("リポジトリを検索…")}</label>
    <input id="remote-repo-search" value={query} onChange={(e) => setQuery(e.target.value)} disabled={disabled} />
    {online && loading && <p className="dim small">{t("読み込み中…")}</p>}
    {error && <p className="gh-notice muted">{error}</p>}
    {!loading && !error && <div className="gh-repo-list">
      {matches.map((r) => <button type="button" key={r.nameWithOwner} className={`gh-repo-row${url === r.nameWithOwner ? " selected" : ""}`}
        disabled={disabled} onClick={() => onChange(r.nameWithOwner)}>{r.nameWithOwner}</button>)}
      {!matches.length && <div className="gh-repo-empty dim small">{t("一致するリポジトリがありません")}</div>}
    </div>}
    <label htmlFor="remote-repo-url">{t("リポジトリ URL または owner/repo")}</label>
    <input id="remote-repo-url" value={url} disabled={disabled} onChange={(e) => onChange(e.target.value)} placeholder="owner/repo" />
  </>;
}

export function AddRemoteProjectModal({ peerId, peerLabel, online, defaultRoot, onAdded, onClose }: ModalTarget & {
  defaultRoot: string; onAdded: (name: string, folder: string) => Promise<unknown>;
}) {
  const [tab, setTab] = useState<"folder" | "clone">("folder");
  const [selected, setSelected] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState(defaultRoot);
  const [folderName, setFolderName] = useState("");
  const [cloned, setCloned] = useState<{ name: string; path: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const cloneTab = tab === "clone";
  const suggestedName = cloneTab ? cloned?.name || folderName.trim() || inferRepoFolderName(url)
    : selected?.split(/[\\/]/).filter(Boolean).pop() || selected || "";
  const projectName = name.trim() || suggestedName;
  const windowsAbsolute = /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i;
  const absoluteParent = windowsAbsolute.test(parent.trim()) || parent.trim().startsWith("/");
  const ready = online && !busy && projectName && (cloneTab ? cloned || (absoluteParent && url.trim()) : selected);
  const submit = async () => {
    if (!ready || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      let folder = selected;
      if (cloneTab) {
        // If registration fails after cloning, retry registration against the same clone.
        const repo = cloned ?? await invokeOnTarget<{ path: string; name: string }>(peerId, "github_clone_repo", {
          repoUrl: url.trim(), parentDir: parent.trim(), folderName: folderName.trim() || undefined,
        }, 180_000);
        setCloned(repo);
        folder = repo.path;
      }
      await onAdded(projectName, folder!);
      onClose();
    } catch (e) { setError(errorMessage(e)); }
    finally { lock.current = false; setBusy(false); }
  };
  return <div className="modal-bg" onClick={() => { if (!busy) onClose(); }}>
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="remote-project-title" onClick={(e) => e.stopPropagation()}>
      <h3 id="remote-project-title">{t("プロジェクトを追加")} · {peerLabel}</h3>
      <div className="modal-tabs" role="tablist">
        {(["folder", "clone"] as const).map((mode) => <button type="button" role="tab" key={mode} className={tab === mode ? "on" : ""}
          aria-selected={tab === mode} disabled={busy} onClick={() => {
            if (mode === tab) return;
            if (mode === "clone" && !parent && selected) setParent(selected);
            setTab(mode);
            setError("");
            setSelected(null);
            setName("");
          }}>
          {t(mode === "folder" ? "リモートフォルダ" : "GitHub から clone")}
        </button>)}
      </div>
      <fieldset className="remote-project-fields" disabled={busy || !online}>
        {!cloneTab ? <RemoteFolderPicker peerId={peerId} initialPath={defaultRoot} online={online} onSelect={setSelected} /> : cloned ?
          <p className="mono">{cloned.path}</p> : <>
            <RemoteRepoPicker peerId={peerId} online={online} disabled={busy || !online} url={url} onChange={setUrl} />
            <label htmlFor="remote-clone-parent">{t("クローン先の親フォルダ")}</label>
            <input id="remote-clone-parent" value={parent} onChange={(e) => setParent(e.target.value)} />
            {parent.trim() && !absoluteParent && <p className="gh-notice err">{t("リモートの絶対パスを入力してください")}</p>}
            <label htmlFor="remote-clone-folder">{t("フォルダ名（任意）")}</label>
            <input id="remote-clone-folder" value={folderName} onChange={(e) => setFolderName(e.target.value)} placeholder={inferRepoFolderName(url)} />
          </>}
        <label htmlFor="remote-project-name">{t("プロジェクト名")}</label>
        <input id="remote-project-name" value={name} placeholder={suggestedName} onChange={(e) => setName(e.target.value)} />
      </fieldset>
      {!online && <p role="status">{t("リモートマシンがオフラインです")}</p>}
      {error && <p role="alert" className="gh-notice err">{error}</p>}
      <div className="modal-actions">
        <button type="button" disabled={busy} onClick={onClose}>{t("キャンセル")}</button>
        <button type="button" className="primary" disabled={!ready} onClick={() => void submit()}>
          {t(busy ? "処理中…" : cloneTab && !cloned ? "clone して追加" : "追加")}
        </button>
      </div>
    </div>
  </div>;
}

export function RemoteProjectMemoryModal({ peerId, peerLabel, online, project, onClose }: ModalTarget & { project: PeerProject }) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const lock = useRef(false);
  const loaded = useRef(false);
  useEffect(() => {
    let current = true;
    if (online && !loaded.current) {
      setError("");
      void invokeOnTarget<string>(peerId, "read_project_memory", { folder: project.folder }).then((text) => {
        if (current) { loaded.current = true; setContent(text); }
      }).catch((e) => { if (current) setError(errorMessage(e)); });
    }
    return () => { current = false; };
  }, [peerId, project.folder, online, retry]);
  const save = async () => {
    if (content === null || !online || lock.current) return;
    lock.current = true;
    setSaving(true);
    setError("");
    try {
      await invokeOnTarget(peerId, "write_project_memory", { folder: project.folder, content });
      onClose();
    } catch (e) { setError(errorMessage(e)); }
    finally { lock.current = false; setSaving(false); }
  };
  return <div className="modal-bg" onClick={() => { if (!saving) onClose(); }}>
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="remote-memory-title" onClick={(e) => e.stopPropagation()}>
      <h3 id="remote-memory-title">{t("プロジェクトメモリ")} · {project.name}</h3>
      <div className="dim small">🌐 {peerLabel} · {project.folder}</div>
      {content !== null ? <textarea className="memory-edit" aria-label="BOARD-MEMORY.md" rows={18}
        value={content} disabled={saving || !online} onChange={(e) => setContent(e.target.value)} /> :
        online && !error && <p>{t("読み込み中…")}</p>}
      {!online && <p role="status">{t("リモートマシンがオフラインです")}</p>}
      {error && <p className="gh-notice err" role="alert">{error}</p>}
      <div className="modal-actions">
        <button disabled={saving} onClick={onClose}>{t("閉じる")}</button>
        {error && content === null && <button disabled={!online} onClick={() => setRetry((v) => v + 1)}>{t("再試行")}</button>}
        <button className="primary" disabled={!online || saving || content === null} onClick={() => void save()}>{t("保存")}</button>
      </div>
    </div>
  </div>;
}
