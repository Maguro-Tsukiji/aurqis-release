import React, { useEffect, useReducer, useRef, useState } from "react";
import type { ITheme } from "@xterm/xterm";
import { openContextMenu } from "../context-menu";
import { t } from "../i18n";
import { emptyTerminalTabs, terminalScopeKey, terminalTabs, type TerminalScope } from "../terminal-tabs";
import type { RemotePeerConfig, RemotePeerRuntime } from "../remote/types";
import type { ChatThread } from "../types";
import type { TermPaneActions } from "./TermPane";
import { BrowserActionIco } from "./Icons";
import "./TerminalArea.css";

const TermPane = React.lazy(() => import("./TermPane").then(module => ({ default: module.TermPane })));

interface DockProps {
  cwd: string;
  visible: boolean;
  height: number;
  theme: ITheme;
  peer?: RemotePeerConfig;
  online: boolean;
  onClose: () => void;
  onOpenLink: (url: string) => void;
  onInsert: (text: string) => void;
  onResize: React.MouseEventHandler<HTMLDivElement>;
}

function TerminalDock({ cwd, visible, height, theme, peer, online, onClose, onOpenLink, onInsert, onResize }: DockProps) {
  const [state, dispatch] = useReducer(terminalTabs, undefined, emptyTerminalTabs);
  const [maximized, setMaximized] = useState(false);
  const [ratio, setRatio] = useState(50);
  const [searchId, setSearchId] = useState<number | null>(null);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const actions = useRef(new Map<number, TermPaneActions>());
  const groupId = React.useId();
  const grid = useRef<HTMLDivElement>(null);
  const tablist = useRef<HTMLDivElement>(null);
  const editInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (visible) dispatch({ type: "ensure", cwd });
  }, [visible, cwd]);
  useEffect(() => {
    if (editing) { editInput.current?.focus(); editInput.current?.select(); }
  }, [editing?.id]);
  useEffect(() => {
    tablist.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [state.activeId]);

  const close = (id: number) => {
    dispatch({ type: "close", id });
    if (searchId === id) setSearchId(null);
    if (state.instances.length === 1) { setMaximized(false); onClose(); }
  };
  const commitName = () => {
    if (editing) dispatch({ type: "rename", id: editing.id, title: editing.text });
    setEditing(null);
  };
  const boundRatio = (n: number) => setRatio(Math.min(80, Math.max(20, n)));
  const toggleSearch = () => setSearchId(id => id === state.activeId ? null : state.activeId);
  const active = state.instances.find(term => term.id === state.activeId);
  return <>
    {visible && !maximized && <div className="resizer h" onMouseDown={onResize} />}
    <section className={`terminal terminal-dock${maximized ? " term-maximized" : ""}`} hidden={!visible} style={{ height }}
      aria-label={t("ターミナル")} onKeyDownCapture={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.shiftKey) return;
        if ((event.metaKey || (event.ctrlKey && !/Mac/i.test(navigator.platform))) && event.key.toLowerCase() === "f") {
          event.preventDefault(); event.stopPropagation();
          setSearchId(state.activeId);
          grid.current?.querySelector<HTMLInputElement>(".term-session:not([hidden]) .term-search input")?.select();
        }
      }}>
      <div className="term-head" onContextMenu={event => {
        const items = actions.current.get(state.activeId)?.headerMenu();
        if (items) { event.preventDefault(); event.stopPropagation(); openContextMenu(event.clientX, event.clientY, items); }
      }}>
        <div ref={tablist} className="term-tablist" role="tablist" aria-label={t("ターミナルタブ")}>
          {state.instances.map((term, index) => {
            const name = term.title || `${t("シェル")} ${term.id}`;
            const rename = () => setEditing({ id: term.id, text: name });
            return <div className={`term-tab${state.activeId === term.id ? " selected" : ""}`} key={term.id}>
              {editing?.id === term.id ? <input ref={editInput} value={editing.text} maxLength={80} aria-label={t("シェルの名前")}
                onChange={event => setEditing({ id: term.id, text: event.target.value })} onBlur={commitName}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  if (event.key === "Enter") { event.preventDefault(); commitName(); }
                  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setEditing(null); }
                }} /> : <button type="button" role="tab" id={`${groupId}-tab-${term.id}`} aria-controls={`${groupId}-pane-${term.id}`} aria-selected={term.id === state.activeId}
                tabIndex={term.id === state.activeId ? 0 : -1} title={`${name}\n${term.cwd}`}
                onClick={() => dispatch({ type: "select", id: term.id })}
                onDoubleClick={rename} onContextMenu={event => {
                  event.preventDefault(); event.stopPropagation();
                  openContextMenu(event.clientX, event.clientY, [
                    { id: "term-rename", label: t("名前を変更"), onSelect: rename },
                    { type: "separator" },
                    ...(actions.current.get(term.id)?.headerMenu() ?? []),
                  ]);
                }} onKeyDown={event => {
                  const length = state.instances.length;
                  let next = index;
                  if (event.key === "ArrowRight") next = (index + 1) % length;
                  else if (event.key === "ArrowLeft") next = (index + length - 1) % length;
                  else if (event.key === "Home") next = 0;
                  else if (event.key === "End") next = length - 1;
                  else if (event.key === "F2") { event.preventDefault(); rename(); return; }
                  else return;
                  event.preventDefault();
                  dispatch({ type: "select", id: state.instances[next].id });
                  tablist.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                }}>
                {term.unread && <span className="term-unread" title={t("未読の出力")} aria-label={t("未読の出力")} role="img" />}
                <span className="term-tab-name">{name}</span>
                {peer && <small className="term-peer">{peer.label}</small>}
                {term.exited && <small className="term-status">{t("終了済み")}</small>}
              </button>}
              <button type="button" className="term-close" aria-label={`${t("シェルを終了")} · ${name}`} title={t("シェルを終了")}
                onClick={() => close(term.id)}>×</button>
            </div>;
          })}
        </div>
        <button className="term-action" type="button" title={t("新しいシェル")} aria-label={t("新しいシェル")}
          disabled={!online} onClick={() => dispatch({ type: "add", cwd })}>＋</button>
        <span className="term-thread" title={active?.cwd}>{active?.cwd}</span>
        <button className="term-action" type="button" title={t("出力を検索")} aria-label={t("出力を検索")}
          aria-pressed={searchId !== null && searchId === state.activeId} onClick={toggleSearch}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.5"/><path d="m10 10 4 4"/></svg>
        </button>
        <button className="term-action" type="button" title={t(state.split ? "分割を解除" : "横に分割")} aria-label={t(state.split ? "分割を解除" : "横に分割")}
          aria-pressed={!!state.split} disabled={!state.split && !online && state.instances.length < 2} onClick={() => dispatch({ type: "split", cwd })}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="1.5" y="2" width="13" height="12" rx="1.5"/><path d="M8 2v12"/></svg>
        </button>
        <button className="term-action" type="button" title={t(maximized ? "ターミナルの高さを戻す" : "ターミナルを最大化")}
          aria-label={t(maximized ? "ターミナルの高さを戻す" : "ターミナルを最大化")} aria-pressed={maximized} onClick={() => setMaximized(value => !value)}>
          <BrowserActionIco kind={maximized ? "restore" : "expand"} size={14}/>
        </button>
      </div>
      <div className="term-grid" ref={grid} style={{ gridTemplateColumns: state.split ? `minmax(0, ${ratio}fr) 6px minmax(0, ${100-ratio}fr)` : "minmax(0,1fr)" }}>
        {state.split && <div className="term-divider" role="separator" aria-orientation="vertical" tabIndex={0}
          aria-label={t("ターミナルの分割幅")} aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(ratio)}
          onPointerDown={event => { if (event.button === 0) { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); } }}
          onPointerMove={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const rect = grid.current?.getBoundingClientRect();
            if (rect?.width) boundRatio(100 * (event.clientX - rect.left) / rect.width);
          }} onKeyDown={event => {
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
              event.preventDefault(); boundRatio(ratio + (event.key === "ArrowLeft" ? -5 : 5));
            }
          }}/>}
        {state.instances.map(term => {
          const shown = state.split ? state.split.includes(term.id) : term.id === state.activeId;
          return <div key={term.id} className="term-session" data-active={term.id === state.activeId} hidden={!shown} role="tabpanel" id={`${groupId}-pane-${term.id}`}
            aria-label={term.title || `${t("シェル")} ${term.id}`} style={{ gridColumn: state.split?.[1] === term.id ? 3 : 1 }}
            onFocusCapture={() => dispatch({ type: "select", id: term.id })} onPointerDown={() => dispatch({ type: "select", id: term.id })}>
            <React.Suspense fallback={null}>
              <TermPane actionsRef={value => { if (value) actions.current.set(term.id, value); else actions.current.delete(term.id); }}
                cwd={term.cwd} termTheme={theme} peerId={peer?.id} peerUrl={peer?.url} peerOnline={online}
                visible={visible && shown} active={state.activeId === term.id} searching={searchId === term.id && term.id === state.activeId}
                onCloseSearch={() => setSearchId(null)} onOpenLink={onOpenLink} onCloseTerm={() => close(term.id)}
                onInsertToComposer={text => { setMaximized(false); onInsert(text); }}
                onExited={value => dispatch({ type: "exited", id: term.id, value })}
                onUnread={value => dispatch({ type: "unread", id: term.id, value })} />
            </React.Suspense>
          </div>;
        })}
      </div>
    </section>
  </>;
}

