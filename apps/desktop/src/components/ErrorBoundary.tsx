import { Component, type ErrorInfo, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";

interface Props {
  children: ReactNode;
  // Names the failing area in the log and in the copied details.
  area: string;
  // A change clears the error, e.g. after switching to another thread.
  resetKey?: unknown;
  variant?: "app" | "pane" | "row";
  // For dialogs: close instead of showing a fallback in their place.
  onError?: (error: Error) => void;
}

// Keeps one broken view (a malformed message, a pane) from blanking the window.
export class ErrorBoundary extends Component<Props, { error: Error | null; copied: boolean }> {
  state = { error: null as Error | null, copied: false };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)), copied: false };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    const line = JSON.stringify({ ts: new Date().toISOString(), ev: "ui.render_error", area: this.props.area, error: String(error), stack: info.componentStack?.slice(0, 2000) });
    void invoke("notify_log", { line }).catch(() => undefined);
    this.props.onError?.(error instanceof Error ? error : new Error(String(error)));
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    const { error, copied } = this.state;
    if (!error) return this.props.children;
    if (this.props.onError) return null;
    const variant = this.props.variant ?? "pane";
    if (variant === "row") return <div className="sys-line" role="alert">{t("この投稿を表示できません")}: {error.message}</div>;
    const details = `${this.props.area}\n${error.stack ?? error.message}`;
    return (
      <div className={`crash crash-${variant}`} role="alert">
        <h2>{t("表示中に問題が発生しました")}</h2>
        <p className="dim">{t("会話とファイルは保存されています。再表示しても直らない場合は、詳細をコピーして報告してください。")}</p>
        <pre className="crash-detail">{error.message}</pre>
        <div className="crash-actions">
          <button type="button" className="dash-btn" onClick={() => this.setState({ error: null })}>{t("再表示")}</button>
          {variant === "app" && <button type="button" className="dash-btn" onClick={() => location.reload()}>{t("再読み込み")}</button>}
          <button type="button" className="dash-btn" onClick={() => {
            void navigator.clipboard.writeText(details).then(() => this.setState({ copied: true })).catch(() => undefined);
          }}>{copied ? t("コピーしました") : t("詳細をコピー")}</button>
        </div>
      </div>
    );
  }
}
