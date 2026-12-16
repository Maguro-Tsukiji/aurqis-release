import { forgeText, isGitLabMrUrl } from "../forge";
import { isUntitledThread } from "../stored-text";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { invokeOnTarget } from "../remote/rpc";
import { Marked, Renderer, Tokenizer } from "marked";
import DOMPurify from "dompurify";
import {
  ALLOWED_CHAT_URI_REGEXP,
  classifyChatLink,
  createChatMarkedExtension,
  sanitizeMarkdownImageSyntax,
  splitTextWithHttpUrls,
} from "@aurqis2/ui/chat-links";
import { ErrorBoundary } from "./ErrorBoundary";
import { currentLang, t, tf } from "../i18n";
import { closeContextMenu, isEditableTextTarget, openContextMenu, type ContextMenuItem } from "../context-menu";
import { fileBadgeOf } from "../composer-attachments";
import type { AdapterInfo, AvatarFrame, Msg, MsgAttachment, PolicyTask, ThreadRun } from "../types";
import {
  REACTION_EMOJIS,
  USER_MARKER,
  attachmentUrlCache,
  buildLinkContextMenuItems,
  copyImageWithToast,
  copyTextWithToast,
  nowTime,
  openChatLinkTarget,
  openLocalPathWithToast,
  prNumberFromUrl} from "../helpers";
import { AgentAvatar, ExternalLinkIco } from "./Icons";

export function AttachmentImg({ a, remoteMode, peerId }: { a: MsgAttachment; remoteMode?: boolean; peerId?: string }) {
  const [src, setSrc] = useState<string | undefined>(() => a.dataUrl ?? (remoteMode ? undefined : attachmentUrlCache.get(a.id)));
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    if (a.dataUrl) {
      if (src !== a.dataUrl) setSrc(a.dataUrl);
      return;
    }
    if (src || (remoteMode && !peerId)) return;
    let live = true;
    void invokeOnTarget<string | null>(peerId, "attachment_data_url", { id: a.id }).then((url) => {
      if (!url) return;
      if (!peerId) attachmentUrlCache.set(a.id, url);
      if (live) setSrc(url);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [a.id, a.dataUrl, src, remoteMode, peerId]);
  if (!src) return <div className="attach-ph dim small">{a.name}</div>;
  const onImgContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(e.clientX, e.clientY, [
      zoom
        ? { id: "img-close-zoom", label: t("閉じる"), onSelect: () => setZoom(false) }
        : { id: "img-zoom", label: `🔍 ${t("拡大表示")}`, onSelect: () => setZoom(true) },
      { id: "img-copy", label: t("画像をコピー"), onSelect: () => copyImageWithToast(src) },
      { id: "img-copy-name", label: t("ファイル名をコピー"), onSelect: () => copyTextWithToast(a.name) },
    ]);
  };
  return (
    <>
      <img className="attach-img" src={src} alt={a.name} title={a.name} onClick={(e) => { e.stopPropagation(); setZoom(true); }} onContextMenu={onImgContextMenu} />
      {zoom && <div className="attach-zoom" onClick={(e) => { e.stopPropagation(); setZoom(false); }}><img src={src} alt={a.name} onContextMenu={onImgContextMenu} /></div>}
    </>
  );
}

const chatMarked = new Marked();
chatMarked.use(
  createChatMarkedExtension(
    Tokenizer.prototype.url,
    Renderer.prototype.link,
  ),
);

export function LinkifiedText({ text, openBrowserUrl }: { text: string; openBrowserUrl: (url: string) => void }) {
  const segments = useMemo(() => splitTextWithHttpUrls(text), [text]);
  return (
    <>
      {segments.map((seg, idx) =>
        seg.type === "link" ? (
          <a
            key={idx}
            href={seg.url}
            className="inline-url"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (window.getSelection()?.toString()) return;
              openBrowserUrl(seg.url);
            }}
            onAuxClick={(e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              e.stopPropagation();
              openBrowserUrl(seg.url);
            }}
          >
            {seg.value}
          </a>
        ) : (
          <React.Fragment key={idx}>{seg.value}</React.Fragment>
        ),
      )}
    </>
  );
}

