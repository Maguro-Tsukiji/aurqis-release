import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { normalizeExternalHttpUrl } from "@aurqis2/ui/chat-links";
import { t } from "../i18n";
import { showToast } from "../toast";
import { attachBrowser, supportsBrowserCapture, supportsElementPick, type BrowserHandle } from "../browser-host";
import { formatPickedElement } from "../element-context";
import { copyTextWithToast, DEFAULT_BROWSER_URL, openExternalUrl } from "../helpers";
import type { BrowserTabState } from "../types";
import { BrowserActionIco, ExternalLinkIco } from "./Icons";
import "./BrowserPane.css";

interface BrowserPaneProps {
  tab: BrowserTabState;
  /** Puts text into the open thread's draft. */
  insertText?: (text: string) => void;
  pageUrl?: string | null;
  onPageUrlChange: (requested: string, url: string | null | undefined) => void;
  attachScreenshot?: (file: File) => Promise<void>;
  onNavigate: (url: string) => void;
  onTitleChange: (expectedUrl: string, title: string) => void;
  onHistoryMove: (delta: -1 | 1) => void;
  active: boolean;
  leftOpen: boolean;
  rightExpanded: boolean;
  dragging: boolean;
}

export function BrowserPane({ tab, active, insertText, pageUrl, onPageUrlChange, attachScreenshot, onNavigate, onTitleChange, onHistoryMove, rightExpanded, leftOpen, dragging }: BrowserPaneProps) {
  const surface = useRef<HTMLTextAreaElement>(null);
  const handle = useRef<BrowserHandle | null>(null);
  const currentUrl = useRef(tab.url);
  currentUrl.current = tab.url;
  const sentUrl = useRef(tab.url);
  const committed = pageUrl === undefined ? tab.url : pageUrl;
  const editingAddress = useRef(false);
  const [address, setAddress] = useState(tab.url);
  const [capturing, setCapturing] = useState(false);
  const [picking, setPicking] = useState(false);
  const [ready, setReady] = useState(false);
  const reportPageUrl = useEffectEvent(onPageUrlChange);
  const [validation, setValidation] = useState("");
  const [failure, setFailure] = useState("");
  const [attempt, setAttempt] = useState(0);
  const reportTitle = useEffectEvent(onTitleChange);

  useLayoutEffect(() => {
    let mounted = true;
    sentUrl.current = currentUrl.current;
    try {
      handle.current = attachBrowser(surface.current!, tab.id, currentUrl.current, state => {
        if (!mounted) return;
        if (state.type === "pane.title" && state.requestedUrl === currentUrl.current) {
          reportTitle(state.requestedUrl, state.title);
          if (state.url !== undefined) reportPageUrl(state.requestedUrl, state.url ? normalizeExternalHttpUrl(state.url) : null);
        }
        if (state.type === "pane.ready") setReady(true);
        if (state.type === "pane.error") setFailure(state.message || t("ブラウザを開けませんでした"));
        if (state.type === "pane.closed") setFailure(reason => reason || t("ブラウザが終了しました"));
      });
    } catch (reason) {
      setFailure(String(reason));
    }
    return () => {
      mounted = false;
      reportPageUrl(currentUrl.current, undefined);
      handle.current?.close();
      handle.current = null;
    };
  }, [tab.id, attempt]);

  useLayoutEffect(() => {
    // setVisible also remeasures moves of the pane that do not change its size.
    handle.current?.setVisible(active && !dragging);
  }, [active, dragging, rightExpanded, leftOpen, attempt, tab.id]);

  useLayoutEffect(() => {
    editingAddress.current = false;
    setAddress(tab.url);
    setValidation("");
    if (tab.url !== sentUrl.current) {
      sentUrl.current = tab.url;
      handle.current?.navigate(tab.url);
    }
  }, [tab.url]);

  useLayoutEffect(() => {
    if (!editingAddress.current) setAddress(committed ?? "");
  }, [committed]);

  function reconnect() {
    setReady(false);
    setFailure("");
    setValidation("");
    setAddress(tab.url);
    setAttempt(value => value + 1);
  }
  function navigate(url: string) {
    editingAddress.current = false;
    setValidation("");
    setAddress(url);
    onNavigate(url);
    if (failure) reconnect();
    else if (url === tab.url) handle.current?.navigate(url);
  }
  function history(delta: -1 | 1) {
    onHistoryMove(delta);
    if (failure) reconnect();
  }

  async function capture() {
    const browser = handle.current;
    if (!browser || !attachScreenshot || capturing) return;
    setCapturing(true);
    try {
      await attachScreenshot(await browser.capture());
    } catch {
      showToast(t("ブラウザの画像を取得できませんでした"), "error");
    } finally { setCapturing(false); }
  }

  async function pick() {
    const browser = handle.current;
    if (!browser || !insertText) return;
    if (picking) { browser.cancelPick(); return; }
    setPicking(true);
    try {
      const picked = await browser.pickElement();
      if (!picked) return;
      insertText(formatPickedElement(picked.element));
      if (picked.image) await attachScreenshot?.(picked.image);
    } catch {
      showToast(t("要素を選択できませんでした"), "error");
    } finally { setPicking(false); }
  }

  useEffect(() => {
    if (!picking) return;
    const browser = handle.current;
    if (!active) { browser?.cancelPick(); return; }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      browser?.cancelPick();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picking, active]);

  const refreshLabel = failure ? t("再接続") : t("再読み込み");
  return (
    <section className={`browser-pane${failure ? " failed" : ""}`} aria-label={t("ブラウザ")}>
      <form className="browser-address" onSubmit={event => {
        event.preventDefault();
        const normalized = normalizeExternalHttpUrl(address);
        if (!normalized) {
          setValidation(t("この URL は開けません"));
          return;
        }
        navigate(normalized);
      }}>
        <button type="button" title={t("戻る")} aria-label={t("戻る")} disabled={tab.historyIndex <= 0}
          onClick={() => history(-1)}><BrowserActionIco kind="back" /></button>
        <button type="button" title={t("進む")} aria-label={t("進む")} disabled={tab.historyIndex >= tab.history.length - 1}
          onClick={() => history(1)}><BrowserActionIco kind="forward" /></button>
        <button type="button" title={refreshLabel} aria-label={refreshLabel}
          disabled={!failure && !committed}
          onClick={() => { if (failure) reconnect(); else if (committed) {
            editingAddress.current = false; setAddress(committed); setValidation(""); handle.current?.navigate(committed, tab.url);
          } }}>
          <BrowserActionIco kind="reload" />
        </button>
        <button type="button" title={t("ホーム")} aria-label={t("ホーム")}
          onClick={() => navigate(DEFAULT_BROWSER_URL)}><BrowserActionIco kind="home" /></button>
        <input type="text" inputMode="url" aria-label={t("ページのURL")} aria-invalid={Boolean(validation)}
          value={address} spellCheck={false} autoCapitalize="none" autoComplete="off"
          onChange={event => { editingAddress.current = true; setAddress(event.target.value); setValidation(""); }} />
        <button type="submit">{t("移動")}</button>
        <button type="button" title={t("URL をコピー")} aria-label={t("URL をコピー")}
          disabled={!committed} onClick={() => committed && copyTextWithToast(committed, t("URL をコピーしました"))}><BrowserActionIco kind="copy" /></button>
        {insertText && <button type="button" aria-label={t("URL を入力欄に挿入")} title={t("URL を入力欄に挿入")}
          disabled={!committed} onClick={() => committed && insertText(committed)}>↳</button>}
        {insertText && supportsElementPick() &&
          <button type="button" className={picking ? "on" : ""} aria-pressed={picking}
            title={picking ? t("要素の選択をやめる（Esc）") : t("要素を選んで入力欄に追加")} aria-label={t("要素を選んで入力欄に追加")}
            disabled={!active || !ready || !!failure} onClick={() => void pick()}>
            <BrowserActionIco kind="pick" />
          </button>}
        {attachScreenshot && supportsBrowserCapture() &&
          <button type="button" title={t("スクリーンショットを添付")} aria-label={t("スクリーンショットを添付")}
            disabled={!active || !ready || !!failure || capturing} onClick={() => void capture()}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
              <path d="M2 4.5h3L6.2 2.8h3.6L11 4.5h3v8.7H2z"/><circle cx="8" cy="8.6" r="2.5"/>
            </svg>
          </button>}
        <button type="button" title={t("既定ブラウザで開く")} aria-label={t("既定ブラウザで開く")}
          disabled={!committed} onClick={() => committed && openExternalUrl(committed)}><ExternalLinkIco size={14} /></button>
      </form>
      {(failure || validation) && <div className="browser-error">
        <span role="alert">{validation || failure}</span>
        {failure && <button type="button" onClick={reconnect}>{t("再接続")}</button>}
      </div>}
      {picking && <div className="browser-pick-hint" role="status">{t("ページ上の要素をクリックしてください。Esc で中止します。")}</div>}
      <textarea className="browser-surface" aria-label={t("ブラウザ入力面")} ref={surface}
        tabIndex={active && !failure ? 0 : -1} autoCorrect="off" autoCapitalize="none" spellCheck={false} />
    </section>
  );
}
