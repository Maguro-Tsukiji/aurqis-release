import React, { useEffect, useMemo, useRef, useState } from "react";
import { artifactBlocks, artifactComment, resolveProjectLink } from "../artifact-document";
import type { ReviewDestination } from "./ReviewDiff";
import DOMPurify from "dompurify";
import { t } from "../i18n";
import { listProjectFiles, readProjectFile, searchProjectFiles, type DirectoryListing, type FilePreview, type OpenProjectFile, type ProjectFileRef } from "../project-files";
import "./ProjectFilesPane.css";

function FileButton({ file, label, open }: { file: ProjectFileRef; label: string; open: OpenProjectFile }) {
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <button className="pf-file" title={file.path} type="button" onClick={event => {
    window.clearTimeout(timer.current);
    if (event.detail === 0) open(file, event.shiftKey);
    else if (event.detail === 1) timer.current = window.setTimeout(() => open(file), 350);
  }} onDoubleClick={() => { window.clearTimeout(timer.current); open(file, true); }}>
    <span className="pf-file-icon" aria-hidden="true">▤</span><span>{label}</span>
  </button>;
}

function Directory({ folder, open }: { folder: ProjectFileRef; open: OpenProjectFile }) {
  const [data, setData] = useState<DirectoryListing | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const { root, path, peerId } = folder;
  useEffect(() => {
    let live = true;
    setError("");
    void listProjectFiles({ root, path, peerId }, offset).then(page => {
      if (live) setData(previous => ({ total: page.total, entries: [...(offset ? previous?.entries.slice(0, offset) ?? [] : []), ...page.entries] }));
    }).catch(reason => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [peerId, root, path, offset, retry]);
  return <ul className="pf-tree" aria-label={path || root}>
    {data?.entries.map(entry => {
      const child = { root, peerId, path: path ? path + "/" + entry.name : entry.name };
      const opened = expanded.includes(entry.name);
      return <li key={entry.name}>{entry.directory ? <>
        <button className="pf-directory" type="button" aria-expanded={opened}
          onClick={() => setExpanded(xs => opened ? xs.filter(n => n !== entry.name) : [...xs, entry.name])}>
          <span aria-hidden="true">{opened ? "▾" : "▸"}</span>{entry.name}
        </button>{opened && <Directory folder={child} open={open} />}
      </> : <FileButton file={child} label={entry.name} open={open} />}</li>;
    })}
    {!error && !data && <li className="pf-note">{t("読み込み中…")}</li>}
    {error && <li className="pf-note" role="alert">{error} <button type="button" onClick={() => setRetry(n => n + 1)}>{t("再試行")}</button></li>}
    {data?.total === 0 && <li className="pf-note">{t("空のフォルダ")}</li>}
    {data && data.entries.length < data.total && <li><button type="button" onClick={() => setOffset(data.entries.length)}>{t("さらに表示")}</button></li>}
  </ul>;
}

export function ProjectFilesPane({ active, ...props }: { active: boolean; peerId: string | null; root: string; artifacts: boolean; open: OpenProjectFile }) {
  const [visited, setVisited] = useState(active);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  return active || visited ? <div className="pf-tab" hidden={!active}><FileExplorer {...props} /></div> : null;
}

function FileExplorer({ peerId, root, artifacts, open }: {
  peerId: string | null; root: string; artifacts: boolean; open: OpenProjectFile;
}) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const searching = artifacts || Boolean(query.trim());
  useEffect(() => {
    if (!root || !searching) return;
    let live = true;
    setMatches(null); setError("");
    const timer = window.setTimeout(() => {
      void searchProjectFiles(peerId, root, query, artifacts).then(found => { if (live) setMatches(found); })
        .catch(reason => { if (live) setError(String(reason)); });
    }, 140);
    return () => { live = false; window.clearTimeout(timer); };
  }, [root, peerId, query, searching, artifacts, revision]);
  if (!root) return <div className="pf-pane pf-note">{t("作業フォルダを選択してください")}</div>;
  return <section className="pf-pane" aria-label={t(artifacts ? "成果物" : "ファイル")}>
    <div className="pf-toolbar"><input type="search" value={query} onChange={e => setQuery(e.target.value)}
      aria-label={t(artifacts ? "成果物を検索" : "ファイルを検索")} placeholder={t(artifacts ? "成果物を検索" : "ファイルを検索")} />
      <button className="mini" type="button" onClick={() => setRevision(n => n + 1)}>{t("更新")}</button></div>
    <div className="pf-root" title={root}>{root}</div>
    {!searching ? <Directory key={revision} folder={{root, path:"", peerId}} open={open} /> : error ? <p role="alert">{error}</p> :
      !matches ? <p className="pf-note">{t("読み込み中…")}</p> : <>
        {!matches.length && <p className="pf-note">{t("該当するファイルがありません")}</p>}
        {matches.map(path => <FileButton key={path} file={{ root, peerId, path }} label={path} open={open} />)}
        {matches.length === 100 && <p className="pf-note">{t("最初の100件を表示しています")}</p>}
      </>}
  </section>;
}

const documentTags = ["p","br","h1","h2","h3","h4","h5","h6","strong","em","del","pre","code","blockquote","ul","ol","li","hr","table","thead","tbody","tr","th","td","a","span","sup","sub","details","summary"];

function MarkdownDocument({ source, file, destination, open, openUrl }: {
  source: string; file: ProjectFileRef; destination: ReviewDestination; open: OpenProjectFile; openUrl: (s:string)=>void;
}) {
  const article = useRef<HTMLElement>(null);
  const [line, setLine] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [target, setTarget] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const blocks = useMemo(() => artifactBlocks(source).map(block => ({
    ...block, sanitized: { __html: DOMPurify.sanitize(block.html, {
      ALLOWED_TAGS: documentTags, ALLOWED_ATTR: ["href","title","alt","start","colspan","rowspan","data-project-image"],
      ALLOW_DATA_ATTR: false,
    }) },
  })), [source]);

  const { path, root, peerId } = file;
  useEffect(() => {
    let live = true;
    const nodes = article.current?.querySelectorAll<HTMLElement>("[data-project-image]") ?? [];
    const queue: HTMLElement[] = [];
    let working = false;
    async function loadVisible() {
      if (working) return;
      working = true;
      while (live && queue.length) {
        const holder = queue.shift()!;
        const relative = resolveProjectLink(path, holder.dataset.projectImage ?? "");
        if (!relative) continue;
        try {
          const media = await readProjectFile({ root, peerId, path: relative });
          if (!live || media.kind !== "image") continue;
          const img = document.createElement("img");
          img.alt = holder.textContent || relative;
          img.src = "data:" + media.mime + ";base64," + media.content;
          holder.replaceChildren(img);
        } catch { /* The original alt text remains readable. */ }
      }
      working = false;
    }
    const observer = new IntersectionObserver(items => {
      for (const item of items) if (item.isIntersecting) {
        observer.unobserve(item.target);
        queue.push(item.target as HTMLElement);
      }
      void loadVisible();
    }, { rootMargin: "160px" });
    for (const node of nodes) observer.observe(node);
    return () => { live = false; observer.disconnect(); };
  }, [blocks, path, root, peerId]);

  function follow(event: React.MouseEvent) {
    if (event.button > 1) return;
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) { openUrl(href); return; }
    const path = resolveProjectLink(file.path, href);
    if (path) open({ ...file, path });
  }

  const canAnnotate = destination.chatId || destination.canCreateThread || destination.threads.length > 0;
  const chosen = destination.chatId ?? (target.startsWith("chat:") ? target.slice(5) : null);
  const validTarget = chosen || (target === "new" && destination.canCreateThread);
  return <article ref={article} className="pf-document" onClick={follow} onAuxClick={follow}>
    {blocks.map((block, index) => <section key={index} className="pf-block">
      <div className="md" dangerouslySetInnerHTML={block.sanitized} />
      {canAnnotate && (block.type === "heading" || block.type === "paragraph") &&
        <button className="pf-annotate" type="button" disabled={saving} aria-label={t("コメントを追加") + " L" + block.first}
          title={t("コメントを追加") + " L" + block.first} onClick={() => {
            setNote(""); setFailed(false); setLine(line === block.first ? null : block.first);
          }}>＋</button>}
      {line === block.first && canAnnotate && <form className="pf-comment" onSubmit={async event => {
        event.preventDefault();
        if (!validTarget || !note.trim() || saving) return;
        setSaving(true); setFailed(false);
        try {
          if (await destination.onAdd(artifactComment(path, block, note), chosen) === false) setFailed(true);
          else { setLine(null); setNote(""); }
        } catch { setFailed(true); }
        finally { setSaving(false); }
      }}>
        <label>{t("コメント")} · L{block.first}<textarea autoFocus rows={2} value={note} onChange={e => setNote(e.target.value)} /></label>
        {!destination.chatId && <select required aria-label={t("スレッドを選択")} value={target} onChange={e => setTarget(e.target.value)}>
          <option value="" disabled>{t("スレッドを選択")}</option>
          {destination.threads.map(chat => <option value={"chat:" + chat.id} key={chat.id}>{chat.title}</option>)}
          {destination.canCreateThread && <option value="new">{t("新規スレッド")}</option>}
        </select>}
        {failed && <p role="alert">{t("コメントを下書きに追加できませんでした")}</p>}
        <div><button type="button" disabled={saving} onClick={() => setLine(null)}>{t("キャンセル")}</button>
          <button type="submit" disabled={saving || !validTarget || !note.trim()}>{t("下書きに追加")}</button></div>
      </form>}
    </section>)}
  </article>;
}

