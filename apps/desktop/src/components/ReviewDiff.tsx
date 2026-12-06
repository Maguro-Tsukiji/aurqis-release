import React, { useEffect, useMemo, useRef, useState } from "react";
import { diffReviewLocation, formatDiffComment, formatDiffQuote, parseReviewDiff, splitDiffRows, type DiffLine } from "../diff-review";
import { t } from "../i18n";

export interface ReviewDestination {
  chatId: string | null;
  threads: { id: string; title: string }[];
  canCreateThread: boolean;
  onAdd: (snippet: string, chatId: string | null, hold?: boolean) => void | boolean | Promise<boolean>;
}

interface ReviewDiffProps extends ReviewDestination {
  diff: string;
  hidden: boolean;
  testLog?: boolean;
  worktreeSessionId?: string;
  loading?: boolean;
  split?: boolean;
  query?: string;
  onContextMenu: React.MouseEventHandler<HTMLPreElement>;
}

function locationLabel(row: DiffLine): string {
  const location = row.location!;
  return diffReviewLocation(location, location.side === "old" ? t("変更前") : t("変更後"));
}

function highlight(text: string, regex: RegExp | null) {
  if (!regex) return text;
  return text.split(regex).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part);
}

function selectionRow(node: Node | null, within: HTMLElement) {
  const element = node instanceof Element ? node : node?.parentElement;
  const row = element?.closest<HTMLElement>("[data-review-row]");
  return row && within.contains(row) ? Number(row.dataset.reviewRow) : null;
}

interface ReviewCommentFormProps {
  label: string;
  chatId: string | null;
  threads: { id: string; title: string }[];
  canCreateThread: boolean;
  destination: string;
  setDestination: (value: string) => void;
  validDestination: boolean;
  submitting: boolean;
  failed: boolean;
  onCancel: () => void;
  onQuote: () => void;
  onSubmitComment: (kind: "draft" | "hold", comment: string) => void;
}

function ReviewCommentForm({
  label, chatId, threads, canCreateThread, destination, setDestination,
  validDestination, submitting, failed, onCancel, onQuote, onSubmitComment,
}: ReviewCommentFormProps) {
  const [comment, setComment] = useState("");
  return <form className="diff-review-form" onSubmit={event => {
    event.preventDefault();
    const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    onSubmitComment(button?.value === "hold" ? "hold" : "draft", comment);
  }}>
    <label><span className="diff-review-location">{label}</span>
      <textarea autoFocus rows={2} disabled={submitting} value={comment} aria-label={t("レビューコメント")} placeholder={t("レビューコメント")}
        onChange={event => setComment(event.target.value)} /></label>
    {!chatId && <label><span>{t("追加先のスレッド")}</span>
      <select required disabled={submitting} value={destination} onChange={event => setDestination(event.target.value)}>
        <option value="" disabled>{t("スレッドを選択")}</option>
        {threads.map(thread => <option key={thread.id} value={`chat:${thread.id}`}>{thread.title}</option>)}
        {canCreateThread && <option value="new">{t("新規スレッド")}</option>}
      </select></label>}
    {failed && <div className="small" role="alert">{t("コメントを下書きに追加できませんでした")}</div>}
    <div className="diff-review-actions">
      <button type="button" disabled={submitting} onClick={onCancel}>{t("キャンセル")}</button>
      <button type="button" disabled={submitting || !validDestination} title="⌘/Ctrl+L" onClick={onQuote}>{t("行を引用")}</button>
      <button type="submit" disabled={!comment.trim() || !validDestination || submitting}>{t("入力欄に追加")}</button>
      <button className="primary" value="hold" type="submit" disabled={!comment.trim() || !validDestination || submitting}>{t("コメントを保留")}</button>
    </div>
  </form>;
}