export function Markdown({
  text,
  baseDir,
  remoteMode,
  openBrowserUrl,
  streaming,
}: {
  text: string;
  baseDir?: string;
  remoteMode?: boolean;
  openBrowserUrl: (url: string) => void;
  streaming?: boolean;
}) {
  const [renderedText, setRenderedText] = useState(text);
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const throttleTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (!streaming) {
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      setRenderedText(text);
      return;
    }
    if (throttleTimerRef.current === null) {
      throttleTimerRef.current = window.setTimeout(() => {
        throttleTimerRef.current = null;
        setRenderedText(latestTextRef.current);
      }, 40);
    }
  }, [text, streaming]);
  useEffect(() => () => {
    if (throttleTimerRef.current !== null) window.clearTimeout(throttleTimerRef.current);
  }, []);
  // Image syntax pointing at a local file (agents sometimes embed
  // C:/... paths) can never load in the webview and renders as a
  // broken-image icon; degrade it to a labelled chip. Remote and
  // data-URL images pass through.
  const safeText = useMemo(() => sanitizeMarkdownImageSyntax(renderedText), [renderedText]);
  const html = useMemo(
    () =>
      DOMPurify.sanitize(chatMarked.parse(safeText, { async: false }) as string, {
        ALLOWED_URI_REGEXP: ALLOWED_CHAT_URI_REGEXP,
      }),
    [safeText],
  );
  const activateLink = (a: HTMLAnchorElement) => {
    const target = classifyChatLink(a.getAttribute("href"));
    openChatLinkTarget(target, { baseDir, remoteMode, openBrowserUrl });
  };
  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    if (window.getSelection()?.toString()) return;
    activateLink(a);
  };
  const onAuxClick = (e: React.MouseEvent) => {
    if (e.button !== 1) return;
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    activateLink(a);
  };
  return <div className="md" onClick={onClick} onAuxClick={onAuxClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

interface MsgRowProps {
  m: Msg;
  agentName: (id: string) => string;
  defaultPrTitle?: string;
  changesDisabled?: boolean;
  peerId?: string;
  baseDir?: string;
  onApproval: (m: Msg, d: string) => void;
  onChanges: (m: Msg, a: "merge" | "discard" | "diff" | "testlog" | "pr", prPayload?: { title: string; body: string; draft: boolean }) => Promise<string | null | void> | void;
  avatars: Record<string, string>;
  frames?: Record<string, AvatarFrame>;
  adapters: AdapterInfo[];
  runs?: Record<string, ThreadRun>;
  onPolicy: (m: Msg, a: "run" | "cancel") => void;
  onPolicyTask: (m: Msg, idx: number, patch: Partial<PolicyTask> | null) => void;
  onReply: (m: Msg) => void;
  onReact: (m: Msg, emoji: string) => void;
  // Local threads only: undo file changes, or branch the conversation here.
  onRestoreBefore?: (m: Msg) => void;
  onPickCheckpoint?: (m: Msg, x: number, y: number) => void;
  onFork?: (m: Msg) => void;
  openAppView?: (msg: Msg) => Promise<void>;
  openBrowserUrl: (url: string) => void;
  onInsertToComposer?: (text: string) => void;
  remoteMode?: boolean;
  userName?: string;
}

function MsgRowImpl({ m, agentName, defaultPrTitle, changesDisabled, peerId, baseDir, onApproval, onChanges, avatars, frames, adapters, runs, onPolicy, onPolicyTask, onReply, onReact, onRestoreBefore, onPickCheckpoint, onFork, onInsertToComposer, openBrowserUrl, openAppView, remoteMode, userName }: MsgRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prDraft, setPrDraft] = useState(false);
  const [prBusy, setPrBusy] = useState(false);
  const [prError, setPrError] = useState<string | null>(null);
  const disp = (s: string): string => (userName ? s.split(USER_MARKER).join(userName) : s);
  const onMsgContextMenu = (e: React.MouseEvent) => {
    if (isEditableTextTarget(e.target)) {
      closeContextMenu();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const targetEl = e.target as HTMLElement | null;
    const anchor = targetEl?.closest("a[href]") as HTMLAnchorElement | null;
    const pre = targetEl?.closest("pre") as HTMLElement | null;
    const prBtn = targetEl?.closest(".ch-pr-link");
    const chFile = targetEl?.closest(".ch-file:not(.dim)") as HTMLElement | null;
    const selected = window.getSelection()?.toString() ?? "";
    const items: ContextMenuItem[] = [];

    if (anchor) {
      items.push(
        ...buildLinkContextMenuItems(anchor.getAttribute("href") ?? "", { baseDir, remoteMode, openBrowserUrl }),
        { type: "separator" },
      );
    } else if (prBtn && m.kind === "changes" && m.changes?.prUrl) {
      items.push(
        ...buildLinkContextMenuItems(m.changes.prUrl, { baseDir, remoteMode, openBrowserUrl }),
        { type: "separator" },
      );
    } else if (chFile?.textContent) {
      items.push(
        ...buildLinkContextMenuItems(chFile.textContent, { baseDir, remoteMode, openBrowserUrl }),
        { type: "separator" },
      );
    }

    if (pre?.textContent) {
      const codeText = pre.textContent;
      items.push(
        {
          id: "copy-code",
          label: t("コードをコピー"),
          onSelect: () => copyTextWithToast(codeText, t("コードをコピーしました")),
        },
        ...(onInsertToComposer
          ? [
              {
                id: "insert-code",
                label: t("コードを入力欄に挿入"),
                onSelect: () => onInsertToComposer(`\`\`\`\n${codeText.replace(/\n$/, "")}\n\`\`\``),
              },
            ]
          : []),
        { type: "separator" },
      );
    }

    if (selected) {
      items.push({
        id: "copy-selection",
        label: t("選択テキストをコピー"),
        onSelect: () => copyTextWithToast(selected),
      });
    }

    const fullText =
      m.kind === "policy" && m.policy
        ? disp(m.policy.approach || m.text || "")
        : m.kind === "approval" && m.approval
          ? [m.approval.summary, m.approval.detail].filter(Boolean).join("\n\n")
          : disp(m.text);

    if (fullText.trim()) {
      items.push({
        id: "copy-message",
        label: t("メッセージをコピー"),
        onSelect: () => copyTextWithToast(fullText, t("メッセージをコピーしました")),
      });
    }

    if ((m.kind === "agent" || m.kind === "user") && !m.streaming && onInsertToComposer) {
      const quoteSource = (selected || disp(m.text)).trim();
      if (quoteSource) {
        const quoted = quoteSource.split("\n").map((line) => `> ${line}`).join("\n");
        items.push({
          id: "quote-to-composer",
          label: t("引用して入力欄へ"),
          onSelect: () => onInsertToComposer(quoted),
        });
      }
    }

    if (m.kind === "agent" && !m.streaming) {
      items.push(
        { type: "separator" },
        {
          id: "reply",
          label: `↩ ${t("返信")}`,
          onSelect: () => {
            setMenuOpen(false);
            onReply(m);
          },
        },
      );
    }

    if (onFork && (m.kind === "agent" || m.kind === "user") && !m.streaming) {
      items.push({ id: "fork", label: t("ここから会話を分岐"), onSelect: () => onFork(m) });
    }
    if (onRestoreBefore && m.kind === "agent" && m.sessionId && !m.streaming) {
      items.push({ id: "restore-before", label: t("この返信の前の状態にファイルを戻す…"), onSelect: () => onRestoreBefore(m) });
    }

    if (m.kind === "changes" && m.changes) {
      const ch = m.changes;
      if (ch.files.length > 0) {
        items.push({
          id: "changes-copy-files",
          label: t("変更ファイル一覧をコピー"),
          onSelect: () => copyTextWithToast(ch.files.join("\n")),
        });
      }
      if (!ch.decision) {
        items.push(
          { type: "separator" },
          {
            id: "changes-merge",
            disabled: changesDisabled || prBusy,
            label: t("マージする"),
            onSelect: () => { void onChanges(m, "merge"); },
          },
          {
            id: "changes-diff",
            label: t("差分を見る"),
            disabled: changesDisabled,
            onSelect: () => { void onChanges(m, "diff"); },
          },
          {
            id: "changes-discard",
            disabled: changesDisabled || prBusy,
            label: t("破棄"),
            danger: true,
            onSelect: () => { void onChanges(m, "discard"); },
          },
        );
      }
    }

    if (m.kind === "policy" && m.policy && m.policy.state === "pending") {
      items.push(
        { type: "separator" },
        {
          id: "policy-run",
          label: t("この方針で実行"),
          onSelect: () => onPolicy(m, "run"),
        },
        {
          id: "policy-cancel",
          label: t("やめる"),
          danger: true,
          onSelect: () => onPolicy(m, "cancel"),
        },
      );
    }

    if (m.kind === "approval" && m.approval) {
      const ap = m.approval;
      if (ap.detail && !pre?.textContent) {
        items.push({
          id: "approval-copy-detail",
          label: t("詳細をコピー"),
          onSelect: () => copyTextWithToast(ap.detail!),
        });
      }
      if (!ap.decision && ap.choices.length > 0) {
        items.push(
          { type: "separator" },
          ...ap.choices.map((c) => ({
            id: `approval-choice-${c}`,
            label: choiceLabel(c),
            danger: c === "deny",
            onSelect: () => onApproval(m, c),
          })),
        );
      }
    }

    openContextMenu(e.clientX, e.clientY, items);
  };
  if (m.kind === "system") return <div className="sys-line" onContextMenu={onMsgContextMenu}><LinkifiedText text={disp(m.text)} openBrowserUrl={openBrowserUrl} /></div>;
  if (m.kind === "activity") return m.appView && openAppView ?
    <div className="sys-line"><button onClick={() => void openAppView(m)}>{t("アプリを開く")} · {m.appView.title}</button></div> : null;
  if (m.kind === "changes" && m.changes) {
    const ch = m.changes;
    const openPrForm = () => {
      if (!prOpen && !prTitle.trim()) {
        const cleaned = defaultPrTitle && !isUntitledThread(defaultPrTitle) ? defaultPrTitle : ch.shortStat || "";
        setPrTitle(cleaned);
      }
      setPrError(null);
      setPrOpen((v) => !v);
    };
    const submitPr = async () => {
      if (!prTitle.trim() || prBusy || changesDisabled) return;
      setPrBusy(true);
      setPrError(null);
      try {
        const err = await onChanges(m, "pr", { title: prTitle.trim(), body: prBody, draft: prDraft });
        if (err) {
          setPrError(err);
        } else {
          setPrOpen(false);
        }
      } catch (e) {
        setPrError(String(e));
      } finally {
        setPrBusy(false);
      }
    };
    const isEn = currentLang() === "en";
    return (
      <div className="changes-card" onContextMenu={onMsgContextMenu}>
        <div className="ch-head">
          {t("変更の提案")} — {m.agentId ? agentName(m.agentId) : ""} {t("（worktree で作業しました）")}
        </div>
        <div className="ch-files">
          {ch.files.slice(0, 12).map((f) => <div key={f} className="ch-file">{f}</div>)}
          {ch.files.length > 12 && (
            <div className="ch-file dim">
              {isEn ? `…and ${ch.files.length - 12} more` : `…ほか ${ch.files.length - 12} 件`}
            </div>
          )}
        </div>
        {(ch.shortStat || ch.ahead > 0) && (
          <div className="ch-stat">
            {ch.shortStat}
            {ch.ahead > 0
              ? isEn
                ? ` · ${ch.ahead} unmerged commit${ch.ahead === 1 ? "" : "s"}`
                : ` ・ 未マージのコミット ${ch.ahead} 件`
              : ""}
          </div>
        )}
        {ch.test && ch.test.state !== "none" && (
          <div className={`ch-test ${ch.test.state}`}>
            <span>{ch.test.state === "running" ? t("テスト実行中…") : ch.test.label}</span>
            {ch.test.state === "fail" && ch.test.tail && (
              <button className="ch-log" disabled={changesDisabled} onClick={() => { void onChanges(m, "testlog"); }}>{t("出力を見る")}</button>
            )}
          </div>
        )}
        {ch.prUrl && (
          <div className="ch-pr-row">
            <button type="button" className="ch-pr-link" onClick={() => openBrowserUrl(ch.prUrl!)}>
              <span>{forgeText(t("PR 作成済み"), isGitLabMrUrl(ch.prUrl))}{prNumberFromUrl(ch.prUrl) ? `: ${prNumberFromUrl(ch.prUrl)}` : ""} — {forgeText(t("GitHub で PR を開く"), isGitLabMrUrl(ch.prUrl))}</span>
              <ExternalLinkIco size={12} />
            </button>
          </div>
        )}
        {ch.decision ? <div className="ap-done">→ {ch.decision === "merged" ? t("マージしました") : t("破棄しました")}</div> : (
          <>
            <div className="ap-actions">
              <button className="allow" disabled={changesDisabled || prBusy} onClick={() => { void onChanges(m, "merge"); }}>{t("マージする")}</button>
              {!ch.prUrl && (
                <button type="button" className="ch-pr-btn" disabled={changesDisabled || prBusy} onClick={openPrForm}>{t("PR作成")}</button>
              )}
              <button disabled={changesDisabled} onClick={() => { void onChanges(m, "diff"); }}>{t("差分を見る")}</button>
              {onPickCheckpoint && <button disabled={prBusy} aria-haspopup="menu" onClick={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                onPickCheckpoint(m, box.left, box.bottom);
              }}>{t("巻き戻す")}</button>}
              <button className="deny" disabled={changesDisabled || prBusy} onClick={() => { void onChanges(m, "discard"); }}>{t("破棄")}</button>
            </div>
            {prOpen && !ch.prUrl && (
              <div className="ch-pr-form">
                <input
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                  placeholder={t("PR のタイトル")}
                  disabled={changesDisabled || prBusy}
                />
                <textarea
                  rows={3}
                  value={prBody}
                  onChange={(e) => setPrBody(e.target.value)}
                  placeholder={t("変更の概要を入力…")}
                  disabled={changesDisabled || prBusy}
                />
                <label className="gh-check-row">
                  <input
                    type="checkbox"
                    checked={prDraft}
                    onChange={(e) => setPrDraft(e.target.checked)}
                    disabled={changesDisabled || prBusy}
                  />
                  <span>{t("Draft PR として作成")}</span>
                </label>
                {prError && <div className="gh-notice err">{prError}</div>}
                <div className="gh-form-actions">
                  <button type="button" className="gh-act-btn" disabled={prBusy} onClick={() => setPrOpen(false)}>
                    {t("キャンセル")}
                  </button>
                  <button
                    type="button"
                    className="gh-act-btn primary"
                    disabled={changesDisabled || prBusy || !prTitle.trim()}
                    onClick={() => void submitPr()}
                  >
                    {prBusy ? t("作成中…") : t("PR を作成")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    );
  }
  if (m.kind === "policy" && m.policy) {
    const p = m.policy;
    const run = runs?.[m.chatId] && runs[m.chatId].id === p.runId ? runs[m.chatId] : undefined;
    const statusOf = (i: number) => run?.tasks[i]?.status;
    const chip = (s?: string) => (s === "done" ? t("✔ 完了") : s === "failed" ? t("✘ 失敗") : s === "running" ? t("実行中…") : t("待ち"));
    return (
      <div className="policy-card" onContextMenu={onMsgContextMenu}>
        <div className="pol-head">📋 {t("方針（合議の結果）")} — {m.agentId ? agentName(m.agentId) : ""}</div>
        {p.approach && <div className="pol-approach"><Markdown text={disp(p.approach)} baseDir={baseDir} remoteMode={remoteMode} openBrowserUrl={openBrowserUrl} /></div>}
        <div className="pol-tasks">
          {p.tasks.map((task, i) => (
            <div key={i} className="pol-task">
              <span className="pol-idx">{i + 1}</span>
              <span className="pol-title">{task.title}</span>
              {task.dependsOn.length > 0 && <span className="pol-dep">{tf("依存：{tasks}", { tasks: task.dependsOn.map((d) => d + 1).join(", ") })}</span>}
              {p.state === "pending" ? (
                <>
                  <select value={task.agentId} onChange={(e) => onPolicyTask(m, i, { agentId: e.target.value })}>
                    {adapters.map((a) => <option key={a.id} value={a.id}>{agentName(a.id)}</option>)}
                  </select>
                  <button className="mini" onClick={() => onPolicyTask(m, i, null)}>✕</button>
                </>
              ) : (
                <>
                  <span className="pol-agent">{agentName(task.agentId)}</span>
                  {p.state === "running" && <span className={`task-chip ${statusOf(i) ?? "queued"}`}>{chip(statusOf(i))}</span>}
                </>
              )}
            </div>
          ))}
        </div>
        {p.state === "pending" && (
          <div className="ap-actions">
            <button className="allow" onClick={() => onPolicy(m, "run")}>{t("この方針で実行")}</button>
            <button className="deny" onClick={() => onPolicy(m, "cancel")}>{t("やめる")}</button>
          </div>
        )}
        {p.state === "running" && <div className="dim small">{t("実行中です。進捗は右ペインの「タスク」タブで見られます。")}</div>}
        {p.state === "done" && <div className="ap-done">{t("→ 完了しました")}</div>}
        {p.state === "cancelled" && <div className="ap-done">{t("→ 取りやめました")}</div>}
      </div>
    );
  }
  if (m.kind === "approval" && m.approval) {
    const a = m.approval;
    return (
      <div className="approval-card" onContextMenu={onMsgContextMenu}>
        <div className="ap-head">{a.kind === "question" ? t("質問") : `${t("承認リクエスト")} (${a.kind})`} — {m.agentId ? agentName(m.agentId) : ""}</div>
        <div className="ap-summary">{a.summary}</div>
        {a.detail && <pre className="ap-detail">{a.detail}</pre>}
        {a.decision ? <div className="ap-done">→ {choiceLabel(a.decision)}</div> : (
          <div className="ap-actions">
            {a.choices.map((c) => (
              <button key={c} className={c === "deny" ? "deny" : "allow"} onClick={() => onApproval(m, c)}>{choiceLabel(c)}</button>
            ))}
          </div>
        )}
      </div>
    );
  }
  if (m.kind === "user") {
    return (
      <div className="row user" data-msg-id={m.id} onContextMenu={onMsgContextMenu}>
        {m.files && m.files.length > 0 && (
          <div className="user-files-row">
            {m.files.map((f, i) => {
              const badge = fileBadgeOf(f.name, f.isDir);
              return (
                <button
                  key={`${f.path}:${i}`}
                  type="button"
                  className="catt-file msg-file-chip"
                  title={f.path}
                  onClick={() => {
                    if (!remoteMode) openLocalPathWithToast(f.path, baseDir);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openContextMenu(e.clientX, e.clientY, buildLinkContextMenuItems(f.path, { baseDir, remoteMode, openBrowserUrl }));
                  }}
                >
                  <span className={`catt-badge tone-${badge.tone}`}>{badge.code}</span>
                  <span className="catt-name">{f.name}</span>
                </button>
              );
            })}
          </div>
        )}
        {m.attachments && m.attachments.length > 0 && (
          <div className="attach-row user-attach-row">
            {m.attachments.map((a) => (
              <AttachmentImg key={a.id} a={a} remoteMode={remoteMode} peerId={changesDisabled ? undefined : peerId} />
            ))}
          </div>
        )}
        {(m.text.trim() || (!m.attachments?.length && !m.files?.length)) && (
          <div className="bubble user-b">
            {m.replyTo && <div className="quote-block">{m.replyTo.name}{currentLang() === "en" ? ": " : "："}<LinkifiedText text={disp(m.replyTo.excerpt)} openBrowserUrl={openBrowserUrl} /></div>}
            <LinkifiedText text={disp(m.text)} openBrowserUrl={openBrowserUrl} />
          </div>
        )}
        <div className="meta right">{nowTime(m.ts)} {t("既読")}{m.targets ? `${currentLang() === "en" ? " · → " : " ・→ "}${m.targets.map((id) => agentName(id)).join(currentLang() === "en" ? ", " : "、")}` : ""}</div>
      </div>
    );
  }
  const aid = m.agentId ?? "claude-code";
  const reactionEntries = Object.entries(m.reactions ?? {}).filter(([, who]) => who.length > 0);
  return (
    <div className="row agent" data-msg-id={m.id} onContextMenu={onMsgContextMenu}>
      <AgentAvatar id={aid} label={agentName(aid)} avatars={avatars} frames={frames} />
      <div className="agent-col">
        <div className="agent-label">{agentName(aid)}</div>
        {(m.text.trim() || m.streaming || !m.attachments?.length) && (
          <div className="bubble agent-b" onClick={() => { if (!window.getSelection()?.toString()) setMenuOpen((v) => !v); }}>
            {m.replyTo && <div className="quote-block">{m.replyTo.name}{currentLang() === "en" ? ": " : "："}<LinkifiedText text={disp(m.replyTo.excerpt)} openBrowserUrl={openBrowserUrl} /></div>}
            <Markdown text={disp(m.text)} baseDir={baseDir} remoteMode={remoteMode} openBrowserUrl={openBrowserUrl} streaming={m.streaming} />{m.streaming ? "▍" : ""}
          </div>
        )}
        {m.attachments && m.attachments.length > 0 && (
          <div className="attach-row">{m.attachments.map((a) => <AttachmentImg key={a.id} a={a} remoteMode={remoteMode} peerId={changesDisabled ? undefined : peerId} />)}</div>
        )}
        {menuOpen && !m.streaming && (
          <div className="msg-actions">
            {REACTION_EMOJIS.map((e) => (
              <button key={e} className="react-btn" onClick={() => { onReact(m, e); setMenuOpen(false); }}>{e}</button>
            ))}
            <button className="reply-btn" onClick={() => { onReply(m); setMenuOpen(false); }}>{t("↩ 返信")}</button>
          </div>
        )}
        {reactionEntries.length > 0 && (
          <div className="reaction-chips">
            {reactionEntries.map(([emoji, who]) => (
              <button key={emoji} className={`reaction-chip ${who.includes("user") ? "mine" : ""}`} onClick={() => onReact(m, emoji)}>
                {emoji} {who.length}
              </button>
            ))}
          </div>
        )}
        <div className="meta">{nowTime(m.ts)}</div>
      </div>
    </div>
  );
}

// Standard approval answers are translated; a question's own options are shown as written.
const choiceLabel = (choice: string): string => (choice === "allow" ? t("許可") : choice === "deny" ? t("拒否") : choice);

export const MsgRow = React.memo((props: React.ComponentProps<typeof MsgRowImpl>) => (
  <ErrorBoundary area="message" variant="row" resetKey={props.m}><MsgRowImpl {...props} /></ErrorBoundary>
), (prev, next) => (
  prev.m === next.m
  && prev.avatars === next.avatars
  && prev.frames === next.frames
  && prev.adapters === next.adapters
  && prev.runs === next.runs
  && prev.baseDir === next.baseDir
  && prev.peerId === next.peerId
  && prev.changesDisabled === next.changesDisabled
  && prev.remoteMode === next.remoteMode
  && prev.openBrowserUrl === next.openBrowserUrl
  && prev.userName === next.userName
  && prev.defaultPrTitle === next.defaultPrTitle
));