interface AreaProps extends Omit<DockProps, "peer" | "online" | "cwd" | "visible"> {
  scope: TerminalScope | null;
  open: boolean;
  chats: ChatThread[];
  peers?: RemotePeerConfig[];
  remoteStates: Record<string, RemotePeerRuntime>;
}

export function TerminalArea({ scope, open, chats, peers, remoteStates, ...dock }: AreaProps) {
  const [scopes, setScopes] = useState<Array<TerminalScope & { key: string; cwd: string }>>([]);
  const key = scope ? terminalScopeKey(scope) : null;
  const { peerId, chatId, projectId, cwd } = scope ?? {};
  useEffect(() => {
    setScopes(previous => {
      const kept = previous.filter(item => {
        if (!item.peerId) return chats.some(chat => chat.id === item.chatId);
        if (!peers?.some(peer => peer.id === item.peerId)) return false;
        const runtime = remoteStates[item.peerId];
        if (runtime?.status !== "online" || !runtime.summary) return true;
        if (item.chatId) return runtime.summary.chats.some(chat => chat.id === item.chatId);
        return !item.projectId || runtime.summary.projects.some(project => project.id === item.projectId);
      });
      if (key && open && typeof cwd === "string") {
        const existing = kept.find(item => item.key === key);
        if (!existing) return [...kept, { key, peerId, chatId, projectId, cwd }];
        if (existing.cwd !== cwd) return kept.map(item => item === existing ? { ...item, cwd } : item);
      }
      return kept.length === previous.length ? previous : kept;
    });
  }, [key, peerId, chatId, projectId, cwd, open, chats, peers, remoteStates]);

  return <>
    {open && peerId && cwd === undefined && !scopes.some(item => item.key === key) && <section className="terminal" style={{ height: dock.height }}>
      <div className="term-head">{peers?.find(peer => peer.id === peerId)?.label}</div>
      <div className="dim small">{t(remoteStates[peerId]?.status === "online" ? "読み込み中…" : "リモートマシンがオフラインです")}</div>
    </section>}
    {scopes.map(item => {
      const peer = peers?.find(candidate => candidate.id === item.peerId);
      if (item.peerId && !peer) return null;
      return <TerminalDock {...dock} key={item.key} cwd={item.cwd} visible={open && key === item.key}
        peer={peer} online={!item.peerId || remoteStates[item.peerId]?.status === "online"} />;
    })}
  </>;
}