export function ProjectFilePane({ file, preview, open, destination, openUrl }: {
  file: ProjectFileRef; preview: boolean; open: OpenProjectFile; destination: ReviewDestination; openUrl: (s:string)=>void;
}) {
  const [data, setData] = useState<FilePreview | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const { root, path, peerId } = file;
  useEffect(() => {
    let live = true;
    setData(null); setError("");
    void readProjectFile({root,path,peerId}).then(value => { if (live) setData(value); }).catch(reason => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [root,path,peerId,revision]);
  return <section className="pf-pane pf-viewer" aria-label={path}>
    <header className="pf-view-head"><span title={root + "/" + path}>{path}</span>
      {preview && <button className="mini" type="button" onClick={() => open(file,true)}>{t("タブを固定")}</button>}
      <button className="mini" type="button" onClick={() => setRevision(n => n + 1)}>{t("更新")}</button></header>
    {error ? <p className="pf-note" role="alert">{error}</p> : !data ? <p className="pf-note">{t("読み込み中…")}</p> : <>
      {data.truncated && <p className="pf-note">{t("先頭の1 MiBを表示しています")}</p>}
      {data.kind === "markdown" ? <MarkdownDocument source={data.content} file={file} destination={destination} open={open} openUrl={openUrl} />
        : data.kind === "image" ? <img className="pf-image" src={`data:${data.mime};base64,${data.content}`} alt={path} />
        : data.kind === "pdf" ? <iframe className="pf-pdf" title={path} sandbox="" referrerPolicy="no-referrer" src={`data:application/pdf;base64,${data.content}`} />
        : <pre className="pf-code"><code>{data.content}</code></pre>}
    </>}
  </section>;
}
