import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { normalizePickedElement, type PickedElement } from "./element-context.ts";
import { observePaneState, openPane, postToHost, type HostMessage, type PaneHandle, type PaneState } from "aurqis-underlay-pane";

export interface BrowserHandle {
  navigate(url: string, requestedUrl?: string): void;
  capture(): Promise<File>;
  /** Resolves to null when the user cancels or the page goes away. */
  pickElement(): Promise<{ element: PickedElement; image: File | null } | null>;
  cancelPick(): void;
  close(): void;
  setVisible(visible: boolean): void;
}

interface PageTitleEvent {
  version: 1;
  type: "pane.title";
  session: number;
  navigation: number;
  title: string;
  url?: string | null;
}

type BrowserState = PaneState | (PageTitleEvent & { requestedUrl: string });

const overlays = [
  "dialog[open]", '[aria-modal="true"]', '[role="alertdialog"]', '[role="menu"]', ".modal-bg", ".ws-overlay",
  ".menu-overlay", ".menu", ".ctx-menu", ".settings-pane", ".mention-popup", ".attach-zoom",
].join(",");
let windowsDelivery = Promise.resolve();

export const supportsElementPick = () => Boolean(window.__AURQIS_WINDOWS_UNDERLAY__);
export const supportsBrowserCapture = () =>
  Boolean(window.__AURQIS_WINDOWS_UNDERLAY__ || window.webkit?.messageHandlers?.aurqisBrowserScreenshot);

function pngFile(base64: unknown, name: string): File {
  if (typeof base64 !== "string" || !base64.length || base64.length > 4 * Math.ceil(20 * 1024 * 1024 / 3)) {
    throw new Error("Invalid browser frame");
  }
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  return new File([bytes], `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.png`, { type: "image/png" });
}

