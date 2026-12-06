import { useSyncExternalStore } from "react";
import { toastController, type ToastController } from "./toast";
import { t } from "./i18n";

/**
 * Lightweight global toast notification for non-blocking feedback (e.g. failed
 * external/local link opens or safe-reveal notices for executable targets).
 */
export function ToastNotice({ controller = toastController }: { controller?: ToastController }) {
  const notice = useSyncExternalStore(
    controller.subscribe,
    controller.getCurrent,
    controller.getCurrent,
  );

  if (!notice) return null;

  return (
    <div
      className={`app-toast ${notice.tone === "error" ? "err" : "info"}`}
      role={notice.tone === "error" ? "alert" : "status"}
      aria-live={notice.tone === "error" ? "assertive" : "polite"}
    >
      <span className="app-toast-msg">{notice.message}</span>
      <button
        type="button"
        className="app-toast-close"
        aria-label={t("閉じる")}
        onClick={() => controller.dismiss(notice.id)}
      >
        ✕
      </button>
    </div>
  );
}
