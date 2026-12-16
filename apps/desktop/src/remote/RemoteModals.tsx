import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { QrCode } from "./QrCode";
import {
  type DiscoveredPeer,
  type ParsedPairInput,
  type PeerAgent,
  type PeerChat,
  type PeerClientPairResult,
  type PeerDiscoverResult,
  type PeerHostConfig,
  type PeerHostInfo,
  type PeerHostPairInfo,
  type PeerHostStatus,
  type RemotePeerConfig,
  type RemotePeerRuntime,
  type TailnetInfo,
  type TailscaleServeStatus,
  peerStatusLabel,
} from "./types";
import {
  THREAD_AGENT_ROLES,
  normalizeParticipantRoles,
  parseThreadAgentRole,
  type ThreadAgentRole,
} from "../thread-roles";

function formatCountdown(expiresAt: number, now: number, isEn: boolean): string {
  const remSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (remSec <= 0) return isEn ? "Expired" : "期限切れ";
  const m = Math.floor(remSec / 60);
  const s = remSec % 60;
  const pad = String(s).padStart(2, "0");
  return isEn ? `${m}:${pad} left` : `残り ${m}:${pad}`;
}

export function AddRemotePeerModal({
  deviceName,
  defaultPort = 18420,
  existingPeers = [],
  remoteStates = {},
  onAdded,
  onClose,
  t,
}: {
  deviceName: string;
  defaultPort?: number;
  existingPeers?: RemotePeerConfig[];
  remoteStates?: Record<string, RemotePeerRuntime>;
  onAdded: (peer: RemotePeerConfig, host: PeerHostInfo) => void;
  onClose: () => void;
  t: (s: string) => string;
}) {
  const [pairString, setPairString] = useState("");
  const [url, setUrl] = useState("");
  const [code, setCode] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [autoPairingIp, setAutoPairingIp] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [discover, setDiscover] = useState<PeerDiscoverResult | null>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);

  const runDiscover = async () => {
    setScanning(true);
    try {
      const res = await invoke<PeerDiscoverResult>("peer_discover_tailnet", { port: defaultPort });
      setDiscover(res);
    } catch (err) {
      setDiscover({
        tailscaleAvailable: false,
        error: String(err),
        peers: [],
        scannedCount: 0,
      });
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    void runDiscover();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isAlreadyAdded = (cand: DiscoveredPeer): boolean => {
    if (existingPeers.some((p) => p.url === cand.url)) return true;
    if (cand.hostId) {
      for (const p of existingPeers) {
        if (remoteStates[p.id]?.hostInfo?.id === cand.hostId) return true;
      }
    }
    return false;
  };

  const parseRaw = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const parsed = await invoke<ParsedPairInput>("peer_parse_pair_input", { raw: trimmed });
      if (parsed.url) setUrl(parsed.url);
      if (parsed.code) setCode(parsed.code);
      if (parsed.name && !label.trim()) setLabel(parsed.name);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };

  const selectDiscoveredForCode = (cand: DiscoveredPeer) => {
    setUrl(cand.url);
    setLabel(cand.hostName);
    setError(null);
    window.setTimeout(() => codeInputRef.current?.focus(), 0);
  };

  const autoPairDiscovered = async (cand: DiscoveredPeer) => {
    if (busy) return;
    setBusy(true);
    setAutoPairingIp(cand.ipv4);
    setError(null);
    try {
      const peerId = `peer-${Math.random().toString(36).slice(2, 10)}`;
      const res = await invoke<PeerClientPairResult>("peer_client_auto_pair", {
        peerId,
        url: cand.url,
        ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
      });
      const finalLabel = res.host?.name || cand.hostName || cand.ipv4;
      onAdded(
        {
          id: peerId,
          label: finalLabel,
          url: res.url,
          enabled: true,
        },
        res.host,
      );
      onClose();
    } catch (err) {
      setError(String(err));
      // Fall back to pre-filling the URL so the user can enter a 6-digit code right away.
      setUrl(cand.url);
      setLabel(cand.hostName);
    } finally {
      setBusy(false);
      setAutoPairingIp(null);
    }
  };

  const submit = async () => {
    const targetUrl = url.trim() || pairString.trim();
    const targetCode = code.trim();
    if (!targetUrl || !targetCode || busy) return;
    setBusy(true);
    setError(null);
    try {
      const peerId = `peer-${Math.random().toString(36).slice(2, 10)}`;
      const res = await invoke<PeerClientPairResult>("peer_client_pair", {
        peerId,
        url: targetUrl,
        code: targetCode,
        ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
      });
      const finalLabel = label.trim() || res.host?.name || targetUrl;
      onAdded(
        {
          id: peerId,
          label: finalLabel,
          url: res.url,
          enabled: true,
        },
        res.host,
      );
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-bg" onClick={() => !busy && onClose()}>
      <div className="modal modal-remote" onClick={(e) => e.stopPropagation()}>
        <h3>{t("リモートマシンを追加")}</h3>

        <div className="remote-discover-box">
          <div className="remote-discover-head">
            <span className="small"><strong>{t("Tailnet 内の AURQIS マシン")}</strong></span>
            <button
              type="button"
              className="mini"
              disabled={scanning || busy}
              onClick={() => void runDiscover()}
            >
              {scanning ? t("スキャン中…") : `↻ ${t("再スキャン")}`}
            </button>
          </div>
          {scanning && !discover && (
            <div className="dim small remote-discover-empty">{t("Tailnet 内のオンライン端末をスキャンしています…")}</div>
          )}
          {discover && !discover.tailscaleAvailable && (
            <div className="dim small remote-discover-empty">
              {discover.error || t("Tailscale が検出できませんでした。下のフォームから手動で接続できます。")}
            </div>
          )}
          {discover && discover.tailscaleAvailable && discover.peers.length === 0 && (
            <div className="dim small remote-discover-empty">
              {t("リモート共有が有効な AURQIS マシンは見つかりませんでした")}
              {discover.scannedCount > 0 ? `（${discover.scannedCount}${t("台を確認")}）` : ""}
            </div>
          )}
          {discover && discover.peers.length > 0 && (
            <div className="remote-discover-list">
              {discover.peers.map((cand) => {
                const added = isAlreadyAdded(cand);
                const canAuto = cand.autoPairSameUser && cand.sameUser;
                const isThisAuto = autoPairingIp === cand.ipv4;
                return (
                  <div key={`${cand.ipv4}:${cand.port}`} className="remote-discover-row">
                    <div className="remote-discover-main">
                      <div className="remote-discover-top">
                        <span className="remote-status-dot online" />
                        <strong className="remote-discover-name">{cand.hostName}</strong>
                        {cand.os && <span className="remote-discover-os">{cand.os}</span>}
                        {canAuto && <span className="remote-discover-tag ok">{t("自動接続可")}</span>}
                        {!canAuto && cand.pairingCodeActive && (
                          <span className="remote-discover-tag">{t("コード受付中")}</span>
                        )}
                      </div>
                      <div className="dim small mono" title={cand.dnsName ?? undefined}>
                        {cand.ipv4}:{cand.port}
                        {cand.dnsName ? ` · ${cand.dnsName}` : ""}
                      </div>
                    </div>
                    <div className="remote-discover-acts">
                      {added ? (
                        <span className="dim small">{t("追加済み")}</span>
                      ) : canAuto ? (
                        <button
                          type="button"
                          className="mini on"
                          disabled={busy}
                          onClick={() => void autoPairDiscovered(cand)}
                        >
                          {isThisAuto ? t("接続中…") : t("ワンクリック接続")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="mini"
                          disabled={busy}
                          onClick={() => selectDiscoveredForCode(cand)}
                        >
                          {t("選択してコード入力")}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <p className="dim small" style={{ marginTop: 4 }}>
          {t("手動で追加する場合は、接続先マシンの設定 ＞ 共有とリモート で発行した接続文字列または URL と 6 桁コードを入力してください。")}
        </p>
        <p className="dim small">
          {t("SSH でだけ届くマシンには、接続先 URL に ssh://ユーザー名@ホスト名 と入力します。接続先でも AURQIS を起動して共有を有効にし、SSH 鍵でのサインインを済ませておいてください。画面のないサーバーでは aurqis2 serve で起動すると、接続コードが表示されます。")}
        </p>

        <label>{t("接続文字列を貼り付け（自動入力）")}</label>
        <input
          value={pairString}
          disabled={busy}
          placeholder="aurqis://100.x.y.z:18420?code=123456&name=mac-mini"
          onChange={(e) => {
            const v = e.target.value;
            setPairString(v);
            if (v.includes("://") || v.includes("code=")) {
              void parseRaw(v);
            }
          }}
          onBlur={() => {
            if (pairString.trim() && (!url.trim() || !code.trim())) {
              void parseRaw(pairString);
            }
          }}
        />

        <label>{t("接続先 URL")}</label>
        <input
          value={url}
          disabled={busy}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="ws://100.x.y.z:18420/ws / ssh://user@host"
        />

        <label>{t("6桁の接続コード")}</label>
        <input
          ref={codeInputRef}
          value={code}
          disabled={busy}
          inputMode="numeric"
          maxLength={12}
          onChange={(e) => setCode(e.target.value)}
          placeholder="123456"
        />

        <label>{t("表示名（任意）")}</label>
        <input
          value={label}
          disabled={busy}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={t("空欄の場合はホスト名を使用")}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy && (url.trim() || pairString.trim()) && code.trim()) {
              void submit();
            }
          }}
        />

        {error && <div className="gh-notice err">{error}</div>}

        <div className="modal-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t("キャンセル")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !(url.trim() || pairString.trim()) || !code.trim()}
            onClick={() => void submit()}
          >
            {busy ? t("ペアリング中…") : t("ペアリングして追加")}
          </button>
        </div>
      </div>
    </div>
  );
}

export { AddRemoteProjectModal, RemoteProjectMemoryModal } from "./RemoteProjectModals";

export function RenameRemoteModal({
  title, initialValue, placeholder, disabled = false, onSave, onClose, t,
}: {
  title: string;
  initialValue: string;
  placeholder: string;
  disabled?: boolean;
  onSave: (value: string) => void | Promise<unknown>;
  onClose: () => void;
  t: (s: string) => string;
}) {
  const [value, setValue] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const save = async () => {
    if (lock.current || disabled || !value.trim()) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try { await onSave(value.trim()); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { lock.current = false; setBusy(false); }
  };
  return (
    <div className="modal-bg" onClick={() => { if (!busy) onClose(); }}>
      <div className="modal" role="dialog" aria-label={title} aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <h3>{title}</h3>
        <input value={value} disabled={busy || disabled} onChange={(e) => setValue(e.target.value)} placeholder={placeholder} autoFocus
          onKeyDown={(e) => { if (e.key === "Enter") void save(); }} />
        {disabled && <p role="status">{t("リモートマシンがオフラインです")}</p>}
        {error && <p role="alert" className="gh-notice err">{error}</p>}
        <div className="modal-actions">
          <button type="button" disabled={busy} onClick={onClose}>{t("キャンセル")}</button>
          <button type="button" className="primary" disabled={!value.trim() || busy || disabled} onClick={() => void save()}>{t("保存")}</button>
        </div>
      </div>
    </div>
  );
}

export function RemoteParticipantsModal({
  chat,
  agents,
  agentColors,
  onSave,
  onClose,
  t,
}: {
  chat: PeerChat;
  agents: PeerAgent[];
  agentColors: Record<string, string>;
  onSave: (participants: string[], participantRoles?: Record<string, ThreadAgentRole>) => void;
  onClose: () => void;
  t: (s: string) => string;
}) {
  const [picked, setPicked] = useState<string[]>(() =>
    chat.participants.length > 0
      ? chat.participants
      : agents.filter((a) => !a.off && !a.solo).map((a) => a.id),
  );
  const [roles, setRoles] = useState<Record<string, ThreadAgentRole>>(() =>
    normalizeParticipantRoles(chat.participantRoles),
  );

  const soloPicked = picked.find((id) => agents.find((a) => a.id === id)?.solo);

  const toggle = (agent: PeerAgent) => {
    setPicked((prev) => {
      if (prev.includes(agent.id)) return prev.filter((x) => x !== agent.id);
      if (agent.solo) return [agent.id];
      return [...prev.filter((id) => !agents.find((a) => a.id === id)?.solo), agent.id];
    });
  };

  const setRoleFor = (id: string, role: ThreadAgentRole | "") => {
    setRoles((prev) => {
      const next = { ...prev };
      if (role) next[id] = role;
      else delete next[id];
      return next;
    });
  };

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>{t("参加エージェント")}</h3>
        <p className="dim small">
          {t("このリモートスレッドに参加するエージェントを選んでください。")}
        </p>
        {picked.length >= 2 && (
          <p className="dim small">
            {t("複数エージェントスレッドでは各エージェントの Role（Conductor / Executor / Reviewer）を設定できます。全員の Role が決定するまで開発作業には着手しません。Conductor は他のエージェントの Role を設定できます。")}
          </p>
        )}
        {agents.map((a) => {
          const disabled =
            a.off || (soloPicked ? a.id !== soloPicked : a.solo && picked.length > 0);
          const checked = picked.includes(a.id);
          return (
            <div key={a.id} className="setting-row participant-pick-row">
              <label className="participant-pick-label">
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={checked}
                  onChange={() => toggle(a)}
                />
                <span
                  className="thread-dot"
                  style={{ background: agentColors[a.id] ?? "#666" }}
                />
                <span>{a.name}</span> <span className="dim small">@{a.id}</span>
                {a.solo && <span className="dim small">（{t("単独利用のみ")}）</span>}
                {a.off && <span className="dim small">（OFF）</span>}
              </label>
              {picked.length >= 2 && checked && (
                <select
                  className={`role-pick-select${roles[a.id] ? "" : " unset"}`}
                  aria-label={`${a.name} Role`}
                  value={roles[a.id] ?? ""}
                  onChange={(e) => setRoleFor(a.id, parseThreadAgentRole(e.target.value) ?? "")}
                >
                  <option value="">{t("Role未決定")}</option>
                  {THREAD_AGENT_ROLES.map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              )}
            </div>
          );
        })}
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t("キャンセル")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={picked.length === 0}
            onClick={() => {
              onSave(picked, picked.length >= 2 ? normalizeParticipantRoles(roles, picked) : {});
              onClose();
            }}
          >
            {t("保存")}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface RemoteSettingsSectionProps {
  peerHostConfig: PeerHostConfig | undefined;
  hostStatus: PeerHostStatus | null;
  hostError: string | null;
  tailnetInfo: TailnetInfo | null;
  tailscaleServe: TailscaleServeStatus | null;
  tailscaleServeError: string | null;
  defaultMobileWebUrl?: string;
  remotePeers: RemotePeerConfig[];
  remoteStates: Record<string, RemotePeerRuntime>;
  isEn: boolean;
  onRefreshTailnet: () => void;
  onRefreshTailscaleServe: () => Promise<void> | void;
  onEnableTailscaleServe: (port?: number) => Promise<void>;
  onDisableTailscaleServe: () => Promise<void>;
  onToggleHostEnabled: (enabled: boolean, bindMode: "tailnet" | "all" | "loopback", port: number) => Promise<void>;
  onToggleHostAutoPair: (enabled: boolean) => Promise<void>;
  onUpdateHostConfig: (patch: Partial<PeerHostConfig>) => void;
  onApplyHostRestart: (bindMode: "tailnet" | "all" | "loopback", port: number) => Promise<void>;
  onCreatePairCode: () => Promise<PeerHostPairInfo | null>;
  onDisconnectHostDevice: (deviceId: string) => Promise<void>;
  onRevokeHostDevice: (deviceId: string) => Promise<void>;
  onAddPeer: () => void;
  onTogglePeerEnabled: (peerId: string, enabled: boolean) => void;
  onReconnectPeer: (peerId: string) => void;
  onRenamePeer: (peerId: string, currentLabel: string) => void;
  onRemovePeer: (peerId: string) => void;
  t: (s: string) => string;
}

export function RemoteSettingsSection({
  peerHostConfig,
  hostStatus,
  hostError,
  tailnetInfo,
  tailscaleServe,
  tailscaleServeError,
  defaultMobileWebUrl = "",
  remotePeers,
  remoteStates,
  isEn,
  onRefreshTailnet,
  onRefreshTailscaleServe,
  onEnableTailscaleServe,
  onDisableTailscaleServe,
  onToggleHostEnabled,
  onToggleHostAutoPair,
  onUpdateHostConfig,
  onApplyHostRestart,
  onCreatePairCode,
  onDisconnectHostDevice,
  onRevokeHostDevice,
  onAddPeer,
  onTogglePeerEnabled,
  onReconnectPeer,
  onRenamePeer,
  onRemovePeer,
  t,
}: RemoteSettingsSectionProps) {
  const bindMode = peerHostConfig?.bindMode ?? "tailnet";
  const [portInput, setPortInput] = useState(String(peerHostConfig?.port ?? 18420));
  const [hostBusy, setHostBusy] = useState(false);
  const [pairBusy, setPairBusy] = useState(false);
  const [serveBusy, setServeBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"uri" | "mobileLink" | "wsUrl" | "code" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [removeArm, setRemoveArm] = useState<string | null>(null);

  useEffect(() => {
    setPortInput(String(peerHostConfig?.port ?? 18420));
  }, [peerHostConfig?.port]);

  const activePair = hostStatus?.pairInfo ?? null;
  useEffect(() => {
    if (!activePair) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activePair?.code, activePair?.expiresAt]);

  const parsedPort = (() => {
    const n = Number.parseInt(portInput, 10);
    return Number.isFinite(n) && n >= 1024 && n <= 65535 ? n : 18420;
  })();

  const running = Boolean(hostStatus?.running);
  const hostEnabled = Boolean(peerHostConfig?.enabled);
  const configDirtyWhileRunning =
    running &&
    (hostStatus?.bindMode !== bindMode || (hostStatus?.port ?? 18420) !== parsedPort);

  const copyValue = async (key: "uri" | "mobileLink" | "wsUrl" | "code", value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      /* clipboard unavailable */
    }
  };

  const serveErrorMsg = tailscaleServeError ?? tailscaleServe?.error ?? null;
  const cleanMobileUrl = ((peerHostConfig?.mobileWebUrl ?? "").trim() || defaultMobileWebUrl.trim())
    .split("#")[0]
    .replace(/\/+$/, "");
  const fallbackWsUrl =
    activePair?.wsUrl ??
    (tailnetInfo?.recommendedHost
      ? `ws://${tailnetInfo.recommendedHost}:${hostStatus?.port ?? parsedPort}/ws`
      : hostStatus?.bindAddr
        ? `ws://${hostStatus.bindAddr}:${hostStatus?.port ?? parsedPort}/ws`
        : undefined);
  const activeWssUrl =
    tailscaleServe === null
      ? (activePair?.wssUrl ?? null)
      : tailscaleServe.active
        ? (tailscaleServe.wssUrl || activePair?.wssUrl || null)
        : null;
  const targetWsUrl = activePair ? (activeWssUrl || fallbackWsUrl || "") : "";
  const pairHostName = activePair?.hostName || hostStatus?.hostName || tailnetInfo?.hostName || "";
  const mobilePairLink =
    activePair && targetWsUrl && cleanMobileUrl
      ? `${cleanMobileUrl}/#u=${encodeURIComponent(targetWsUrl)}&c=${encodeURIComponent(activePair.code)}&n=${encodeURIComponent(pairHostName)}`
      : null;

  const endpointWsUrl = targetWsUrl || (running ? (activeWssUrl || fallbackWsUrl || "") : "");

  return (
    <div className="remote-settings">
      <div className="remote-card">
        <div className="remote-card-head">
          <strong>{t("このマシンの共有・モバイルペアリング")}</strong>
          <div className="remote-head-pills">
            <span className={`remote-pill ${running ? "ok" : "off"}`}>
              {running
                ? `${t("待ち受け中")}: ${hostStatus?.bindAddr ?? ""}:${hostStatus?.port ?? parsedPort}`
                : t("停止中")}
            </span>
            <span
              className={`remote-pill remote-tailnet-pill ${tailnetInfo?.tailscaleRunning ? "ok" : "off"}`}
              title={tailnetInfo?.dnsName ?? tailnetInfo?.ipv4 ?? undefined}
            >
              {tailnetInfo ? (
                <>
                  <span
                    className={`remote-status-dot ${tailnetInfo.tailscaleRunning ? "online" : "offline"}`}
                  />
                  <span>
                    Tailnet:{" "}
                    {tailnetInfo.tailscaleRunning
                      ? (tailnetInfo.ipv4 ?? tailnetInfo.hostName)
                      : t("未検出")}
                  </span>
                </>
              ) : (
                <span>Tailnet: {t("読み込み中…")}</span>
              )}
            </span>
            <button
              type="button"
              className="mini"
              title={t("再検出")}
              aria-label={t("再検出")}
              onClick={onRefreshTailnet}
            >
              ↻
            </button>
          </div>
        </div>

        <div className="pref-row" style={{ marginTop: 0 }}>
          <span className="dim small">{t("リモート共有")}</span>
          <select
            value={hostEnabled ? "on" : "off"}
            disabled={hostBusy}
            onChange={(e) => {
              const on = e.target.value === "on";
              setHostBusy(true);
              void onToggleHostEnabled(on, bindMode, parsedPort).finally(() =>
                setHostBusy(false),
              );
            }}
          >
            <option value="off">{t("無効")}</option>
            <option value="on">{t("有効")}</option>
          </select>
        </div>

        <div className="remote-subpanel">
          <div className="remote-card-head">
            <strong className="small">{t("モバイル直結（Tailscale Serve / HTTPS）")}</strong>
            <div className="remote-serve-head-acts">
              <span className={`remote-pill ${tailscaleServe?.active ? "ok" : "off"}`}>
                {!tailscaleServe
                  ? t("読み込み中…")
                  : !tailscaleServe.available
                    ? t("Tailscale CLI が見つかりません")
                    : tailscaleServe.active
                      ? `${t("有効")}: ${tailscaleServe.wssUrl ?? tailscaleServe.httpsUrl ?? ""}`
                      : t("停止中")}
              </span>
              <button
                type="button"
                className="mini"
                disabled={serveBusy}
                title={t("再検出")}
                onClick={() => {
                  setServeBusy(true);
                  void Promise.resolve(onRefreshTailscaleServe()).finally(() => setServeBusy(false));
                }}
              >
                ↻ {t("更新")}
              </button>
            </div>
          </div>

          <div className="pref-row" style={{ marginTop: 0 }}>
            <span className="dim small">{t("HTTPS 公開")}</span>
            {tailscaleServe?.active ? (
              <button
                type="button"
                disabled={serveBusy}
                onClick={() => {
                  setServeBusy(true);
                  void onDisableTailscaleServe().finally(() => setServeBusy(false));
                }}
              >
                {serveBusy ? t("停止中…") : t("HTTPS 公開を停止")}
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={serveBusy || (tailscaleServe !== null && !tailscaleServe.available)}
                onClick={() => {
                  setServeBusy(true);
                  void onEnableTailscaleServe(parsedPort).finally(() => setServeBusy(false));
                }}
              >
                {serveBusy ? t("有効化中…") : t("HTTPS 公開を有効化")}
              </button>
            )}
          </div>
        </div>

        {hostError && <div className="gh-notice err">{hostError}</div>}
        {running && hostStatus?.bindMode === "tailnet" && hostStatus.loopbackProxyReady === false && (
          <div className="gh-notice err">
            {t("Tailnet のループバック転送用ポート（127.0.0.1）を開けなかったため、Tailscale Serve 経由の接続を受けられない可能性があります。")}
          </div>
        )}
        {serveErrorMsg && <div className="gh-notice err">{serveErrorMsg}</div>}
        {configDirtyWhileRunning && (
          <div className="gh-notice remote-restart-notice">
            <span>{t("待ち受けアドレスまたはポートが変更されています。反映するには再起動してください。")}</span>
            <button
              type="button"
              className="mini on"
              disabled={hostBusy}
              onClick={() => {
                setHostBusy(true);
                void onApplyHostRestart(bindMode, parsedPort).finally(() =>
                  setHostBusy(false),
                );
              }}
            >
              {t("適用して再起動")}
            </button>
          </div>
        )}

        {running && (
          <div className="remote-pair-box">
            <div className="pref-row" style={{ marginTop: 0 }}>
              <span className="dim small">{t("ペアリング")}</span>
              <button
                type="button"
                disabled={pairBusy}
                onClick={() => {
                  setPairBusy(true);
                  void onCreatePairCode().finally(() => setPairBusy(false));
                }}
              >
                {t("接続コードを発行")}
              </button>
            </div>
            {activePair && (
              <div className="remote-pair-result">
                <div className="remote-pair-code-row">
                  <span className="dim small">{t("コード")}</span>
                  <b className="pair-code">{activePair.code}</b>
                  <button
                    type="button"
                    className="mini"
                    onClick={() => void copyValue("code", activePair.code)}
                  >
                    {copiedKey === "code" ? t("コピーしました") : t("コピー")}
                  </button>
                  <span className="dim small">
                    （{formatCountdown(activePair.expiresAt, now, isEn)}）
                  </span>
                </div>
                {mobilePairLink && (
                  <div className="remote-qr-card">
                    <QrCode value={mobilePairLink} size={156} alt={t("QR コードでペアリング")} />
                    <div className="remote-qr-meta">
                      <strong>{t("QR コードでペアリング")}</strong>
                      <p className="dim small" style={{ margin: 0 }}>
                        {t("スマホのカメラ、またはモバイルアプリの「QR をスキャン」で読み取ってください。")}
                      </p>
                      <div className="remote-uri-row">
                        <input type="text" readOnly value={mobilePairLink} className="mono" />
                        <button
                          type="button"
                          className="mini on"
                          onClick={() => void copyValue("mobileLink", mobilePairLink)}
                        >
                          {copiedKey === "mobileLink" ? t("コピーしました") : t("コピー")}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {targetWsUrl.startsWith("ws://") && (
                  <p className="dim small" style={{ margin: 0 }}>
                    {t("※ HTTPS 版モバイルアプリから接続するには、上の「HTTPS 公開を有効化」で wss:// URL を有効にしてください。")}
                  </p>
                )}
                <div className="remote-pair-field-label dim small">{t("デスクトップ用接続文字列")}</div>
                <div className="remote-uri-row">
                  <input type="text" readOnly value={activePair.uri} className="mono" />
                  <button
                    type="button"
                    className="mini on"
                    onClick={() => void copyValue("uri", activePair.uri)}
                  >
                    {copiedKey === "uri" ? t("コピーしました") : t("コピー")}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {(hostStatus?.devices?.length ?? 0) > 0 && (
          <div className="remote-devices">
            <div className="dim small" style={{ marginBottom: 2 }}>
              {t("ペアリング済みクライアント")}（{hostStatus!.devices.length}）
            </div>
            {hostStatus!.devices.map((d) => (
              <div key={d.id} className="remote-device-row">
                <span className={`remote-status-dot ${d.online ? "online" : "offline"}`} />
                <span className="remote-device-name">{d.name}</span>
                <span className="dim small">
                  {d.online
                    ? t("接続中")
                    : `${t("最終接続")}: ${new Date(d.lastSeen).toLocaleString(
                        isEn ? "en-US" : "ja-JP",
                        { hour12: false },
                      )}`}
                  {d.push && ` ・ ${t("プッシュ通知オン")}`}
                </span>
                <div className="remote-device-acts">
                  {d.online && (
                    <button
                      type="button"
                      className="mini"
                      onClick={() => void onDisconnectHostDevice(d.id)}
                    >
                      {t("切断")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="mini danger-text"
                    onClick={() => void onRevokeHostDevice(d.id)}
                  >
                    {t("取り消し")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <details className="remote-details">
          <summary className="remote-details-summary">
            <span>{t("詳細・ネットワーク設定")}</span>
          </summary>
          <div className="remote-details-body">
            <div className="pref-row" style={{ marginTop: 0 }}>
              <span className="dim small">{t("待ち受けアドレス")}</span>
              <select
                value={bindMode}
                disabled={hostBusy}
                onChange={(e) => {
                  const nextMode = e.target.value as "tailnet" | "all" | "loopback";
                  onUpdateHostConfig({ bindMode: nextMode });
                }}
              >
                <option value="tailnet">{t("Tailnet IP のみ (推奨)")}</option>
                <option value="all">{t("すべて (0.0.0.0)")}</option>
                <option value="loopback">{t("ローカルのみ (127.0.0.1)")}</option>
              </select>
            </div>

            <div className="pref-row" style={{ marginTop: 0 }}>
              <span className="dim small">{t("ポート")}</span>
              <input
                type="number"
                min={1024}
                max={65535}
                value={portInput}
                disabled={hostBusy}
                onChange={(e) => setPortInput(e.target.value)}
                onBlur={() => onUpdateHostConfig({ port: parsedPort })}
                style={{ maxWidth: 140 }}
              />
            </div>

            <div>
              <label className="setting-row remote-autopair-row">
                <input
                  type="checkbox"
                  checked={Boolean(peerHostConfig?.autoPairSameUser)}
                  disabled={hostBusy}
                  onChange={(e) => {
                    void onToggleHostAutoPair(e.target.checked);
                  }}
                />
                <span>{t("同じ Tailscale アカウントの端末をコード不要で許可")}</span>
              </label>
              <p className="dim small" style={{ margin: "2px 0 0" }}>
                {t("個人用 Tailnet 向け。同一 Tailscale ユーザーが所有する端末（共有・タグ付きノード除く）からの接続を 6 桁コードなしで自動承認します。")}
              </p>
            </div>

            <div>
              <div className="pref-row" style={{ marginTop: 0 }}>
                <span className="dim small">{t("モバイル PWA URL")}</span>
                <input
                  type="url"
                  value={peerHostConfig?.mobileWebUrl ?? ""}
                  placeholder={defaultMobileWebUrl || "https://remote.aurqis.dev"}
                  onChange={(e) => onUpdateHostConfig({ mobileWebUrl: e.target.value })}
                  onBlur={(e) => {
                    const trimmed = e.target.value.trim();
                    if (trimmed !== e.target.value) onUpdateHostConfig({ mobileWebUrl: trimmed });
                  }}
                  style={{ flex: 1, minWidth: 0 }}
                />
              </div>
              <p className="dim small" style={{ margin: "4px 0 0" }}>
                {t("空欄の場合は既定のモバイル Web アプリを使用してワンタップペアリングリンクを生成します。独自ホストする場合は URL を入力してください。")}
              </p>
            </div>

            {endpointWsUrl && (
              <div>
                <div className="remote-pair-field-label dim small">{t("接続先 WebSocket URL")}</div>
                <div className="remote-uri-row" style={{ marginTop: 4 }}>
                  <input type="text" readOnly value={endpointWsUrl} className="mono" />
                  <button
                    type="button"
                    className="mini"
                    onClick={() => void copyValue("wsUrl", endpointWsUrl)}
                  >
                    {copiedKey === "wsUrl" ? t("コピーしました") : t("コピー")}
                  </button>
                </div>
                <p className="dim small" style={{ margin: "4px 0 0" }}>
                  {t("モバイルアプリで「＋ デスクトップを追加」を開き、上の接続先 URL と 6 桁コードを入力（またはモバイル用ペアリングリンクを開く）してください。")}
                </p>
              </div>
            )}

            <div className="remote-diag-box">
              <div className="remote-card-head">
                <strong className="small">{t("Tailscale / Tailnet 情報")}</strong>
                <button
                  type="button"
                  className="mini"
                  title={t("再検出")}
                  onClick={onRefreshTailnet}
                >
                  ↻ {t("更新")}
                </button>
              </div>
              {tailnetInfo ? (
                <div className="remote-info-grid">
                  <div className="remote-info-row">
                    <span className="dim small">Tailscale</span>
                    <span className="small">
                      <span
                        className={`remote-status-dot ${tailnetInfo.tailscaleRunning ? "online" : "offline"}`}
                      />{" "}
                      {tailnetInfo.tailscaleRunning ? t("起動中") : t("未検出")}
                    </span>
                  </div>
                  <div className="remote-info-row">
                    <span className="dim small">{t("ホスト名")}</span>
                    <span className="small mono">{tailnetInfo.hostName}</span>
                  </div>
                  <div className="remote-info-row">
                    <span className="dim small">Tailscale IPv4</span>
                    <span className="small mono">{tailnetInfo.ipv4 ?? "—"}</span>
                  </div>
                  {tailnetInfo.dnsName && (
                    <div className="remote-info-row">
                      <span className="dim small">MagicDNS</span>
                      <span className="small mono">{tailnetInfo.dnsName}</span>
                    </div>
                  )}
                </div>
              ) : (
                <p className="dim small" style={{ margin: 0 }}>{t("読み込み中…")}</p>
              )}
            </div>
          </div>
        </details>
      </div>

      <div className="remote-card">
        <div className="remote-card-head">
          <div className="remote-card-title-group">
            <strong>{t("他のマシンに接続")}</strong>
            {remotePeers.length > 0 && (
              <span className="remote-pill">{remotePeers.length}</span>
            )}
          </div>
          <button type="button" className="mini on" onClick={onAddPeer}>
            {t("＋ リモートマシンを追加")}
          </button>
        </div>

        {remotePeers.length === 0 ? (
          <p className="dim small" style={{ margin: 0 }}>
            {t("登録されているリモートマシンはありません。「＋ リモートマシンを追加」から他の AURQIS マシンとペアリングできます。")}
          </p>
        ) : (
          <div className="remote-peer-list">
            {remotePeers.map((peer) => {
              const rt = remoteStates[peer.id];
              const status = peer.enabled ? (rt?.status ?? "offline") : "off";
              const dotCls = !peer.enabled
                ? "off"
                : status === "online"
                  ? "online"
                  : status === "connecting"
                    ? "connecting"
                    : status === "auth-error"
                      ? "auth-error"
                      : "offline";
              return (
                <div key={peer.id} className="remote-peer-item">
                  <div className="remote-peer-item-main">
                    <div className="remote-peer-item-top">
                      <span className={`remote-status-dot ${dotCls}`} />
                      <strong>{peer.label}</strong>
                      <span className="dim small">{peerStatusLabel(status, peer.enabled, t)}</span>
                    </div>
                    <div className="dim small mono" style={{ wordBreak: "break-all" }}>
                      {peer.url}
                    </div>
                    {rt?.error && <div className="warn-text small">{rt.error}</div>}
                  </div>
                  <div className="remote-peer-item-acts">
                    <button
                      type="button"
                      className="mini"
                      onClick={() => onTogglePeerEnabled(peer.id, !peer.enabled)}
                    >
                      {peer.enabled ? t("切断") : t("接続")}
                    </button>
                    {peer.enabled && (
                      <button
                        type="button"
                        className="mini"
                        onClick={() => onReconnectPeer(peer.id)}
                      >
                        {t("再接続")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="mini"
                      onClick={() => onRenamePeer(peer.id, peer.label)}
                    >
                      {t("名前変更")}
                    </button>
                    {removeArm === peer.id ? (
                      <button
                        type="button"
                        className="mini danger-text"
                        onClick={() => {
                          setRemoveArm(null);
                          onRemovePeer(peer.id);
                        }}
                      >
                        {t("本当に削除")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="mini danger-text"
                        onClick={() => setRemoveArm(peer.id)}
                      >
                        {t("削除")}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
