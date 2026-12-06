import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";
import { confirm } from "../confirm-dialog";
import { selectMcpUrls } from "../mcp-tools";

export interface McpServerStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  token: string;
  addresses: string[];
  lastError?: string | null;
  bridgeReady?: boolean;
}

export function McpSettings() {
  const [status, setStatus] = useState<McpServerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [configScope, setConfigScope] = useState<"auto" | "tailscale" | "local">("auto");
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const refresh = async () => {
    setErr(null);
    try {
      const next = await invoke<McpServerStatus>("mcp_server_status");
      if (mountedRef.current) setStatus(next);
    } catch (e) {
      if (mountedRef.current) setErr(String(e));
    }
  };
  useEffect(() => { void refresh(); }, []);

  const apply = async (fn: () => Promise<McpServerStatus>) => {
    setBusy(true);
    setErr(null);
    try {
      const next = await fn();
      if (mountedRef.current) setStatus(next);
    } catch (e) {
      if (mountedRef.current) setErr(String(e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRegenerateToken = async () => {
    const ok = await confirm({
      title: t("アクセストークンを再生成"),
      message: t("アクセストークンを再生成しますか？\n現在のトークンは即座に無効になり、接続済みの MCP クライアントの再設定が必要になります。"),
      confirmLabel: t("再生成する"),
      cancelLabel: t("キャンセル"),
      danger: true,
    });
    if (!ok || !mountedRef.current) return;
    await apply(() => invoke<McpServerStatus>("mcp_server_regenerate_token"));
  };

  const copyValue = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopiedKey(null);
      }, 1800);
    } catch (e) {
      if (mountedRef.current) setErr(String(e));
    }
  };

  const { primaryUrl, tailscaleUrls, localUrls, usingTailscale } = selectMcpUrls(status?.addresses ?? []);
  const hasBothScopes = tailscaleUrls.length > 0 && localUrls.length > 0;
  const activeScope: "tailscale" | "local" =
    configScope === "tailscale" && tailscaleUrls.length > 0
      ? "tailscale"
      : configScope === "local" && localUrls.length > 0
        ? "local"
        : usingTailscale
          ? "tailscale"
          : "local";
  const selectedBaseUrl =
    activeScope === "tailscale"
      ? (tailscaleUrls[0] ?? primaryUrl)
      : (localUrls[0] ?? primaryUrl);

  const buildConfigJson = (tokenValue: string) =>
    status && selectedBaseUrl
      ? JSON.stringify(
          {
            mcpServers: {
              aurqis: {
                url: `${selectedBaseUrl}/mcp`,
                headers: { Authorization: `Bearer ${tokenValue}` },
              },
            },
          },
          null,
          2,
        )
      : "";

  const configExample = buildConfigJson(status?.token ?? "");
  const configPreview = buildConfigJson(showToken ? (status?.token ?? "") : "••••••••");
  const shownError = err ?? (status?.lastError ? `${t("起動エラー：")}${status.lastError}` : null);

  return (
    <div className="mcp-settings">
      <p className="mcp-lead">
        {t("MCP（Model Context Protocol）サーバーをこのアプリに内蔵します。外部の MCP クライアント（muse など）が、プロジェクト・スレッド・アダプター・エージェントの取得や、スレッドへの投稿、モデル設定を行えます。")}
      </p>

      {shownError && <div className="gh-notice err">{shownError}</div>}
      {!status && !err && <p className="dim small">{t("読み込み中…")}</p>}

      {status && (
        <>
          <section className="remote-card mcp-card">
            <div className="remote-card-head">
              <div className="remote-card-title-group">
                <strong>{t("サーバー")}</strong>
                <span className={`remote-pill mcp-status-pill ${status.running ? "ok" : ""}`}>
                  <span className={`remote-status-dot ${status.running ? "online" : "offline"}`} />
                  {status.running ? t("起動中") : t("停止中")}
                </span>
                <span className="remote-pill mcp-mono">:{status.port}</span>
              </div>
              <div className="mcp-head-acts">
                {status.enabled ? (
                  <button
                    type="button"
                    className="mini"
                    disabled={busy}
                    onClick={() => void apply(() => invoke<McpServerStatus>("mcp_server_set_enabled", { enabled: false }))}
                  >
                    {t("無効にする")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="mini on"
                    disabled={busy}
                    onClick={() => void apply(() => invoke<McpServerStatus>("mcp_server_set_enabled", { enabled: true }))}
                  >
                    {t("有効にする")}
                  </button>
                )}
                <button
                  type="button"
                  className="mini"
                  disabled={busy}
                  onClick={() => void refresh()}
                >
                  ↻ {t("状態を更新")}
                </button>
              </div>
            </div>

            {tailscaleUrls.length > 0 || localUrls.length > 0 ? (
              <div className="remote-subpanel mcp-endpoints-panel">
                <div className="mcp-subhead dim small">{t("接続先")}</div>
                <div className="mcp-endpoint-list">
                  {tailscaleUrls.map((a) => {
                    const full = `${a}/mcp`;
                    const key = `url:${full}`;
                    return (
                      <div key={full} className="mcp-endpoint-row">
                        <span className="mcp-scope-tag tailscale">{t("Tailscale")}</span>
                        <code className="mcp-endpoint-url mcp-mono">{full}</code>
                        <button
                          type="button"
                          className="mini"
                          onClick={() => void copyValue(key, full)}
                        >
                          {copiedKey === key ? t("コピーしました") : t("コピー")}
                        </button>
                      </div>
                    );
                  })}
                  {localUrls.map((a) => {
                    const full = `${a}/mcp`;
                    const key = `url:${full}`;
                    return (
                      <div key={full} className="mcp-endpoint-row">
                        <span className="mcp-scope-tag">{t("ローカル (localhost)")}</span>
                        <code className="mcp-endpoint-url mcp-mono">{full}</code>
                        <button
                          type="button"
                          className="mini"
                          onClick={() => void copyValue(key, full)}
                        >
                          {copiedKey === key ? t("コピーしました") : t("コピー")}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              !status.running && (
                <p className="mcp-desc dim small">
                  {t("サーバーは停止しています。「有効にする」を押すと待ち受けを開始します。")}
                </p>
              )
            )}

            <p className="mcp-note dim small">
              {t("待ち受けはこの端末の localhost と Tailscale のアドレスのみです。すべてのリクエストに下のトークンが必要です。呼び出しは通知ログ（notify-log.jsonl）に記録されます。")}
            </p>
          </section>

          <section className="remote-card mcp-card">
            <div className="remote-card-head">
              <div className="remote-card-title-group">
                <strong>{t("アクセストークン")}</strong>
                <span className="remote-pill mcp-mono">Bearer</span>
              </div>
              <div className="mcp-head-acts">
                <button
                  type="button"
                  className="mini danger-text"
                  disabled={busy}
                  onClick={() => void handleRegenerateToken()}
                >
                  {t("再生成")}
                </button>
              </div>
            </div>
            <p className="mcp-desc dim small">
              {t("このトークンを知っているクライアントは、上記の操作をすべて行えます。漏れた場合は再生成してください（再生成すると旧トークンは即座に無効になります）。")}
            </p>
            <div className="mcp-token-row">
              <input
                type={showToken ? "text" : "password"}
                className="mcp-token-input mcp-mono"
                readOnly
                value={status.token}
                aria-label={t("アクセストークン")}
                onFocus={(e) => e.target.select()}
              />
              <button
                type="button"
                className="mini"
                onClick={() => setShowToken((v) => !v)}
              >
                {showToken ? t("隠す") : t("表示する")}
              </button>
              <button
                type="button"
                className="mini on"
                onClick={() => void copyValue("token", status.token)}
              >
                {copiedKey === "token" ? t("コピーしました") : t("コピー")}
              </button>
            </div>
          </section>

          {configExample && (
            <section className="remote-card mcp-card">
              <div className="remote-card-head">
                <div className="remote-card-title-group">
                  <strong>{t("MCP クライアント設定の例")}</strong>
                  <span className="remote-pill">
                    {activeScope === "tailscale" ? t("Tailscale 向け") : t("ローカル向け")}
                  </span>
                </div>
                <div className="mcp-head-acts">
                  {hasBothScopes && (
                    <div className="mcp-seg" role="group" aria-label={t("接続先")}>
                      <button
                        type="button"
                        className={`mini ${activeScope === "tailscale" ? "on" : ""}`}
                        onClick={() => setConfigScope("tailscale")}
                      >
                        {t("Tailscale")}
                      </button>
                      <button
                        type="button"
                        className={`mini ${activeScope === "local" ? "on" : ""}`}
                        onClick={() => setConfigScope("local")}
                      >
                        localhost
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    className="mini on"
                    onClick={() => void copyValue("config", configExample)}
                  >
                    {copiedKey === "config" ? t("コピーしました") : t("設定例をコピー")}
                  </button>
                </div>
              </div>
              <pre className="mcp-code mcp-mono">{configPreview}</pre>
              {!showToken && (
                <p className="mcp-desc dim small">
                  {t("トークンは画面上では伏せて表示しています。コピー時は実際のトークンが含まれます。")}
                </p>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
