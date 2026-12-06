import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { invokeOnTarget } from "../remote/rpc";
import { listen } from "@tauri-apps/api/event";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { terminalLinkPattern, terminalLinkUrl } from "../terminal-tabs";
import { t } from "../i18n";
import { showToast } from "../toast";
import { openContextMenu, type ContextMenuItem } from "../context-menu";
import { copyTextWithToast, openFolderWithToast, uid } from "../helpers";

type TerminalEvent = { id: string; data?: string; streamKey?: string };
type PeerTerminalEvent = { peerId: string; event: string; payload: TerminalEvent };

export interface TermPaneActions {
  headerMenu: () => ContextMenuItem[];
}

interface TermPaneProps {
  actionsRef: React.Ref<TermPaneActions>;
  cwd: string;
  termTheme: ITheme;
  peerId?: string;
  peerUrl?: string;
  active: boolean;
  visible: boolean;
  searching: boolean;
  onCloseSearch: () => void;
  onOpenLink: (url: string) => void;
  onUnread: (unread: boolean) => void;
  onExited: (exited: boolean) => void;
  peerOnline?: boolean;
  onInsertToComposer?: (text: string) => void;
  onCloseTerm?: () => void;
}

export function TermPane(props: TermPaneProps) {
  const { cwd, termTheme, peerId, peerOnline, searching, active, visible, onInsertToComposer, onCloseTerm } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const termRefX = useRef<Terminal | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const search = useRef<SearchAddon | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState({ resultIndex: -1, resultCount: 0 });
  const unread = useRef(false);
  const stopConnection = useRef<(message: string) => void>(null);
  const [exited, setExited] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const online = !peerId || peerOnline === true;
  const restartShell = () => { if (online) setAttempt(n => n + 1); };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      fontSize: 12.5,
      fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, 'Courier New', monospace",
      theme: latest.current.termTheme,
      allowProposedApi: true, // SearchAddon uses markers and decorations for all matches.
      cursorBlink: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const searchAddon = new SearchAddon();
    term.loadAddon(searchAddon);
    search.current = searchAddon;
    searchAddon.onDidChangeResults(setResult);
    term.loadAddon(new WebLinksAddon((_event, uri) => {
      const url = terminalLinkUrl(uri, peerId ? latest.current.peerUrl ?? "" : undefined);
      if (url) latest.current.onOpenLink(url);
      else showToast(t("接続先の URL を開けません"), "error");
    }, { urlRegex: terminalLinkPattern }));
    term.open(host);
    termRefX.current = term;
    setExited(false);
    latest.current.onExited(false);
    const resize = () => { if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit(); };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(host);

    let disposed = false;
    let ended = false;
    let id: string | null = null;
    const streamKey = uid("pty");
    const unlisten: Array<() => void> = [];
    const close = (terminalId: string) => invokeOnTarget(peerId, "term_close", { id: terminalId }).catch(() => undefined);
    const finish = (message: string) => {
      if (disposed || ended) return;
      ended = true;
      if (id) void close(id);
      id = null;
      setExited(true);
      latest.current.onExited(true);
      term.writeln("\r\n[" + message + "]");
    };
    stopConnection.current = finish;
    const receive = (event: string, payload: TerminalEvent) => {
      if (disposed || ended || (event !== "term-output" && event !== "term-exit")) return;
      // The first prompt (or an immediate exit) can arrive before the spawn response.
      if (!payload || (id ? payload.id !== id : payload.streamKey !== streamKey)) return;
      if (event === "term-exit") {
        id = null;
        finish(t("シェルが終了しました"));
      } else if (typeof payload.data === "string") {
        const data = atob(payload.data);
        term.write(Uint8Array.from(data, c => c.charCodeAt(0)));
        if (data && !latest.current.visible && !unread.current) {
          unread.current = true;
          latest.current.onUnread(true);
        }
      }
    };
    const subscribe = async (pending: Promise<() => void>) => {
      const off = await pending;
      if (disposed) off(); else unlisten.push(off);
    };
    // One outstanding write per shell preserves keystroke order across asynchronous RPCs.
    let input = "";
    let writing = false;
    const flushInput = async () => {
      if (!id || ended || writing) return;
      writing = true;
      try {
        while (input && id && !ended && !disposed) {
          const data = input;
          input = "";
          await invokeOnTarget(peerId, "term_write", { id, data });
        }
      } catch (err) {
        finish(String(err));
      } finally {
        writing = false;
      }
    };
    term.onData((chunk) => {
      if (disposed || ended) return;
      input += chunk;
      void flushInput();
    });

    let resizing = false;
    let sizeChanged = false;
    const resizeShell = async () => {
      if (!id || ended || disposed) return;
      sizeChanged = true;
      if (resizing) return;
      resizing = true;
      try {
        while (sizeChanged && id && !ended && !disposed) {
          sizeChanged = false;
          await invokeOnTarget(peerId, "term_resize", { id, cols: term.cols, rows: term.rows });
        }
      } catch (err) {
        finish(String(err));
      } finally {
        resizing = false;
      }
    };
    term.onResize(() => void resizeShell());

    void (async () => {
      try {
        if (peerId && !latest.current.peerOnline) {
          finish(t("リモートマシンがオフラインです"));
          return;
        }
        if (peerId) {
          await subscribe(listen<PeerTerminalEvent>("peer-client-rpc-event", ({ payload }) => {
            if (payload.peerId === peerId) receive(payload.event, payload.payload);
          }));
        } else {
          await Promise.all(["term-output", "term-exit"].map((event) =>
            subscribe(listen<TerminalEvent>(event, ({ payload }) => receive(event, payload))),
          ));
        }
        if (disposed || ended) return;
        const cols = term.cols;
        const rows = term.rows;
        const newId = await invokeOnTarget<string>(peerId, "term_spawn", { cwd, cols, rows, streamKey });
        if (disposed || ended) { void close(newId); return; }
        id = newId;
        void flushInput();
        if (cols !== term.cols || rows !== term.rows) {
          void resizeShell();
        }
      } catch (err) {
        finish(String(err));
      }
    })();

    return () => {
      disposed = true;
      ro.disconnect();
      unlisten.forEach((off) => off());
      if (id) void close(id);
      stopConnection.current = null;
      search.current = null;
      termRefX.current = null;
      term.dispose();
    };
  }, [peerId, cwd, attempt]);

  useEffect(() => {
    if (!online) stopConnection.current?.(t("リモートマシンがオフラインです"));
  }, [online]);

  useEffect(() => {
    if (visible && unread.current) {
      unread.current = false;
      latest.current.onUnread(false);
    }
    if (active && visible && !searching && !document.activeElement?.closest('[role="tablist"]')) termRefX.current?.focus();
  }, [active, visible, searching, attempt]);

  const find = (text: string, backwards = false, incremental = false) => {
    const options = { incremental, decorations: {
      matchBorder: "#b09749", matchOverviewRuler: "#b09749",
      activeMatchBorder: "#e29f33", activeMatchColorOverviewRuler: "#e29f33",
    } };
    if (!text) search.current?.clearDecorations();
    else if (backwards) search.current?.findPrevious(text, options);
    else search.current?.findNext(text, options);
  };
  useEffect(() => {
    if (searching && visible) {
      searchInput.current?.focus();
      searchInput.current?.select();
      find(query, false, true);
    } else search.current?.clearDecorations();
  }, [searching, visible, attempt]);

  useEffect(() => {
    const term = termRefX.current;
    if (term) term.options.theme = termTheme;
  }, [termTheme]);

  const termFolderAndControlItems = (): ContextMenuItem[] => [
    ...(!peerId ? [{
      id: "term-open-cwd",
      label: `📁 ${t("作業フォルダを開く")}`,
      onSelect: () => openFolderWithToast(cwd),
    }] : []),
    {
      id: "term-copy-cwd",
      label: t("作業フォルダのパスをコピー"),
      onSelect: () => copyTextWithToast(cwd, t("パスをコピーしました")),
    },
    { type: "separator" },
    {
      id: "term-restart",
      label: t("シェルを再起動"),
      disabled: !online,
      onSelect: restartShell,
    },
    ...(onCloseTerm
      ? [
          {
            id: "term-close",
            label: t("シェルを終了"),
            onSelect: onCloseTerm,
          },
        ]
      : []),
  ];

  useImperativeHandle(props.actionsRef, () => ({
    headerMenu: () => [
      { id: "term-clear", label: t("ターミナルをクリア"), onSelect: () => termRefX.current?.clear() },
      { type: "separator" },
      ...termFolderAndControlItems(),
    ],
  }));

  const onTermContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const term = termRefX.current;
    if (!term) return;
    const sel = term.hasSelection() ? term.getSelection() : "";
    const items: ContextMenuItem[] = [];
    if (sel) {
      items.push(
        {
          id: "term-copy",
          label: t("コピー"),
          onSelect: () => {
            copyTextWithToast(sel);
            term.focus();
          },
        },
        ...(onInsertToComposer
          ? [
              {
                id: "term-quote-to-composer",
                label: t("選択テキストを入力欄に引用"),
                onSelect: () => onInsertToComposer(`\`\`\`\n${sel.replace(/\n$/, "")}\n\`\`\``),
              },
            ]
          : []),
        {
          id: "term-clear-sel",
          label: t("選択を解除"),
          onSelect: () => {
            term.clearSelection();
            term.focus();
          },
        },
        { type: "separator" },
      );
    }
    items.push(
      {
        id: "term-paste",
        label: t("貼り付け"),
        onSelect: async () => {
          term.focus();
          if (!navigator.clipboard?.readText) {
            showToast(t("この環境では貼り付けメニューを利用できません（ショートカットで貼り付けてください）"), "error");
            return;
          }
          try {
            const clip = await navigator.clipboard.readText();
            if (clip) term.paste(clip);
          } catch {
            showToast(t("クリップボードの読み取りが許可されませんでした（ショートカットで貼り付けてください）"), "error");
          }
        },
      },
      { type: "separator" },
      {
        id: "term-select-all",
        label: t("すべて選択"),
        onSelect: () => {
          term.selectAll();
          term.focus();
        },
      },
      {
        id: "term-clear",
        label: t("ターミナルをクリア"),
        onSelect: () => {
          term.clear();
          term.focus();
        },
      },
      { type: "separator" },
      ...termFolderAndControlItems(),
    );
    openContextMenu(e.clientX, e.clientY, items);
  };

  return (
    <>
      {searching && <form className="term-search" role="search" onSubmit={event => { event.preventDefault(); find(query); }}>
        <input ref={searchInput} aria-label={t("出力を検索")} placeholder={t("出力を検索")} value={query}
          onChange={event => { setQuery(event.target.value); find(event.target.value, false, true); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); latest.current.onCloseSearch(); }
            if (event.key === "Enter") { event.preventDefault(); find(query, event.shiftKey); }
          }} />
        <output aria-live="polite">{query && (result.resultCount ? `${Math.max(0, result.resultIndex + 1)}/${result.resultCount}` : "0")}</output>
        <button type="button" title={t("前の一致")} aria-label={t("前の一致")} disabled={!query} onClick={() => find(query, true)}>↑</button>
        <button type="submit" title={t("次の一致")} aria-label={t("次の一致")} disabled={!query}>↓</button>
        <button type="button" title={t("検索を閉じる")} aria-label={t("検索を閉じる")} onClick={props.onCloseSearch}>×</button>
      </form>}
      {exited && <div className="term-exit">
        <span>{online ? t("シェルが終了しました") : t("リモートマシンがオフラインです")}</span>
        {online && <button className="mini" onClick={restartShell}>{t("再起動")}</button>}
      </div>}
      <div className="term-host" ref={hostRef} onContextMenu={onTermContextMenu} />
    </>
  );
}