export const ReviewDiff = React.memo(function ReviewDiff({ diff, hidden, testLog, worktreeSessionId, loading, chatId, threads, canCreateThread, onAdd, onContextMenu, split, query = "" }: ReviewDiffProps) {
  const lines = useMemo(() => testLog ? [] : parseReviewDiff(diff), [diff, testLog]);
  const pairs = useMemo(() => split && !testLog ? splitDiffRows(lines) : [], [split, testLog, lines]);
  const highlightRegex = useMemo(() => {
    if (!query) return null;
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(${escaped})`, "gi");
  }, [query]);
  const pre = useRef<HTMLPreElement>(null);
  const [selected, setSelected] = useState<{ diff: string; worktreeSessionId?: string; index: number; last: number; seq: number } | null>(null);
  const [destination, setDestination] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const selection = selected && !testLog && selected.diff === diff && selected.worktreeSessionId === worktreeSessionId ? selected : null;
  const selectedChat = destination.startsWith("chat:") ? destination.slice(5) : null;
  const validDestination = !!chatId || (selectedChat ? threads.some((thread) => thread.id === selectedChat) : destination === "new" && canCreateThread);
  useEffect(() => {
    if (selected && !selection && !hidden && !loading) setSelected(null);
  }, [selected, selection, hidden, loading]);

  function select(index: number, last = index) {
    setSelected(prev => ({ diff, worktreeSessionId, index, last, seq: (prev?.seq ?? 0) + 1 }));
    setFailed(false);
    setDestination("");
  }

  function rangeLabel(first: number, last: number): string {
    const start = Math.min(first, last);
    const end = Math.max(first, last);
    if (start === end) return locationLabel(lines[start]);
    let a = lines[start]?.location;
    let b = lines[end]?.location;
    if (a && b && (a.side === "old" || b.side === "old")) {
      a = lines[start].oldContext ?? a;
      b = lines[end].oldContext ?? b;
    }
    if (!a || !b) return locationLabel(lines[start]);
    const base = diffReviewLocation(a, a.side === "old" ? t("変更前") : t("変更後"));
    return b.line === a.line ? base : `${base}–${b.line}`;
  }

  async function add(kind: "draft" | "hold" | "quote", first: number, last: number, commentText = "") {
    if (submitting || !validDestination) return;
    const start = Math.min(first, last);
    const end = Math.max(first, last);
    const snippet = kind === "quote" ? formatDiffQuote(lines, start, end)
      : commentText.trim() && formatDiffComment(lines, start, rangeLabel(start, end), commentText, end);
    if (!snippet) return;
    setSubmitting(true);
    setFailed(false);
    try {
      if (await onAdd(snippet, chatId ?? selectedChat, kind === "hold") === false) setFailed(true);
      else setSelected(null);
    } catch { setFailed(true); }
    finally { setSubmitting(false); }
  }

  function quoteSelection(event: React.KeyboardEvent) {
    const root = pre.current;
    if (!root || testLog || loading || event.nativeEvent.isComposing ||
      !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "l") return;
    const range = window.getSelection();
    let first = selectionRow(range?.anchorNode ?? null, root);
    let last = selectionRow(range?.focusNode ?? null, root);
    if (!range || range.isCollapsed || first === null || last === null) {
      if (!selection) return;
      first = selection.index;
      last = selection.last;
    }
    if (!formatDiffQuote(lines, first, last)) return;
    event.preventDefault();
    if (validDestination) void add("quote", first, last);
    else select(first, last);
  }
  if (hidden) return null;
  const tabStop = selection?.index ?? lines.findIndex((row) => row.location);
  function renderLine(index: number | undefined, key: string | number, duplicate = false) {
    if (index === undefined) return <span key={key} className="dl" />;
    const row = lines[index];
    return <span key={key} className={`dl ${row.style}`}>{row.location ? <button
      type="button" className="diff-review-line" data-review-row={index} tabIndex={!duplicate && index === tabStop ? 0 : -1}
      aria-pressed={selection !== null && index >= Math.min(selection.index, selection.last) && index <= Math.max(selection.index, selection.last)}
      aria-label={`${t("行にコメント")} · ${locationLabel(row)} · ${row.text}`} title={locationLabel(row)}
      onKeyDown={event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const next = lines.findIndex((line, j) => j > index && line.location);
        const prev = lines.slice(0, index).findLastIndex(line => line.location);
        const n = event.key === "ArrowDown" ? next : prev;
        pre.current?.querySelector<HTMLButtonElement>(`[data-review-row="${n}"]`)?.focus();
      }}
      onClick={event => {
        if (submitting || (event.detail && !event.shiftKey && window.getSelection()?.isCollapsed === false)) return;
        if (event.shiftKey && selection && formatDiffQuote(lines, selection.index, index)) {
          setSelected({ ...selection, last: index });
        } else if (selection?.index !== index || selection.last !== index) select(index);
      }}
    >{highlight(row.text, highlightRegex)}</button> : highlight(row.text, highlightRegex)}</span>;
  }
  return <div className="review-snippet" onKeyDownCapture={quoteSelection}>
    <pre ref={pre} className={`diff${split && !testLog ? " diff-split" : ""}`} onContextMenu={onContextMenu}>
      {!diff ? t("（差分なし）") : testLog ? diff : split ? pairs.map((pair, i) => pair.header !== undefined
        ? <span className="diff-wide-row" key={i}>{renderLine(pair.header, pair.header)}</span>
        : <span className="diff-pair" key={i}>{renderLine(pair.left, "left", pair.left === pair.right)}{renderLine(pair.right, "right")}</span>)
        : lines.map((_, i) => <React.Fragment key={i}>{renderLine(i, i)}{"\n"}</React.Fragment>)}
    </pre>
    {selection && <ReviewCommentForm
      key={selection.seq}
      label={rangeLabel(selection.index, selection.last)}
      chatId={chatId}
      threads={threads}
      canCreateThread={canCreateThread}
      destination={destination}
      setDestination={setDestination}
      validDestination={validDestination}
      submitting={submitting}
      failed={failed}
      onCancel={() => setSelected(null)}
      onQuote={() => void add("quote", selection.index, selection.last)}
      onSubmitComment={(kind, text) => void add(kind, selection.index, selection.last, text)}
    />}
  </div>;
});


export function ReviewPatchDetail(props: ReviewDiffProps) {
  const [split, setSplit] = useState(false);
  const [query, setQuery] = useState("");
  return <>
    {!props.hidden && !props.testLog && props.diff && <div className="review-tools">
      <select aria-label={t("差分の表示形式")} value={split ? "split" : "stacked"} onChange={e => setSplit(e.target.value === "split")}>
        <option value="stacked">{t("縦並び")}</option><option value="split">{t("左右分割")}</option>
      </select>
      <input type="search" aria-label={t("差分内を検索")} placeholder={t("差分内を検索")} value={query} onChange={e => setQuery(e.target.value)} />
    </div>}
    <ReviewDiff {...props} split={split} query={query.trim()} />
  </>;
}