export function attachBrowser(surface: HTMLTextAreaElement, tabId: string, url: string, receive: (state: BrowserState) => void): BrowserHandle {
  // HMR may recreate the module while the native host still has live sessions.
  const owner = window as Window & { __aurqisLastPaneSession?: number };
  let session = 0;
  const windows = Boolean(window.__AURQIS_WINDOWS_UNDERLAY__);
  let wanted = false;
  let closed = false;
  let failed = false;
  let nativeClosed = false;
  let shown = false;
  let subscribed = false;
  let address = url;
  let target = url;
  let navigation = 0;
  let pane: PaneHandle | undefined;
  let stop: UnlistenFn | undefined;
  let bounds: HostMessage | undefined;

  const observer = new MutationObserver(() => {
    if (shouldShow() !== shown) sync();
  });
  // A restored, initially hidden tab may not yet have measurable geometry.
  const sizeObserver = new ResizeObserver(() => sync());
  sizeObserver.observe(surface);

  function notify(state: PaneState | PageTitleEvent) {
    if (closed || nativeClosed || state.session !== session) return;
    if (state.type === "pane.title") {
      if (session && !failed && state.version === 1 && state.navigation === navigation && typeof state.title === "string") {
        receive({ ...state, requestedUrl: address });
      }
      return;
    }
    if (state.type === "pane.closed") {
      nativeClosed = true;
      stop?.();
      stop = undefined;
    }
    if (state.type !== "pane.ready") {
      failed = true;
      sync();
    }
    receive(state);
  }

  function deliver(message: HostMessage) {
    if (windows) {
      // Keep native show/hide and close ordered across different tab handles.
      windowsDelivery = windowsDelivery.then(() => invoke<void>("windows_underlay", { message })).catch(reason => {
        // A failed hide is also an error; never retry a failing hide recursively.
        if (!failed) notify({ type: "pane.error", session, message: String(reason) });
      });
    } else {
      postToHost(message);
    }
  }

  function shouldShow() {
    if (!wanted || failed || closed || document.hidden) return false;
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return !Array.from(document.querySelectorAll(overlays)).some(element => element.getClientRects().length);
  }

  function send(message: HostMessage) {
    if (nativeClosed) return;
    if (message.type === "pane.open" || message.type === "pane.resize") {
      const positive = Number(message.width) > 0 && Number(message.height) > 0;
      const visible = positive && shouldShow();
      if (positive) bounds = message;
      if (!bounds || (message.type === "pane.resize" && !visible && !shown)) return;
      shown = visible;
      if (message.type === "pane.open") {
        deliver({ ...bounds, visible, navigation, ...(windows ? { tabId } : {}) });
      } else {
        deliver({ ...bounds, type: "pane.resize", visible });
      }
    } else if (message.type === "pane.close") {
      if (bounds) deliver(message);
    } else if (message.type === "pane.navigate") {
      deliver({ ...message, navigation: ++navigation });
    } else if (!windows && shown) {
      deliver(message);
    }
  }

  function sync() {
    if (closed || nativeClosed || !subscribed) return;
    const visible = shouldShow();
    if (!visible && document.activeElement === surface) surface.blur();
    if (!pane) {
      if (visible) {
        try {
          // Allocate in actual native-open order, even when the initial tab was
          // hidden behind another pane or a dialog during session restoration.
          session = Math.max(Date.now() * 1024, (owner.__aurqisLastPaneSession ?? 0) + 1);
          owner.__aurqisLastPaneSession = session;
          if (!windows) {
            const stopState = observePaneState(session, notify);
            const titleChanged = (event: Event) => {
              const { detail } = event as CustomEvent<PageTitleEvent>;
              if (detail?.type === "pane.title") notify(detail);
            };
            window.addEventListener("pane.title", titleChanged);
            stop = () => {
              window.removeEventListener("pane.title", titleChanged);
              stopState();
            };
          }
          pane = openPane(surface, { session, url: target, send });
          sizeObserver.disconnect(); // The SDK now owns resize observation.
        } catch (reason) {
          notify({ type: "pane.error", session, message: String(reason) });
        }
      }
      return;
    }
    if (visible) pane.resize();
    if (bounds && visible !== shown) {
      shown = visible;
      deliver({ ...bounds, type: "pane.resize", visible });
    }
  }

  function setVisible(visible: boolean) {
    if (closed) return;
    if (wanted !== visible) {
      wanted = visible;
      observer.disconnect();
      if (wanted) observer.observe(document.body, {
        childList: true, subtree: true, attributes: true, attributeFilter: ["open", "hidden", "class", "role", "style"],
      });
    }
    sync();
  }

  function close() {
    if (closed) return;
    closed = true;
    observer.disconnect();
    sizeObserver.disconnect();
    document.removeEventListener("visibilitychange", sync);
    window.removeEventListener("pagehide", close);
    stop?.();
    pane?.close();
  }

  document.addEventListener("visibilitychange", sync);
  window.addEventListener("pagehide", close);
  try {
    if (windows) {
      // Subscribe before open so an immediate native failure cannot be lost.
      void listen<PaneState | PageTitleEvent>("windows-underlay-state", ({ payload }) => {
        if (payload.version === 1) notify(payload);
      }).then(unlisten => {
        if (closed) { unlisten(); return; }
        stop = unlisten;
        subscribed = true;
        sync();
      }).catch(reason => notify({ type: "pane.error", session, message: String(reason) }));
    } else {
      subscribed = true;
    }
  } catch (error) {
    close();
    throw error;
  }
  return {
    close, setVisible,
    async capture() {
      const bridge = window.webkit?.messageHandlers?.aurqisBrowserScreenshot;
      if (closed || failed || !shown || !session || !(windows || bridge)) throw new Error("Browser capture unavailable");
      const before = navigation;
      const base64 = windows ? await invoke<string>("browser_capture", { session })
        : await bridge!.postMessage({ session, document: window.__underlayDocument });
      if (closed || failed || nativeClosed || !shown || navigation !== before) throw new Error("Browser page changed");
      return pngFile(base64, "browser");
    },
    async pickElement() {
      if (closed || failed || !shown || !session || !windows) throw new Error("Element picker unavailable");
      const picked = await invoke<{ element: unknown; image: unknown } | null>("browser_pick_element", { session });
      const element = normalizePickedElement(picked?.element);
      if (closed || !element) return null;
      return { element, image: picked?.image ? pngFile(picked.image, "element") : null };
    },
    cancelPick() {
      // The pane may already be gone; then nothing is left to cancel.
      if (windows && session && !nativeClosed) void invoke("browser_cancel_pick", { session }).catch(() => {});
    },
    navigate(nextUrl, requestedUrl = nextUrl) {
      address = requestedUrl;
      target = nextUrl;
      if (!closed && !failed) pane?.navigate(nextUrl);
    },
  };
}
