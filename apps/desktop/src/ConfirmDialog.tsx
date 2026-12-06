import { useEffect, useId, useRef, useSyncExternalStore } from "react";
import { confirmController, type ConfirmController } from "./confirm-dialog";
import { t } from "./i18n";

/**
 * Global in-app confirmation modal driven by a Promise-based queue controller.
 * Mount once at the application root so it renders above Settings and modals.
 */
export function ConfirmDialog({ controller = confirmController }: { controller?: ConfirmController }) {
  const active = useSyncExternalStore(
    controller.subscribe,
    controller.getCurrent,
    controller.getCurrent,
  );

  const titleId = useId();
  const descId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevActiveIdRef = useRef<number | null>(null);
  const innerPointerDownRef = useRef(false);

  // Resolve any lingering promises as cancelled if the host unmounts.
  useEffect(() => {
    return () => {
      controller.cancelAll();
    };
  }, [controller]);

  // Manage accessible initial focus and restore trigger focus on close.
  useEffect(() => {
    const prevId = prevActiveIdRef.current;
    const nextId = active?.id ?? null;

    if (prevId === null && nextId !== null) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }

    if (active) {
      innerPointerDownRef.current = false;
      const target = active.danger ? cancelBtnRef.current : confirmBtnRef.current;
      target?.focus({ preventScroll: true });
    } else if (prevId !== null) {
      const toRestore = previousFocusRef.current;
      previousFocusRef.current = null;
      if (toRestore && toRestore.isConnected) {
        toRestore.focus({ preventScroll: true });
      }
    }

    prevActiveIdRef.current = nextId;
  }, [active]);

  // Capture Escape before lower-level panes (e.g. SettingsPane) and trap Tab focus.
  useEffect(() => {
    if (!active) return;
    const activeId = active.id;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        controller.resolveCurrent(false, activeId);
        return;
      }
      if (e.key === "Tab") {
        const cancelEl = cancelBtnRef.current;
        const confirmEl = confirmBtnRef.current;
        if (!cancelEl || !confirmEl) return;
        const current = document.activeElement;
        if (e.shiftKey) {
          if (current === cancelEl || current !== confirmEl) {
            e.preventDefault();
            confirmEl.focus();
          }
        } else if (current === confirmEl || current !== cancelEl) {
          e.preventDefault();
          cancelEl.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, controller]);

  if (!active) return null;

  const titleText = active.title ? t(active.title) : t("確認");
  const confirmText = active.confirmLabel ? t(active.confirmLabel) : t("OK");
  const cancelText = active.cancelLabel ? t(active.cancelLabel) : t("キャンセル");

  return (
    <div
      className="modal-bg confirm-bg"
      onMouseDown={(e) => {
        innerPointerDownRef.current = e.target !== e.currentTarget;
      }}
      onClick={(e) => {
        const startedInside = innerPointerDownRef.current;
        innerPointerDownRef.current = false;
        if (!startedInside && e.target === e.currentTarget) {
          controller.resolveCurrent(false, active.id);
        }
      }}
    >
      <div
        className={`modal confirm-modal${active.danger ? " danger" : ""}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        onClick={(e) => {
          innerPointerDownRef.current = false;
          e.stopPropagation();
        }}
      >
        <h3 id={titleId} className="confirm-title">{titleText}</h3>
        <p id={descId} className="confirm-message">{active.message}</p>
        <div className="modal-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="confirm-cancel"
            onClick={() => controller.resolveCurrent(false, active.id)}
          >
            {cancelText}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            className={active.danger ? "confirm-danger" : "primary"}
            onClick={() => controller.resolveCurrent(true, active.id)}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}
