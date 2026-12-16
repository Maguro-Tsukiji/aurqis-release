import React, { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t, currentLang, tf } from "../i18n";
import { shortcutList } from "../app-shortcuts";
import { confirm } from "../confirm-dialog";
import { AcpAgentSettings } from "./AcpAgentSettings";
import { damagedKey } from "../persist";
import { showToast } from "../toast";
import { copyBundledTheme, findBundledTheme, findSavedTheme, resolveThemeColors, sanitizeThemeColors, themeCssSource } from "../theme";
import { ThemeSettingsSection } from "../ThemeSettings";
import { RemoteSettingsSection } from "../remote/RemoteModals";
import type {
  PeerHostPairInfo,
  PeerHostStatus,
  RemotePeerRuntime,
  TailnetInfo,
  TailscaleServeStatus,
} from "../remote/types";
import type {
  AdapterInfo,
  AgentInstance,
  AvatarFrame,
  DecisionCredState,
  DecisionManifest,
  DescribeLike,
  SettingsSection,
  UiState,
  UpdaterSnapshot,
} from "../types";
import {
  AGENT_COLORS,
  CAP_LABELS,
  IS_MAC,
  IDENTITY_FRAME,
  MOBILE_WEB_URL,
  STORE_KEY,
  USER_AVATAR_ID,
  formatUpdaterBytes,
  formatUpdaterReleaseDate,
  isDecisionUsable,
  normalizeDescribe,
  openFolderWithToast,
  copyTextWithToast,
  uid,
  updaterStatusLabel,
  userDisplayName,
} from "../helpers";
import { AgentAvatar, NavIco, UserAvatar } from "../components/Icons";
import { AvatarEditor } from "../components/AvatarEditor";
import { McpSettings } from "./McpSettings";
import { AutomationSettings } from "./AutomationSettings";

export function SettingsLayer({ ui, setUi, close, navigation, updaterState, onCheckForUpdates, onInstallUpdateAndRestart, defaultRoot, avatars, avatarFrames, onAvatarChanged, onAvatarFrameChanged, onAgentsChanged, decisionAdapters, decisionCredState, onRefreshDecisionCredState, restartPendingAdapters, onRestartPendingChange, peerHostStatus, peerHostError, tailnetInfo, tailscaleServe, tailscaleServeError, remoteStates, onRefreshTailnet, onRefreshTailscaleServe, onEnableTailscaleServe, onDisableTailscaleServe, onTogglePeerHostEnabled, onTogglePeerHostAutoPair, onApplyPeerHostRestart, onCreatePeerHostPairCode, onDisconnectPeerHostDevice, onRevokePeerHostDevice, onAddRemotePeer, onToggleRemotePeerEnabled, onReconnectRemotePeer, onRenameRemotePeer, onRemoveRemotePeer, onOpenHireModal, automations }: {
  ui: UiState; setUi: React.Dispatch<React.SetStateAction<UiState>>; close: () => void;
  navigation: { section?: SettingsSection };
  updaterState: UpdaterSnapshot;
  onCheckForUpdates: () => Promise<void> | void;
  onInstallUpdateAndRestart: () => Promise<void> | void;
  defaultRoot: string;
  avatars: Record<string, string>; avatarFrames: Record<string, AvatarFrame>; onAvatarChanged: (id: string, url: string | null) => void; onAvatarFrameChanged: (id: string, frame: AvatarFrame | null) => void;
  onAgentsChanged?: () => void;
  decisionAdapters: DecisionManifest[];
  decisionCredState: DecisionCredState | null;
  onRefreshDecisionCredState: () => Promise<void> | void;
  restartPendingAdapters: Record<string, boolean>;
  onRestartPendingChange: (adapterId: string, pending: boolean) => void;
  peerHostStatus: PeerHostStatus | null;
  peerHostError: string | null;
  tailnetInfo: TailnetInfo | null;
  tailscaleServe: TailscaleServeStatus | null;
  tailscaleServeError: string | null;
  remoteStates: Record<string, RemotePeerRuntime>;
  onRefreshTailnet: () => void;
  onRefreshTailscaleServe: () => Promise<void> | void;
  onEnableTailscaleServe: (port?: number) => Promise<void>;
  onDisableTailscaleServe: () => Promise<void>;
  onTogglePeerHostEnabled: (enabled: boolean, bindMode: "tailnet" | "all" | "loopback", port: number) => Promise<void>;
  onTogglePeerHostAutoPair: (enabled: boolean) => Promise<void>;
  onApplyPeerHostRestart: (bindMode: "tailnet" | "all" | "loopback", port: number) => Promise<void>;
  onCreatePeerHostPairCode: () => Promise<PeerHostPairInfo | null>;
  onDisconnectPeerHostDevice: (deviceId: string) => Promise<void>;
  onRevokePeerHostDevice: (deviceId: string) => Promise<void>;
  onAddRemotePeer: () => void;
  onToggleRemotePeerEnabled: (peerId: string, enabled: boolean) => void;
  onReconnectRemotePeer: (peerId: string) => void;
  onRenameRemotePeer: (peerId: string, currentLabel: string) => void;
  onRemoveRemotePeer: (peerId: string) => void;
  onOpenHireModal?: () => void;
  automations: Omit<React.ComponentProps<typeof AutomationSettings>, "ui" | "setUi">;
}) {
  const [section, setSection] = useState<SettingsSection>(navigation.section ?? "general");
  useEffect(() => {
    if (navigation.section) {
      setSection(navigation.section);
      setPluginPage(null);
    }
  }, [navigation]);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const pendingExecConfirmRef = useRef<Set<string>>(new Set());
  const nameAtFocusRef = useRef<string>(""); // account name field: the name in effect when editing started
  const [pluginPage, setPluginPage] = useState<{ kind: "agent" | "decision"; id: string } | null>(null);
  const [detailOpen, setDetailOpen] = useState<Record<string, boolean>>({});
  const [addAgent, setAddAgent] = useState({ adapterId: "", name: "" });
  // Adapter credentials (Settings store): which env keys are set per
  // adapter, plus the write-only input drafts. Values live host-side
  // and never come back; saving restarts that adapter's process.
  const [credState, setCredState] = useState<Record<string, string[]>>({});
  const [credInputs, setCredInputs] = useState<Record<string, string>>({});
  const refreshCredState = () => { void invoke<Record<string, string[]>>("adapter_credential_state").then(setCredState).catch(() => undefined); };
  // Adapter-level host settings (host-side store): user-plugin toggle,
  // disabled plugin list, and optional custom CLI path. Saving restarts
  // that adapter's process (or defers restart while responding).
  const [pluginState, setPluginState] = useState<Record<string, { enabled: boolean; disabled: string[] }>>({});
  const [cliPathState, setCliPathState] = useState<Record<string, string | null>>({});
  const [cliPathInputs, setCliPathInputs] = useState<Record<string, string>>({});
  const [cliPathBusy, setCliPathBusy] = useState<Record<string, boolean>>({});
  const refreshPluginState = () => {
    void invoke<Record<string, { pluginsEnabled?: boolean; disabledPlugins?: string[]; cliPath?: string | null; restartPending?: boolean }>>("adapter_settings_state")
      .then((m) => {
        setPluginState(
          Object.fromEntries(
            Object.entries(m).map(([k, v]) => [
              k,
              { enabled: !!v.pluginsEnabled, disabled: Array.isArray(v.disabledPlugins) ? v.disabledPlugins : [] },
            ]),
          ),
        );
        setCliPathState(
          Object.fromEntries(
            Object.entries(m).map(([k, v]) => [
              k,
              typeof v.cliPath === "string" && v.cliPath.trim() ? v.cliPath : null,
            ]),
          ),
        );
        for (const [k, v] of Object.entries(m)) {
          onRestartPendingChange(k, Boolean(v.restartPending));
        }
      })
      .catch(() => undefined);
  };
  const saveAdapterCliPath = async (adapterId: string, nextPath: string | null) => {
    setCliPathBusy((prev) => ({ ...prev, [adapterId]: true }));
    try {
      const res = await invoke<{ ok?: boolean; restartPending?: boolean }>("set_adapter_cli_path", {
        adapterId,
        cliPath: nextPath,
      });
      if (!mountedRef.current) return;
      setCliPathInputs((prev) => {
        const n = { ...prev };
        delete n[adapterId];
        return n;
      });
      onRestartPendingChange(adapterId, Boolean(res?.restartPending));
      refreshPluginState();
      if (!res?.restartPending) {
        try {
          const d = await invoke<DescribeLike>("adapter_describe", { adapterId });
          if (mountedRef.current) {
            setDescribes((cur) => ({ ...cur, [adapterId]: normalizeDescribe(d) }));
          }
        } catch {
          if (mountedRef.current) {
            setDescribes((cur) => ({ ...cur, [adapterId]: null }));
          }
        }
        if (mountedRef.current) onAgentsChanged?.();
      }
    } catch {
      // ignore
    } finally {
      if (mountedRef.current) setCliPathBusy((prev) => ({ ...prev, [adapterId]: false }));
    }
  };
  type WorktreeAuditItem = {
    kind: "tracked" | "unregistered_dir";
    sessionId: string | null;
    branch: string;
    repo: string;
    path: string;
    exists: boolean;
    createdAt: number;
    ageDays: number;
    stale: boolean;
    orphanedHistory: boolean;
    uncommittedCount: number;
    files: string[];
    ahead: number;
    reasons: string[];
  };
  const [wtAudit, setWtAudit] = useState<{ staleDays: number; trackedTotal: number; items: WorktreeAuditItem[] } | null>(null);
  const [wtLoading, setWtLoading] = useState(false);
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtBusy, setWtBusy] = useState<string | null>(null);
  const loadWorktreeAudit = async () => {
    setWtLoading(true);
    setWtError(null);
    try {
      const res = await invoke<{ staleDays: number; trackedTotal: number; items: WorktreeAuditItem[] }>("worktree_audit", { staleDays: 3 });
      if (mountedRef.current) setWtAudit(res);
    } catch (err) {
      if (mountedRef.current) setWtError(String(err));
    } finally {
      if (mountedRef.current) setWtLoading(false);
    }
  };
  const auditReasonLabel = (r: string) => {
    if (r === "stale") return t("3日超え");
    if (r === "orphaned_history") return t("履歴が孤児化（マージ不能）");
    if (r === "missing_dir") return t("フォルダ欠損");
    if (r === "unregistered_dir") return t("管理外の孤児フォルダ");
    return r;
  };
  const discardAuditItem = async (item: WorktreeAuditItem) => {
    const key = item.sessionId ?? item.path;
    const warn = item.uncommittedCount > 0 || item.ahead > 0
      ? `\n${tf("未コミット変更: {n} 件 / 未マージコミット: {ahead} 件", { n: item.uncommittedCount, ahead: item.ahead })}`
      : "";
    const ok = await confirm({
      title: t("worktree を破棄"),
      message: `${tf("「{name}」を削除しますか？（元に戻せません）", { name: item.branch })}${warn}\n${t("パス")}: ${item.path}`,
      confirmLabel: t("破棄する"),
      cancelLabel: t("キャンセル"),
      danger: true,
    });
    if (!ok || !mountedRef.current) return;
    setWtBusy(key);
    setWtError(null);
    try {
      await invoke("worktree_janitor_discard", {
        kind: item.kind,
        sessionId: item.sessionId,
        path: item.path,
      });
      await loadWorktreeAudit();
    } catch (err) {
      if (mountedRef.current) setWtError(String(err));
    } finally {
      if (mountedRef.current) setWtBusy(null);
    }
  };
  const discardAllFlaggedWorktrees = async () => {
    const targets = (wtAudit?.items ?? []).filter((it) => it.reasons.length > 0);
    if (targets.length === 0) return;
    const dirtyCount = targets.filter((it) => it.uncommittedCount > 0 || it.ahead > 0).length;
    const ok = await confirm({
      title: t("要整理の worktree を一括破棄"),
      message: tf("要整理と判定された {n} 件を一括削除しますか？（うち変更あり {dirty} 件・元に戻せません）", { n: targets.length, dirty: dirtyCount }),
      confirmLabel: t("一括破棄する"),
      cancelLabel: t("キャンセル"),
      danger: true,
    });
    if (!ok || !mountedRef.current) return;
    setWtBusy("__all__");
    setWtError(null);
    try {
      for (const item of targets) {
        await invoke("worktree_janitor_discard", {
          kind: item.kind,
          sessionId: item.sessionId,
          path: item.path,
        });
      }
    } catch (err) {
      if (mountedRef.current) setWtError(String(err));
    } finally {
      await loadWorktreeAudit();
      if (mountedRef.current) setWtBusy(null);
    }
  };
  useEffect(() => {
    if (section === "plugins") {
      refreshCredState();
      refreshPluginState();
      void onRefreshDecisionCredState();
    } else if (section === "remote") {
      onRefreshTailnet();
    } else if (section === "data") {
      void loadWorktreeAudit();
    }
  }, [section]);
  const [decisionInputs, setDecisionInputs] = useState<Record<string, string>>({});
  const [adapters, setAdapters] = useState<AdapterInfo[]>([]);
  const [describes, setDescribes] = useState<Record<string, DescribeLike | null>>({});
  const [resetArm, setResetArm] = useState(false);
  const [damagedState, setDamagedState] = useState(() => localStorage.getItem(damagedKey(STORE_KEY)));

  const reloadAgents = async () => {
    const list = await invoke<AdapterInfo[]>("list_adapters");
    setAdapters(list);
    const out: Record<string, DescribeLike | null> = {};
    for (const a of list) {
      try { const d = await invoke<DescribeLike>("adapter_describe", { adapterId: a.id }); out[a.id] = normalizeDescribe(d); }
      catch { out[a.id] = null; }
    }
    setDescribes(out);
    onAgentsChanged?.();
  };

  useEffect(() => { void reloadAgents().catch(() => undefined); }, []);

  // When a deferred restart completes while Settings is open, refresh
  // describe for that adapter so auth/plugin status updates automatically.
  const prevRestartPendingRef = useRef<Record<string, boolean>>(restartPendingAdapters);
  useEffect(() => {
    const prev = prevRestartPendingRef.current;
    prevRestartPendingRef.current = restartPendingAdapters;
    const finished = Object.keys(prev).filter((id) => prev[id] && !restartPendingAdapters[id]);
    if (finished.length === 0) return;
    void (async () => {
      for (const adapterId of finished) {
        try {
          const d = await invoke<DescribeLike>("adapter_describe", { adapterId });
          if (mountedRef.current) {
            setDescribes((cur) => ({ ...cur, [adapterId]: normalizeDescribe(d) }));
          }
        } catch { /* ignore */ }
      }
      if (mountedRef.current) onAgentsChanged?.();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restartPendingAdapters]);

  const setPref = (agentId: string, patch: { model?: string; effort?: string; execAllow?: boolean; approval?: string; soul?: string }) => {
    setUi((prev) => ({
      ...prev,
      agentPrefs: { ...(prev.agentPrefs ?? {}), [agentId]: { ...(prev.agentPrefs?.[agentId] ?? {}), ...patch } },
    }));
  };

  // Harness/agent split: added instances live in ui.agents. The
  // default instance of each adapter is implicit (id = adapter id);
  // removing it records the adapter id in ui.agentRemoved.
  const addInstance = () => {
    const adapterId = addAgent.adapterId || adapters[0]?.id || "";
    if (!adapterId) return;
    const id = `ag-${adapterId}-${Math.random().toString(36).slice(2, 6)}`;
    const name = addAgent.name.trim();
    setUi((prev) => ({ ...prev, agents: [...(prev.agents ?? []), { id, adapterId, ...(name ? { name } : {}) }] }));
    setAddAgent({ adapterId: "", name: "" });
    onAgentsChanged?.();
  };
  const removeInstance = (inst: AgentInstance) => {
    setUi((prev) => {
      const prefs = { ...(prev.agentPrefs ?? {}) };
      delete prefs[inst.id];
      const off = { ...(prev.agentOff ?? {}) };
      delete off[inst.id];
      const sp = Object.fromEntries(Object.entries(prev.sessionPrefs ?? {}).filter(([k]) => !k.endsWith(`:${inst.id}`)));
      return { ...prev, agents: (prev.agents ?? []).filter((x) => x.id !== inst.id), agentPrefs: prefs, agentOff: off, sessionPrefs: sp };
    });
  };
  const setInstanceName = (inst: AgentInstance, v: string) => {
    setUi((prev) => ({ ...prev, agents: (prev.agents ?? []).map((x) => (x.id === inst.id ? { ...x, name: v.trim() ? v : undefined } : x)) }));
  };
  // Removing a default agent hides it from every agent list; the
  // adapter itself stays installed and the agent can be restored
  // from the adapter's plugin page. Per-agent state is cleaned the
  // same way as for an added instance.
  const removeDefaultAgent = async (a: AdapterInfo) => {
    const ok = await confirm({
      title: t("エージェントを削除"),
      message: `${tf("{name} をエージェント一覧から削除しますか？", { name: ui.agentNames?.[a.id] ?? a.name })}\n${t("アダプター自体は残り、設定のアダプターページからいつでも復元できます。")}`,
      confirmLabel: t("削除する"),
      cancelLabel: t("キャンセル"),
      danger: true,
    });
    if (!ok || !mountedRef.current) return;
    setUi((prev) => {
      if (prev.agentRemoved?.includes(a.id)) return prev;
      const prefs = { ...(prev.agentPrefs ?? {}) };
      delete prefs[a.id];
      const off = { ...(prev.agentOff ?? {}) };
      delete off[a.id];
      const sp = Object.fromEntries(Object.entries(prev.sessionPrefs ?? {}).filter(([k]) => !k.endsWith(`:${a.id}`)));
      return { ...prev, agentRemoved: [...(prev.agentRemoved ?? []), a.id], agentPrefs: prefs, agentOff: off, sessionPrefs: sp };
    });
  };
  const removeCustomAgent = async (a: AdapterInfo) => {
    const ok = await confirm({
      title: t("エージェントを削除"),
      message: tf("「{name}」を AURQIS から外しますか？（CLI 本体と、これまでの会話は残ります）", { name: a.name }),
      confirmLabel: t("削除する"),
      danger: true,
    });
    if (!ok) return;
    try {
      await invoke("remove_custom_agent", { id: a.id });
      setPluginPage(null);
      await reloadAgents();
    } catch (e) {
      showToast(String(e), "error");
    }
  };

  const restoreDefaultAgent = (adapterId: string) => {
    setUi((prev) => ({ ...prev, agentRemoved: (prev.agentRemoved ?? []).filter((x) => x !== adapterId) }));
  };

  const [avatarEditId, setAvatarEditId] = useState<string | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  useEffect(() => { setAvatarError(null); }, [section]);
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || avatarEditId) return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [avatarEditId]);

  const changeAvatar = async (agentId: string) => {
    const path = await invoke<string | null>("pick_file").catch(() => null);
    if (!path) return;
    setAvatarError(null);
    try {
      const url = await invoke<string>("set_agent_avatar", { adapterId: agentId, sourcePath: path });
      onAvatarChanged(agentId, url);
    } catch (err) {
      if (agentId === USER_AVATAR_ID) setAvatarError(String(err));
    }
  };

  const resetAvatar = async (agentId: string) => {
    setAvatarError(null);
    try {
      await invoke("clear_agent_avatar", { adapterId: agentId });
      onAvatarChanged(agentId, null);
    } catch { /* noop */ }
  };

  const [decisionSyncBusy, setDecisionSyncBusy] = useState<string | null>(null);
  const [decisionSyncMsg, setDecisionSyncMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const onlinePeers = (ui.remotePeers ?? []).filter((p) => remoteStates[p.id]?.status === "online");

  const runDecisionSync = async (
    peerId: string,
    peerLabel: string,
    direction: "push" | "pull",
    adapterId?: string,
  ) => {
    const busyKey = `${direction}:${peerId}:${adapterId ?? "all"}`;
    setDecisionSyncBusy(busyKey);
    setDecisionSyncMsg(null);
    try {
      const cmd = direction === "push" ? "sync_decision_to_peer" : "sync_decision_from_peer";
      const res = await invoke<{
        ok?: boolean;
        selectedAdapter?: string;
        syncedAdapters?: string[];
        syncedKeys?: number;
      }>(cmd, { peerId, adapterId: adapterId ?? null });
      if (direction === "pull") {
        if (res?.selectedAdapter) {
          setUi((prev) => ({ ...prev, decisionAdapter: res.selectedAdapter }));
        }
        await onRefreshDecisionCredState();
      }
      const keyCount = res?.syncedKeys ?? 0;
      const msg =
        currentLang() === "en"
          ? direction === "push"
            ? `Synced decision adapter settings to ${peerLabel} (${keyCount} keys)`
            : `Imported decision adapter settings from ${peerLabel} (${keyCount} keys)`
          : direction === "push"
            ? `${peerLabel} へ意思決定アダプター設定を送信しました（資格情報 ${keyCount} 件）`
            : `${peerLabel} から意思決定アダプター設定を取得しました（資格情報 ${keyCount} 件）`;
      setDecisionSyncMsg({ kind: "ok", text: msg });
      showToast(msg);
    } catch (err) {
      const msg = String(err);
      setDecisionSyncMsg({ kind: "err", text: msg });
    } finally {
      setDecisionSyncBusy(null);
    }
  };

  const autoPushDecisionToOnlinePeers = async (adapterId?: string) => {
    if (!ui.syncDecisionToPeers || onlinePeers.length === 0) return;
    let pushed = 0;
    for (const p of onlinePeers) {
      try {
        await invoke("sync_decision_to_peer", { peerId: p.id, adapterId: adapterId ?? null });
        pushed += 1;
      } catch {
        /* ignore individual peer errors during background auto-sync */
      }
    }
    if (pushed > 0) {
      showToast(
        currentLang() === "en"
          ? `Auto-synced decision adapter settings to ${pushed} remote PC(s)`
          : `接続中のリモート PC（${pushed} 台）へ意思決定アダプター設定を自動同期しました`,
      );
    }
  };

  const selectDecisionAdapter = (next: string) => {
    setUi((prev) => ({ ...prev, decisionAdapter: next }));
    void invoke("set_decision_adapter", { adapterId: next })
      .then(() => onRefreshDecisionCredState())
      .then(() => {
        if (next) return autoPushDecisionToOnlinePeers(next);
      })
      .catch(() => undefined);
  };

  const renderDecisionPeerSync = (adapterId?: string) => (
    <div className="agent-pref" style={{ marginTop: 10 }}>
      <div className="agent-pref-head">
        <strong>{t("Tailnet リモート PC との同期")}</strong>
        <span className="dim small">
          {currentLang() === "en"
            ? `${onlinePeers.length} online`
            : `接続中 ${onlinePeers.length} 台`}
        </span>
      </div>
      <p className="dim small">
        {t("ペアリング済みの Tailnet リモート PC 同士で、意思決定アダプターの選択状態と API キーを暗号化接続越しに同期できます（キー本体は画面には表示されません）。")}
      </p>
      <label className="setting-row">
        <input
          type="checkbox"
          checked={Boolean(ui.syncDecisionToPeers)}
          onChange={(e) => setUi((prev) => ({ ...prev, syncDecisionToPeers: e.target.checked }))}
        />
        {t("資格情報や選択を保存したときに接続中のリモート PC へ自動同期する")}
      </label>
      {onlinePeers.length === 0 ? (
        <p className="dim small" style={{ marginTop: 6 }}>
          {t("現在オンラインのリモート PC がありません。「共有とリモート」から他 PC と接続するとワンクリックで同期できます。")}
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
          {onlinePeers.map((p) => {
            const label = p.label || remoteStates[p.id]?.hostInfo?.name || p.id;
            const pushBusy = decisionSyncBusy === `push:${p.id}:${adapterId ?? "all"}`;
            const pullBusy = decisionSyncBusy === `pull:${p.id}:${adapterId ?? "all"}`;
            return (
              <div className="pref-row" key={p.id} style={{ justifyContent: "space-between", gap: 8 }}>
                <span className="small">
                  <span className="thread-dot" style={{ background: "var(--ok)", display: "inline-block", marginRight: 6 }} />
                  <strong>{label}</strong>
                </span>
                <span style={{ display: "flex", gap: 6 }}>
                  <button
                    className="mini"
                    disabled={decisionSyncBusy !== null}
                    onClick={() => void runDecisionSync(p.id, label, "push", adapterId)}
                  >
                    {pushBusy ? t("送信中…") : t("この PC → 相手へ送信")}
                  </button>
                  <button
                    className="mini"
                    disabled={decisionSyncBusy !== null}
                    onClick={() => void runDecisionSync(p.id, label, "pull", adapterId)}
                  >
                    {pullBusy ? t("取得中…") : t("相手 → この PC へ取得")}
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}
      {decisionSyncMsg && (
        <p className={decisionSyncMsg.kind === "err" ? "err small" : "dim small"} style={{ marginTop: 6 }}>
          {decisionSyncMsg.text}
        </p>
      )}
    </div>
  );

  const nav: { id: typeof section; label: string; icon: "gear" | "palette" | "bot" | "plug" | "db" | "info" | "user" | "globe" | "keyboard" | "clock" }[] = [
    { id: "general", label: t("一般"), icon: "gear" },
    { id: "theme", label: t("テーマ"), icon: "palette" },
    { id: "account", label: t("アカウント"), icon: "user" },
    { id: "agents", label: t("エージェント"), icon: "bot" },
    { id: "plugins", label: t("アダプター"), icon: "plug" },
    { id: "remote", label: t("共有とリモート"), icon: "globe" },
    { id: "mcp", label: t("MCPサーバー"), icon: "globe" },
    { id: "automations", label: t("定期実行"), icon: "clock" },
    { id: "data", label: t("データ"), icon: "db" },
    { id: "shortcuts", label: t("キーボードショートカット"), icon: "keyboard" },
    { id: "about", label: t("このアプリについて"), icon: "info" },
  ];

  /** Editing a bundled theme works on a saved copy of it. */
  const editableTheme = (prev: typeof ui): typeof ui => {
    const bundled = findBundledTheme(prev.theme);
    return bundled ? copyBundledTheme(prev, uid("theme"), `${t(bundled.label)}${t("（編集）")}`) : prev;
  };

  return (
    <div className="settings-pane" role="region" aria-label={t("設定")}>
      <div className="settings-modal">
        {avatarEditId && avatars[avatarEditId] && (
          <AvatarEditor
            name={avatarEditId === USER_AVATAR_ID ? userDisplayName(ui) : (ui.agentNames?.[avatarEditId] ?? avatarEditId)}
            url={avatars[avatarEditId]}
            initial={avatarFrames[avatarEditId] ?? IDENTITY_FRAME}
            onClose={() => setAvatarEditId(null)}
            onSave={(f) => {
              const id = avatarEditId;
              setAvatarEditId(null);
              void invoke("set_agent_avatar_frame", { adapterId: id, scale: f.scale, x: f.x, y: f.y })
                .then(() => onAvatarFrameChanged(id, f.scale === 1 && f.x === 0 && f.y === 0 ? null : f))
                .catch(() => undefined);
            }} />
        )}
        <div className="settings-nav">
          <h3>{t("設定")}</h3>
          {nav.map((n) => (
            <button key={n.id} className={section === n.id ? "on" : ""} onClick={() => { setSection(n.id); setPluginPage(null); }}>
              <span className="nav-ico"><NavIco kind={n.icon} size={17} /></span>{t(n.label)}
            </button>
          ))}
        </div>
        <div className="settings-body">
          <div className="settings-head">
            <h3>{t(nav.find((n) => n.id === section)?.label ?? "")}</h3>
            <button className="mini" onClick={close}>✕</button>
          </div>

          {section === "general" && (
            <>
              <label>{t("言語")}</label>
              <div className="pref-row">
                <span className="dim small">{t("表示言語")}</span>
                <select value={ui.lang ?? "ja"} onChange={(e) => setUi((prev) => ({ ...prev, lang: e.target.value as "ja" | "en" }))}>
                  <option value="ja">日本語</option>
                  <option value="en">English</option>
                </select>
              </div>
              <label>{t("表示")}</label>
              <label className="setting-row">
                <input type="checkbox" checked={ui.termOpen} onChange={(e) => setUi((prev) => ({ ...prev, termOpen: e.target.checked }))} />
                {t("ターミナルを表示")}
              </label>
              <label className="setting-row">
                <input type="checkbox" checked={ui.rightOpen} onChange={(e) => setUi((prev) => ({ ...prev, rightOpen: e.target.checked, rightExpanded: false }))} />
                {t("右ペインを表示")}
              </label>
              <label className="setting-row">
                <input type="checkbox" checked={ui.partPanel !== false} onChange={(e) => setUi((prev) => ({ ...prev, partPanel: e.target.checked }))} />
                {t("参加者パネル（モデル・推論レベル）をチャット右上に表示")}
              </label>
              <label>{t("デスクトップ通知")}</label>
              <label className="setting-row">
                <input type="checkbox" checked={ui.notifyWaiting !== false} onChange={(e) => setUi((prev) => ({ ...prev, notifyWaiting: e.target.checked }))} />
                {t("承認や確認が必要になったとき")}
              </label>
              <label className="setting-row">
                <input type="checkbox" checked={ui.notifyFinished !== false} onChange={(e) => setUi((prev) => ({ ...prev, notifyFinished: e.target.checked }))} />
                {t("スレッドの応答が終わったとき")}
              </label>
              <p className="dim small">{t("AURQIS のウィンドウが前面にないときだけ通知します。")}</p>
              <label>{t("プロジェクト")}</label>
              <div className="pref-row">
                <span className="dim small">{t("規定のフォルダ")}</span>
                <input value={ui.defaultProjectFolder ?? ""} placeholder={defaultRoot || t("ホームディレクトリ")} onChange={(e) => setUi((prev) => ({ ...prev, defaultProjectFolder: e.target.value }))} />
                <button className="mini" onClick={() => {
                  void invoke<string | null>("pick_folder", { initial: ui.defaultProjectFolder || defaultRoot || null }).then((picked) => {
                    if (picked) setUi((prev) => ({ ...prev, defaultProjectFolder: picked }));
                  }).catch(() => undefined);
                }}>{t("フォルダを選ぶ")}</button>
              </div>
              <p className="dim small">
                {t("プロジェクト追加時の初期フォルダと、フォルダ選択ダイアログの開始位置になります。")}
                {!(ui.defaultProjectFolder ?? "").trim() && defaultRoot && (
                  <> {t("未設定時の既定：")}<span className="mono">{defaultRoot}</span></>
                )}
              </p>
              <label>{t("チャット表示")}</label>
              <div className="pref-row">
                <span className="dim small">{t("メッセージ欄の最大幅")}</span>
                <select value={ui.chatMaxW ?? 860} onChange={(e) => setUi((prev) => ({ ...prev, chatMaxW: Number(e.target.value) }))}>
                  <option value={640}>{t("狭い（640px）")}</option>
                  <option value={760}>{t("やや狭い（760px）")}</option>
                  <option value={860}>{t("標準（860px）")}</option>
                  <option value={1020}>{t("広い（1020px）")}</option>
                  <option value={0}>{t("制限なし")}</option>
                </select>
              </div>
              <div className="pref-row">
                <span className="dim small">{t("エージェントのアイコン")}</span>
                <select value={ui.iconSize == null ? 40 : Math.max(32, ui.iconSize)} onChange={(e) => setUi((prev) => ({ ...prev, iconSize: Number(e.target.value) }))}>
                  <option value={32}>{t("小（32px）")}</option>
                  <option value={40}>{t("標準（40px）")}</option>
                  <option value={48}>{t("大（48px）")}</option>
                  <option value={56}>{t("特大（56px）")}</option>
                </select>
              </div>
              <div className="pref-row">
                <span className="dim small">{t("文字サイズ")}</span>
                <select value={ui.fontSize ?? 14} onChange={(e) => setUi((prev) => ({ ...prev, fontSize: Number(e.target.value) }))}>
                  <option value={12}>{t("小さい（12px）")}</option>
                  <option value={13}>{t("やや小さい（13px）")}</option>
                  <option value={14}>{t("標準（14px）")}</option>
                  <option value={16}>{t("大きい（16px）")}</option>
                  <option value={18}>{t("特大（18px）")}</option>
                </select>
              </div>
              <label>{t("マルチエージェント連携")}</label>
              <label className="setting-row">
                <input
                  type="checkbox"
                  checked={!!ui.autoMergeOnConductorComplete}
                  onChange={(e) => setUi((prev) => ({ ...prev, autoMergeOnConductorComplete: e.target.checked }))}
                />
                {t("Conductor 完了時にベースブランチ（main）へ自動マージして作業ツリーを片付ける")}
              </label>
              <div className="pref-row">
                <span className="dim small">{t("自動マージ許可ブランチ")}</span>
                <input
                  value={ui.autoMergeBranch ?? ""}
                  placeholder={t("自動検出（origin/HEAD → main / master）")}
                  onChange={(e) => setUi((prev) => ({ ...prev, autoMergeBranch: e.target.value }))}
                />
                {(ui.autoMergeBranch ?? "").trim() && (
                  <button
                    className="mini"
                    onClick={() => setUi((prev) => ({ ...prev, autoMergeBranch: "" }))}
                  >{t("自動検出に戻す")}</button>
                )}
              </div>
              <p className="dim small">
                {t("オフの場合は、Conductor の完了指示時に変更カードでオーナーへ統合の許可を求めます。オンの場合も、テスト検証に失敗した変更やコンフリクト時、または許可ブランチ以外にいる場合は自動マージを中止します。")}
              </p>


            </>
          )}

          {section === "theme" && (
            <ThemeSettingsSection
              ui={ui}
              t={t}
              onSelectTheme={(themeId) => {
                setUi((prev) => {
                  if (themeId === "custom" && !prev.customTheme) {
                    return { ...prev, theme: "custom", customTheme: resolveThemeColors(prev) };
                  }
                  return { ...prev, theme: themeId };
                });
              }}
              onUpdateColor={(key, hex) => {
                setUi((current) => {
                  const prev = editableTheme(current);
                  const saved = findSavedTheme(prev);
                  if (saved) {
                    const nextColors = { ...sanitizeThemeColors(saved.colors), [key]: hex };
                    return {
                      ...prev,
                      customThemes: (prev.customThemes ?? []).map((item) =>
                        item.id === saved.id ? { ...item, colors: nextColors } : item,
                      ),
                    };
                  }
                  const base =
                    prev.theme === "custom" && prev.customTheme
                      ? sanitizeThemeColors(prev.customTheme)
                      : resolveThemeColors(prev);
                  return {
                    ...prev,
                    theme: "custom",
                    customTheme: { ...base, [key]: hex },
                  };
                });
              }}
              onApplyCustomColors={(colors, css) => {
                setUi((prev) => {
                  const saved = findSavedTheme(prev);
                  if (saved) {
                    return {
                      ...prev,
                      customThemes: (prev.customThemes ?? []).map((item) =>
                        item.id === saved.id ? { ...item, colors, css: css ?? item.css } : item,
                      ),
                    };
                  }
                  return { ...prev, theme: "custom", customTheme: colors, customCss: css ?? prev.customCss };
                });
              }}
              onUpdateCss={(css) => {
                setUi((current) => {
                  const prev = editableTheme(current);
                  const saved = findSavedTheme(prev);
                  if (saved) {
                    return {
                      ...prev,
                      customThemes: (prev.customThemes ?? []).map((item) =>
                        item.id === saved.id ? { ...item, css } : item,
                      ),
                    };
                  }
                  const customTheme =
                    prev.theme === "custom" && prev.customTheme ? prev.customTheme : resolveThemeColors(prev);
                  return { ...prev, theme: "custom", customTheme, customCss: css };
                });
              }}
              onToggleCss={(enabled) => {
                setUi((prev) => ({ ...prev, customCssOff: !enabled }));
              }}
              onSaveNamedTheme={(name, colors) => {
                const id = uid("theme");
                setUi((prev) => ({
                  ...prev,
                  theme: `saved:${id}`,
                  customThemes: [...(prev.customThemes ?? []), { id, name, colors, css: themeCssSource(prev) }],
                }));
              }}
              onDeleteSavedTheme={(id) => {
                setUi((prev) => {
                  const nextList = (prev.customThemes ?? []).filter((item) => item.id !== id);
                  const nextTheme = prev.theme === `saved:${id}` ? "dark" : prev.theme;
                  return { ...prev, theme: nextTheme, customThemes: nextList };
                });
              }}
            />
          )}

          {section === "account" && (
            <>
              <label>{t("プロフィール")}</label>
              <div className="pref-row account-avatar-row">
                <span className="dim small">{t("プロフィール画像")}</span>
                <UserAvatar
                  label={userDisplayName(ui)}
                  src={avatars[USER_AVATAR_ID]}
                  frame={avatarFrames[USER_AVATAR_ID]}
                  className="account-avatar-preview"
                />
                <div className="account-avatar-actions">
                  <button className="mini" onClick={() => void changeAvatar(USER_AVATAR_ID)}>{t("画像を選ぶ")}</button>
                  {avatars[USER_AVATAR_ID] && (
                    <>
                      <button className="mini" onClick={() => setAvatarEditId(USER_AVATAR_ID)}>{t("位置を調整")}</button>
                      <button className="mini" onClick={() => void resetAvatar(USER_AVATAR_ID)}>{t("削除")}</button>
                    </>
                  )}
                </div>
              </div>
              {avatarError && <p className="warn-text small">{avatarError}</p>}
              <div className="pref-row">
                <span className="dim small">{t("ユーザー名")}</span>
                <input value={ui.userName ?? ""} placeholder={t("ユーザー")} onFocus={() => { nameAtFocusRef.current = userDisplayName(ui); }} onBlur={() => { const before = nameAtFocusRef.current.trim(); const now = userDisplayName(ui); if (before && before !== now) setUi((prev) => { const list = prev.pastUserNames ?? []; return list.includes(before) ? prev : { ...prev, pastUserNames: [...list, before] }; }); }} onChange={(e) => setUi((prev) => ({ ...prev, userName: e.target.value }))} />
              </div>
              <p className="dim small">{t("あなたの表示名です。画面の表示（左下のアカウント表示など）にだけ使われます。空欄の場合は「ユーザー」になります。スレッドの記録やエージェントへの送信では、名前ではなく固定のマーカー（[[user]]）を使うため、名前を変えても過去の発言の扱いは変わりません。古い記録に名前で残っている発言も、以前使っていた名前を覚えているので、復元時にあなたの発言として読みます。")}</p>
              <div className="pref-row">
                <span className="dim small">{t("現在の表示")}</span>
                <span className="account"><UserAvatar label={userDisplayName(ui)} src={avatars[USER_AVATAR_ID]} frame={avatarFrames[USER_AVATAR_ID]} /> {userDisplayName(ui)}{t("（ローカル）")}</span>
              </div>
            </>
          )}

          {section === "agents" && (
            <>
              <p className="dim small">{t("エージェントは、アダプターの上で動く実行単位です。同じアダプターから複数のエージェントを作って、モデルや役割を分けて使えます。承認ポリシーは即時反映され、モデル・effort・コマンド実行の設定は作成済みセッションでも次のターンから反映されます。人格設定は次に作るセッションから反映されます。資格情報やアイコンなど、アダプター自体の設定は「アダプター」側にあります。")}</p>
              {adapters.flatMap((a) => {
                const rows: { id: string; instance?: AgentInstance }[] = [
                  ...(ui.agentRemoved?.includes(a.id) ? [] : [{ id: a.id }]),
                  ...(ui.agents ?? []).filter((i) => i.adapterId === a.id).map((i) => ({ id: i.id, instance: i })),
                ];
                return rows.map(({ id, instance }) => {
                  const d = describes[a.id];
                  const pref = ui.agentPrefs?.[id] ?? {};
                  const models = d?.models ?? [];
                  const selected = models.find((m) => m.id === pref.model);
                  const efforts = selected?.efforts ?? [];
                  const caps = d?.capabilities ?? {};
                  const capOn = Object.keys(CAP_LABELS).filter((k) => caps[k] === true);
                  const confinement = (typeof d?.limits?.execConfinement === "string" ? d.limits.execConfinement : "none");
                  const displayName = instance?.name ?? ui.agentNames?.[id] ?? a.name;
                  const isRestartPending = Boolean(restartPendingAdapters[a.id]);
                  return (
                    <div key={id} className={`agent-pref ${ui.agentOff?.[id] ? "off" : ""}`}>
                      <div className="agent-pref-head">
                        <span className="thread-dot" style={{ background: AGENT_COLORS[a.id] ?? "#666" }} />
                        <strong>{displayName}</strong>
                        <span className="agent-id">ID: {id}</span>
                        {instance && <span className="dim small">{tf("アダプター: {name}", { name: `${a.name} (${a.id})` })}</span>}
                        <span className="dim small">{d ? `${d.route ?? d.adapter?.route ?? ""} / ${d.authKind ?? d.adapter?.authKind ?? ""}` : t("describe 取得中…")}</span>
                        {isRestartPending && (
                          <span className="restart-pending-badge">{t("反映待ち（応答終了後に再起動して反映）")}</span>
                        )}
                        <label className="agent-onoff" title={t("OFF の間はスレッドに参加せず、通知も届きません")}>
                          <input type="checkbox" checked={!ui.agentOff?.[id]} onChange={(e) => setUi((prev) => ({ ...prev, agentOff: { ...(prev.agentOff ?? {}), [id]: !e.target.checked } }))} />
                          {t("有効")}
                        </label>
                        {instance && (
                          <button className="mini" onClick={() => removeInstance(instance)}>{t("このエージェントを削除")}</button>
                        )}
                        {!instance && (
                          <button className="mini" onClick={() => { void removeDefaultAgent(a); }}>{t("このエージェントを削除")}</button>
                        )}
                        <button className="mini" onClick={() => setDetailOpen((prev) => ({ ...prev, [id]: !prev[id] }))}>{detailOpen[id] ? t("詳細設定 ▾") : t("詳細設定 ▸")}</button>
                      </div>
                      {detailOpen[id] && (
                      <>
                      {isRestartPending && (
                        <div className="gh-notice restart-pending-notice">
                          <span>{t("反映待ち（応答終了後に再起動して反映）")}</span>
                          <span className="dim small">{t("変更を保存しました。応答中のセッションが終了すると自動的に再起動して反映されます。")}</span>
                        </div>
                      )}
                      {capOn.length > 0 && (
                        <div className="cap-chips">{capOn.map((k) => <span key={k} className="cap-chip">{t(CAP_LABELS[k])}</span>)}</div>
                      )}
                      {caps.orchestration === false && (
                        <div className="cap-chips"><span className="cap-chip solo">{t("単独利用のみ（オーケストレーション不可）")}</span></div>
                      )}
                      <div className="pref-row">
                        <span className="dim small">{t("表示名")}</span>
                        <input value={instance ? (instance.name ?? "") : (ui.agentNames?.[id] ?? "")} placeholder={a.name}
                          onChange={(e) => {
                            const v = e.target.value;
                            if (instance) { setInstanceName(instance, v); return; }
                            setUi((prev) => {
                              const names = { ...(prev.agentNames ?? {}) };
                              if (v.trim()) names[id] = v; else delete names[id];
                              return { ...prev, agentNames: names };
                            });
                          }} />
                      </div>
                      <div className="pref-row">
                        <span className="dim small">{t("アイコン")}</span>
                        <AgentAvatar id={id} label={displayName} avatars={avatars} frames={avatarFrames} />
                        <button className="mini" onClick={() => void changeAvatar(id)}>{t("変更")}</button>
                        {avatars[id] && <button className="mini" onClick={() => setAvatarEditId(id)}>{t("調整")}</button>}
                        {avatars[id] && <button className="mini" onClick={() => void resetAvatar(id)}>{t("既定に戻す")}</button>}
                      </div>
                      <div className="pref-row">
                        <span className="dim small">{t("モデル")}</span>
                        <select value={pref.model ?? ""} disabled={models.length === 0}
                          onChange={(e) => setPref(id, { model: e.target.value || undefined, effort: undefined })}>
                          <option value="">{t("アダプター既定")}</option>
                          {models.map((m) => <option key={m.id} value={m.id}>{m.label ?? m.id}</option>)}
                        </select>
                      </div>
                      <div className="pref-row">
                        <span className="dim small">effort</span>
                        <select value={pref.effort ?? ""} disabled={efforts.length === 0}
                          onChange={(e) => setPref(id, { effort: e.target.value || undefined })}>
                          <option value="">{t("アダプター既定")}</option>
                          {efforts.map((ef) => <option key={ef} value={ef}>{ef}</option>)}
                        </select>
                      </div>
                      {caps.soul === true && (
                        <div className="pref-row">
                          <span className="dim small">{t("人格設定")}</span>
                          <textarea rows={4} style={{ flex: 1, resize: "vertical" }} value={pref.soul ?? ""} placeholder={t("口調や性格など、このエージェントの人格（soul）。次に作るセッションから反映されます")} onChange={(e) => setPref(id, { soul: e.target.value || undefined })} />
                        </div>
                      )}
                      <div className="pref-row">
                        <span className="dim small">{t("承認ポリシー")}</span>
                        <select value={pref.approval ?? "ask"}
                          onChange={(e) => setPref(id, { approval: e.target.value })}>
                          <option value="ask">{t("毎回確認")}</option>
                          <option value="auto-files">{t("ファイル変更は自動")}</option>
                          <option value="auto-all">{t("すべて自動")}</option>
                        </select>
                      </div>
                      <div className="pref-row">
                        <span className="dim small">{t("コマンド実行")}</span>
                        <label className="setting-row">
                          <input type="checkbox" checked={pref.execAllow === true}
                            onChange={(e) => {
                              const on = e.target.checked;
                              if (on && confinement !== "cwd") {
                                if (pendingExecConfirmRef.current.has(id)) return;
                                pendingExecConfirmRef.current.add(id);
                                void (async () => {
                                  try {
                                    const ok = await confirm({
                                      title: t("コマンド実行を許可"),
                                      message:
                                        `${tf("{name} はコマンドの影響を作業フォルダ内に閉じ込められません（execConfinement=none）。", { name: a.name })}\n` +
                                        `${t("有効にすると、コマンドが承認なしにあなたの権限でそのまま実行されます（フォルダ外・ネットワークにも影響し得ます）。")}\n` +
                                        t("本当に有効にしますか？"),
                                      confirmLabel: t("有効にする"),
                                      cancelLabel: t("キャンセル"),
                                      danger: true,
                                    });
                                    if (ok && mountedRef.current) setPref(id, { execAllow: true });
                                  } finally {
                                    pendingExecConfirmRef.current.delete(id);
                                  }
                                })();
                                return;
                              }
                              setPref(id, { execAllow: on });
                            }} />
                          {t("承認なしで実行（exec=allow）")}
                        </label>
                      </div>
                      {d && (
                        <p className={confinement === "cwd" ? "dim small" : "warn-text small"}>
                          {confinement === "cwd"
                            ? t("コマンドの閉じ込め：作業フォルダ内に閉じ込められます")
                            : t("コマンドの閉じ込め：不可（execConfinement=none）— コマンドはあなたの権限でそのまま動きます")}
                        </p>
                      )}
                      </>
                      )}
                    </div>
                  );
                });
              })}
              {adapters.length === 0 && <p className="dim">{t("アダプターを読み込み中…")}</p>}
              <div className="agent-pref">
                <div className="agent-pref-head"><strong>{t("エージェントを追加")}</strong></div>
                <p className="dim small">{t("接続方式（アダプター）を選んでエージェントを作ります。作ったエージェントはスレッドの参加者や DM の相手として、既存のエージェントと同じように使えます。")}</p>
                <div className="pref-row">
                  <span className="dim small">{t("アダプター")}</span>
                  <select value={addAgent.adapterId || adapters[0]?.id || ""} onChange={(e) => setAddAgent((p) => ({ ...p, adapterId: e.target.value }))}>
                    {adapters.map((a) => <option key={a.id} value={a.id}>{a.name}（{a.id}）</option>)}
                  </select>
                </div>
                <div className="pref-row">
                  <span className="dim small">{t("表示名")}</span>
                  <input value={addAgent.name} placeholder={t("例: OpenCode（レビュー用）")} onChange={(e) => setAddAgent((p) => ({ ...p, name: e.target.value }))} />
                </div>
                <div className="pref-row">
                  <button className="primary" disabled={adapters.length === 0} onClick={addInstance}>{t("追加する")}</button>
                  {onOpenHireModal && (
                    <button type="button" onClick={onOpenHireModal}>{t("雇用画面で追加…")}</button>
                  )}
                </div>
              </div>
            </>
          )}

          {section === "plugins" && (
            <>
              {!pluginPage && (
                <>
                  <label>{t("AIアダプター")}</label>
                  <p className="dim small">{t("アダプターはエージェントの接続方式です。資格情報など接続自体の設定は、各アダプターの専用ページで行います。")}</p>
                  {adapters.map((a) => {
                    const d = describes[a.id];
                    const isRestartPending = Boolean(restartPendingAdapters[a.id]);
                    return (
                      <div key={a.id} className="agent-pref">
                        <div className="agent-pref-head">
                          <span className="thread-dot" style={{ background: AGENT_COLORS[a.id] ?? "#666" }} />
                          <strong>{a.name}</strong>
                          <span className="agent-id">ID: {a.id}</span>
                          <span className="dim small">{d ? `${d.route ?? d.adapter?.route ?? ""} / ${d.authKind ?? d.adapter?.authKind ?? ""}` : t("describe 取得中…")}</span>
                          {isRestartPending && (
                            <span className="restart-pending-badge">{t("反映待ち（応答終了後に再起動して反映）")}</span>
                          )}
                          <div className="agent-pref-actions">
                            <button className="mini" onClick={() => setPluginPage({ kind: "agent", id: a.id })}>{t("設定を開く")}</button>
                          </div>
                        </div>
                        <p className="dim small">
                          {t("モデル")} {d?.models?.length ?? 0} {t("件")}
                          {(a.credentials ?? []).length > 0 ? ` · ${tf("資格情報 {n} 件", { n: (a.credentials ?? []).length })}` : ""}
                        </p>
                        {isRestartPending && (
                          <div className="gh-notice restart-pending-notice">
                            <span>{t("反映待ち（応答終了後に再起動して反映）")}</span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {adapters.length === 0 && <p className="dim">{t("アダプターを読み込み中…")}</p>}
                  {adapters.length > 0 && <AcpAgentSettings adapters={adapters} onAdded={reloadAgents} />}
                  <label className="adapter-sec-label">{t("インストール済みの意思決定アダプター")}</label>
                  <p className="dim small">{t("意思決定アダプターを有効にすると、共有スレッドの新着通知をそのアダプターが一次判定し、返信が要りそうな相手にだけ通知します（同時に1つのみ有効。すべて無効のときは全員に通知します）。資格情報などの設定は、各アダプターの専用ページで行います。")}</p>
                  {decisionAdapters.map((m) => {
                    const active = ui.decisionAdapter === m.id;
                    const usable = isDecisionUsable(m, decisionCredState);
                    const setKeys = decisionCredState?.adapters[m.id]?.setKeys ?? [];
                    const credCount = m.credentials.length;
                    const setCount = m.credentials.filter((c) => setKeys.includes(c.key)).length;
                    return (
                      <div key={m.id} className={`agent-pref ${active ? "active-adapter" : ""}`}>
                        <div className="agent-pref-head">
                          <span className="thread-dot" style={{ background: active ? (usable ? "var(--ok)" : "#e5b83b") : "#666" }} />
                          <strong>{m.name}</strong>
                          <span className="agent-id">ID: {m.id}</span>
                          <span className="dim small">{`${m.protocol ?? m.transport.type} / ${m.transport.auth ?? m.transport.type}`}</span>
                          <div className="agent-pref-actions">
                            <label className="agent-onoff" title={t("有効にすると、共有スレッドの新着通知を一次判定します（同時に1つのみ有効）")}>
                              <input
                                type="checkbox"
                                checked={active}
                                onChange={(e) => selectDecisionAdapter(e.target.checked ? m.id : "")}
                              />
                              {active ? t("有効") : t("無効")}
                            </label>
                            <button className="mini" onClick={() => setPluginPage({ kind: "decision", id: m.id })}>{t("設定を開く")}</button>
                          </div>
                        </div>
                        <p className="dim small">
                          {currentLang() === "en"
                            ? `Model: ${m.transport.model}${credCount > 0 ? ` · Credentials: ${credCount} (${setCount}/${credCount} configured)` : ""}${active && !usable ? " · Inactive (credentials missing)" : ""}`
                            : `モデル: ${m.transport.model}${credCount > 0 ? ` ・ 資格情報 ${credCount} 件（設定済み ${setCount}/${credCount}）` : ""}${active && !usable ? " ・ 資格情報が未設定のため未稼働" : ""}`}
                        </p>
                      </div>
                    );
                  })}
                  {decisionAdapters.length === 0 && <p className="dim small">{t("インストール済みの意思決定アダプターはありません。")}</p>}
                  {decisionAdapters.length > 0 && renderDecisionPeerSync()}
                </>
              )}
              {pluginPage?.kind === "decision" && (() => {
                const m = decisionAdapters.find((x) => x.id === pluginPage.id);
                if (!m) return <button className="mini" onClick={() => setPluginPage(null)}>{t("← アダプター一覧へ")}</button>;
                const active = ui.decisionAdapter === m.id;
                const usable = isDecisionUsable(m, decisionCredState);
                const adapterCred = decisionCredState?.adapters[m.id];
                return (
                  <>
                    <button className="mini" onClick={() => setPluginPage(null)}>{t("← アダプター一覧へ")}</button>
                    <div className="agent-pref" style={{ marginTop: 10 }}>
                      <div className="agent-pref-head">
                        <span className="thread-dot" style={{ background: active ? (usable ? "var(--ok)" : "#e5b83b") : "#666" }} />
                        <strong>{m.name}</strong>
                        <span className="agent-id">ID: {m.id}</span>
                        <span className="dim small">{`${m.protocol ?? m.transport.type} / ${m.transport.auth ?? m.transport.type}`}</span>
                      </div>
                      <div className="pref-row">
                        <span className="dim small">{t("利用状態")}</span>
                        <label className="setting-row">
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={(e) => selectDecisionAdapter(e.target.checked ? m.id : "")}
                          />
                          {active
                            ? (usable ? t("有効（現在この意思決定アダプターを使用中）") : t("有効（資格情報が未設定のため未稼働）"))
                            : t("この意思決定アダプターを有効にする")}
                        </label>
                      </div>
                      {m.credentials.map((c) => {
                        const isSet = (adapterCred?.setKeys ?? []).includes(c.key);
                        const publicVal = !c.secret ? (adapterCred?.publicValues?.[c.key] ?? "") : "";
                        const inputKey = `${m.id}:${c.key}`;
                        const hasDraft = inputKey in decisionInputs;
                        const val = c.secret ? (decisionInputs[inputKey] ?? "") : (hasDraft ? decisionInputs[inputKey] : publicVal);
                        const saveDisabled = !val.trim() || (!c.secret && isSet && val.trim() === publicVal);
                        return (
                          <div className="pref-row" key={c.key}>
                            <span className="dim small">{c.label}{isSet ? `（${t("設定済み")}）` : ""}</span>
                            <input
                              type={c.secret ? "password" : "text"}
                              value={val}
                              placeholder={c.secret ? (isSet ? t("設定済み（変更する場合のみ入力）") : t("未設定")) : (publicVal || t("未設定"))}
                              onChange={(e) => setDecisionInputs((prev) => ({ ...prev, [inputKey]: e.target.value }))}
                              style={{ flex: 1, minWidth: 0 }}
                            />
                            <button className="mini" disabled={saveDisabled} onClick={() => {
                              const toSave = val.trim();
                              if (!toSave) return;
                              void invoke("set_decision_creds", { adapterId: m.id, values: { [c.key]: toSave } })
                                .then(() => {
                                  setDecisionInputs((prev) => { const n = { ...prev }; delete n[inputKey]; return n; });
                                  return onRefreshDecisionCredState();
                                })
                                .then(() => autoPushDecisionToOnlinePeers(m.id))
                                .catch(() => undefined);
                            }}>{t("保存")}</button>
                            {isSet && (
                              <button className="mini" onClick={() => {
                                void invoke("set_decision_creds", { adapterId: m.id, values: { [c.key]: "" } })
                                  .then(() => {
                                    setDecisionInputs((prev) => { const n = { ...prev }; delete n[inputKey]; return n; });
                                    return onRefreshDecisionCredState();
                                  })
                                  .catch(() => undefined);
                              }}>{t("削除")}</button>
                            )}
                          </div>
                        );
                      })}
                      <div className="pref-row">
                        <span className="dim small">{t("プロトコル")}</span>
                        <span className="dim small">{m.protocol || m.transport.type}</span>
                      </div>
                      <div className="pref-row">
                        <span className="dim small">{t("モデル")}</span>
                        <span className="dim small mono">{m.transport.model}</span>
                      </div>
                      <div className="pref-row">
                        <span className="dim small">{t("エンドポイント")}</span>
                        <span className="dim small mono" style={{ wordBreak: "break-all" }}>{m.transport.url}</span>
                      </div>
                      {m.version && (
                        <div className="pref-row">
                          <span className="dim small">{t("バージョン")}</span>
                          <span className="dim small">{m.version}</span>
                        </div>
                      )}
                      <p className="dim small">{t("意思決定アダプターを選ぶと、共有スレッドの新着通知をそのアダプターが一次判定し、返信が要りそうな相手にだけ通知します。対象はアダプター単位で決まります（Claude Code・Codex・Antigravity など。追加したエージェントもそのアダプターの対象に含まれます）。キュー型・リモート中継アダプターは常にそのまま通知します。メンションされた相手には必ず通知し、判定に失敗した場合は全員に通知します。資格情報はローカルに安全に保存され、必要に応じてペアリング済みの Tailnet リモート PC と同期できます。")}</p>
                    </div>
                    {renderDecisionPeerSync(m.id)}
                  </>
                );
              })()}
              {pluginPage?.kind === "agent" && (() => {
                const a = adapters.find((x) => x.id === pluginPage.id);
                if (!a) return <button className="mini" onClick={() => setPluginPage(null)}>{t("← アダプター一覧へ")}</button>;
                const d = describes[a.id];
                const caps = d?.capabilities ?? {};
                const capOn = Object.keys(CAP_LABELS).filter((k) => caps[k] === true);
                const confinement = (typeof d?.limits?.execConfinement === "string" ? d.limits.execConfinement : "none");
                const isRestartPending = Boolean(restartPendingAdapters[a.id]);
                return (
                  <>
                    <button className="mini" onClick={() => setPluginPage(null)}>{t("← アダプター一覧へ")}</button>
                    <div className="agent-pref" style={{ marginTop: 10 }}>
                      <div className="agent-pref-head">
                        <span className="thread-dot" style={{ background: AGENT_COLORS[a.id] ?? "#666" }} />
                        <strong>{a.name}</strong>
                        <span className="agent-id">ID: {a.id}</span>
                        <span className="dim small">{d ? `${d.route ?? d.adapter?.route ?? ""} / ${d.authKind ?? d.adapter?.authKind ?? ""}` : t("describe 取得中…")}</span>
                        {isRestartPending && (
                          <span className="restart-pending-badge">{t("反映待ち（応答終了後に再起動して反映）")}</span>
                        )}
                      </div>
                      {isRestartPending && (
                        <div className="gh-notice restart-pending-notice" style={{ marginTop: 8, marginBottom: 8 }}>
                          <strong>{t("反映待ち（応答終了後に再起動して反映）")}</strong>
                          <span className="dim small">{t("変更を保存しました。応答中のセッションが終了すると自動的に再起動して反映されます。")}</span>
                        </div>
                      )}
                      {capOn.length > 0 && (
                        <div className="cap-chips">{capOn.map((k) => <span key={k} className="cap-chip">{t(CAP_LABELS[k])}</span>)}</div>
                      )}
                      {caps.orchestration === false && (
                        <div className="cap-chips"><span className="cap-chip solo">{t("単独利用のみ（オーケストレーション不可）")}</span></div>
                      )}
                      {ui.agentRemoved?.includes(a.id) && (
                        <div className="pref-row">
                          <span className="dim small">{t("この アダプターの既定エージェントは削除済みです（エージェント一覧に出ません）")}</span>
                          <button className="mini" onClick={() => restoreDefaultAgent(a.id)}>{t("既定エージェントを復元する")}</button>
                        </div>
                      )}
                      {(a.credentials ?? []).map((c) => {
                        const isSet = (credState[a.id] ?? []).includes(c.key);
                        const inputKey = `${a.id}:${c.key}`;
                        return (
                          <div className="pref-row" key={c.key}>
                            <span className="dim small">{c.label || c.key}</span>
                            <input type={c.secret ? "password" : "text"} value={credInputs[inputKey] ?? ""} placeholder={isSet ? t("設定済み（変更する場合のみ入力）") : t("未設定")}
                              onChange={(e) => setCredInputs((prev) => ({ ...prev, [inputKey]: e.target.value }))} />
                            <button className="mini" disabled={!(credInputs[inputKey] ?? "").trim()} onClick={() => {
                              void invoke<{ ok?: boolean; restartPending?: boolean }>("set_adapter_credentials", { adapterId: a.id, values: { [c.key]: (credInputs[inputKey] ?? "").trim() } })
                                .then((res) => {
                                  setCredInputs((prev) => { const n = { ...prev }; delete n[inputKey]; return n; });
                                  onRestartPendingChange(a.id, Boolean(res?.restartPending));
                                  refreshCredState();
                                })
                                .catch(() => undefined);
                            }}>{t("保存")}</button>
                            {isSet && (
                              <button className="mini" onClick={() => {
                                void invoke<{ ok?: boolean; restartPending?: boolean }>("set_adapter_credentials", { adapterId: a.id, values: { [c.key]: "" } })
                                  .then((res) => {
                                    onRestartPendingChange(a.id, Boolean(res?.restartPending));
                                    refreshCredState();
                                  })
                                  .catch(() => undefined);
                              }}>{t("削除")}</button>
                            )}
                          </div>
                        );
                      })}
                      {a.cliSelectable && (() => {
                        const configured = cliPathState[a.id] ?? null;
                        const draft = cliPathInputs[a.id] !== undefined ? cliPathInputs[a.id] : (configured ?? "");
                        const resolved = d?.cli?.resolved ?? null;
                        const found = d?.cli?.found === true;
                        const busy = Boolean(cliPathBusy[a.id]);
                        const dirty = draft.trim() !== (configured ?? "");
                        return (
                          <>
                            <div className="pref-row">
                              <span className="dim small">{t("CLI パス")}</span>
                              <input
                                type="text"
                                className="mono"
                                value={draft}
                                placeholder={t("未指定（自動検出）")}
                                disabled={busy}
                                onChange={(e) => setCliPathInputs((prev) => ({ ...prev, [a.id]: e.target.value }))}
                              />
                              <button
                                className="mini"
                                disabled={busy}
                                onClick={() => {
                                  void invoke<string | null>("pick_file", {
                                    initial: draft.trim() || resolved || null,
                                    title: t("CLI 実行ファイルを選ぶ"),
                                  })
                                    .then((picked) => {
                                      if (picked && mountedRef.current) {
                                        setCliPathInputs((prev) => ({ ...prev, [a.id]: picked }));
                                      }
                                    })
                                    .catch(() => undefined);
                                }}
                              >
                                {t("参照…")}
                              </button>
                              <button
                                className="mini"
                                disabled={busy || !dirty}
                                onClick={() => {
                                  void saveAdapterCliPath(a.id, draft.trim() || null);
                                }}
                              >
                                {t("保存")}
                              </button>
                              {configured && (
                                <button
                                  className="mini"
                                  disabled={busy}
                                  onClick={() => {
                                    void saveAdapterCliPath(a.id, null);
                                  }}
                                >
                                  {t("自動に戻す")}
                                </button>
                              )}
                            </div>
                            {d?.cli && (
                              found && resolved ? (
                                <p className="dim small mono" style={{ wordBreak: "break-all" }}>
                                  {configured ? t("手動指定を使用中:") : t("自動検出:")} {resolved}
                                </p>
                              ) : (
                                <p className="warn-text small">
                                  {configured
                                    ? t("指定されたパスに実行ファイルが見つかりません。パスを確認してください。")
                                    : t("CLI が自動検出できませんでした。「参照…」から実行ファイルを選択してください。")}
                                </p>
                              )
                            )}
                            <p className="dim small">{t("未指定のときは定番のインストール先と PATH から自動検出します。変更を保存するとアダプターが再起動（応答中の場合は応答終了後に再起動）して反映されます。")}</p>
                          </>
                        );
                      })()}
                      {a.custom && (
                        <div className="pref-row">
                          <button className="mini" onClick={() => void removeCustomAgent(a)}>{t("このエージェントを削除…")}</button>
                        </div>
                      )}
                      {a.pluginToggle && (
                        <>
                          <div className="pref-row">
                            <span className="dim small">{t("プラグイン")}</span>
                            <select value={pluginState[a.id]?.enabled ? "on" : "off"} onChange={(e) => {
                              const on = e.target.value === "on";
                              void invoke<{ ok?: boolean; restartPending?: boolean }>("set_adapter_plugins_enabled", { adapterId: a.id, enabled: on })
                                .then((res) => {
                                  onRestartPendingChange(a.id, Boolean(res?.restartPending));
                                  refreshPluginState();
                                })
                                .catch(() => undefined);
                            }}>
                              <option value="off">{t("無効")}</option>
                              <option value="on">{t("有効")}</option>
                            </select>
                            <span className="dim small">{t("利用者のプラグインをこのアダプターで使う")}</span>
                          </div>
                          <p className="dim small">{t("有効にすると、このアダプターのセッションで利用者のプラグイン（フック・スキル等）が有効になります。保存するとアダプターが再起動（応答中の場合は応答終了後に再起動）し、次に送る発言から反映されます。既定は無効です。")}</p>
                          {pluginState[a.id]?.enabled && (describes[a.id]?.plugins ?? []).length > 0 && (
                            <>
                              <p className="dim small">{t("使うプラグインを個別に選べます。変更するとアダプターが再起動（応答中の場合は応答終了後に再起動）し、次に送る発言から反映されます。")}{describes[a.id]?.pluginsNote ?? ""}</p>
                              {(describes[a.id]?.plugins ?? []).map((pl) => {
                                const off = (pluginState[a.id]?.disabled ?? []).includes(pl.id);
                                return (
                                  <div className="pref-row" key={pl.id}>
                                    <span className="dim small">{pl.name}</span>
                                    <label className="agent-onoff">
                                      <input type="checkbox" checked={!off} onChange={(e) => {
                                        const cur = pluginState[a.id]?.disabled ?? [];
                                        const next = e.target.checked ? cur.filter((x) => x !== pl.id) : [...cur, pl.id];
                                        setPluginState((prev) => ({ ...prev, [a.id]: { enabled: prev[a.id]?.enabled ?? false, disabled: next } }));
                                        void invoke<{ ok?: boolean; restartPending?: boolean }>("set_adapter_disabled_plugins", { adapterId: a.id, disabled: next })
                                          .then((res) => {
                                            onRestartPendingChange(a.id, Boolean(res?.restartPending));
                                            refreshPluginState();
                                          })
                                          .catch(() => undefined);
                                      }} />
                                      {off ? t("無効") : t("有効")}
                                    </label>
                                    {pl.configEnabled === false && <span className="dim small">{t("本体側の設定で無効")}</span>}
                                  </div>
                                );
                              })}
                            </>
                          )}
                        </>
                      )}
                      <div className="pref-row">
                        <span className="dim small">{t("アイコン")}</span>
                        <span className="dim small">{t("アイコンはエージェントごとに設定します（「エージェント」側の詳細設定）")}</span>
                      </div>
                      <div className="pref-row">
                        <span className="dim small">{t("モデル")}</span>
                        <span className="dim small">{(d?.models ?? []).length > 0 ? tf("{n} 件。モデルや effort の選択はエージェント側の設定です", { n: (d?.models ?? []).length }) : t("モデル一覧を申告していません")}</span>
                      </div>
                      {d && (
                        <p className={confinement === "cwd" ? "dim small" : "warn-text small"}>
                          {confinement === "cwd"
                            ? t("コマンドの閉じ込め：作業フォルダ内に閉じ込められます")
                            : t("コマンドの閉じ込め：不可（execConfinement=none）— コマンドはあなたの権限でそのまま動きます")}
                        </p>
                      )}
                    </div>
                  </>
                );
              })()}
            </>
          )}
          {section === "remote" && (
            <RemoteSettingsSection
              peerHostConfig={ui.peerHost}
              hostStatus={peerHostStatus}
              hostError={peerHostError}
              tailnetInfo={tailnetInfo}
              tailscaleServe={tailscaleServe}
              tailscaleServeError={tailscaleServeError}
              defaultMobileWebUrl={MOBILE_WEB_URL}
              remotePeers={ui.remotePeers ?? []}
              remoteStates={remoteStates}
              isEn={currentLang() === "en"}
              onRefreshTailnet={onRefreshTailnet}
              onRefreshTailscaleServe={onRefreshTailscaleServe}
              onEnableTailscaleServe={onEnableTailscaleServe}
              onDisableTailscaleServe={onDisableTailscaleServe}
              onToggleHostEnabled={onTogglePeerHostEnabled}
              onToggleHostAutoPair={onTogglePeerHostAutoPair}
              onUpdateHostConfig={(patch) =>
                setUi((prev) => ({
                  ...prev,
                  peerHost: { ...(prev.peerHost ?? {}), ...patch },
                }))
              }
              onApplyHostRestart={onApplyPeerHostRestart}
              onCreatePairCode={onCreatePeerHostPairCode}
              onDisconnectHostDevice={onDisconnectPeerHostDevice}
              onRevokeHostDevice={onRevokePeerHostDevice}
              onAddPeer={onAddRemotePeer}
              onTogglePeerEnabled={onToggleRemotePeerEnabled}
              onReconnectPeer={onReconnectRemotePeer}
              onRenamePeer={onRenameRemotePeer}
              onRemovePeer={onRemoveRemotePeer}
              t={t}
            />
          )}

          {section === "mcp" && <McpSettings />}
          {section === "automations" && <AutomationSettings ui={ui} setUi={setUi} {...automations} />}

          {section === "data" && (() => {
            const wtItems = wtAudit?.items ?? [];
            const flaggedItems = wtItems.filter((it) => it.reasons.length > 0);
            return (
              <>
                <p>{tf("プロジェクト {projects} 件 / スレッド {threads} 件（この端末のブラウザ保存領域に保持）", { projects: ui.projects.length, threads: ui.chats.length })}</p>
                <div className="agent-pref">
                  <div className="agent-pref-head">
                    <strong>{t("Worktree の棚卸し")}</strong>
                    <span className="dim small">
                      {wtAudit ? tf("全 {n} 件（要整理 {flagged} 件）", { n: wtItems.length, flagged: flaggedItems.length }) : ""}
                    </span>
                    <div className="agent-pref-actions">
                      {flaggedItems.length > 0 && (
                        <button
                          type="button"
                          className="mini"
                          disabled={wtLoading || wtBusy !== null}
                          onClick={() => { void discardAllFlaggedWorktrees(); }}
                        >
                          {wtBusy === "__all__" ? t("削除中…") : `${t("要整理を一括破棄")} (${flaggedItems.length})`}
                        </button>
                      )}
                      <button
                        type="button"
                        className="mini"
                        disabled={wtLoading || wtBusy !== null}
                        onClick={() => { void loadWorktreeAudit(); }}
                      >
                        {wtLoading ? t("スキャン中…") : t("再スキャン")}
                      </button>
                    </div>
                  </div>
                  <p className="dim small">
                    {t("作成から 3 日超え・履歴が孤児化した worktree・管理外の孤児フォルダを検出します。自動削除はせず、内容を確認してから破棄できます。")}
                  </p>
                  {wtError && <div className="gh-notice err">{wtError}</div>}
                  {!wtLoading && wtAudit && wtItems.length === 0 && (
                    <p className="dim small">{t("残留 worktree や孤児フォルダはありません。")}</p>
                  )}
                  {wtItems.map((item) => {
                    const key = item.sessionId ?? item.path;
                    return (
                      <div key={key} className="pref-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 4, paddingTop: 6, borderTop: "1px solid var(--line)" }}>
                        <div className="agent-pref-head">
                          <strong className="mono" style={{ fontSize: "0.9em" }}>{item.branch}</strong>
                          {item.reasons.map((r) => (
                            <span key={r} className="cap-chip solo">{auditReasonLabel(r)}</span>
                          ))}
                          <div className="agent-pref-actions">
                            {item.exists && (
                              <button type="button" className="mini" onClick={() => openFolderWithToast(item.path)}>
                                {t("フォルダを開く")}
                              </button>
                            )}
                            <button
                              type="button"
                              className="mini"
                              disabled={wtBusy !== null}
                              onClick={() => { void discardAuditItem(item); }}
                            >
                              {wtBusy === key ? t("削除中…") : t("破棄")}
                            </button>
                          </div>
                        </div>
                        <div className="dim small">
                          {item.ageDays > 0 ? tf("{n}日前", { n: item.ageDays }) : t("本日作成")}
                          {` · ${tf("未コミット {n} 件", { n: item.uncommittedCount })}`}
                          {item.ahead > 0 ? ` · ${tf("未マージコミット {n} 件", { n: item.ahead })}` : ""}
                        </div>
                        {item.files.length > 0 && (
                          <div className="dim small mono" style={{ wordBreak: "break-all" }}>
                            {item.files.slice(0, 5).join(", ")}{item.uncommittedCount > 5 ? ` ${tf("ほか {n} 件", { n: item.uncommittedCount - 5 })}` : ""}
                          </div>
                        )}
                        <div className="dim small mono" style={{ wordBreak: "break-all" }}>{item.path}</div>
                      </div>
                    );
                  })}
                </div>
                {damagedState && (
                  <>
                    <label>{t("読み込めなかった保存データ")}</label>
                    <p className="dim small">{t("前回の起動時に読み込めなかったデータを保管しています。コピーして控えたあと、削除できます。")}</p>
                    <div className="agent-pref-actions">
                      <button type="button" className="mini" onClick={() => copyTextWithToast(damagedState)}>{t("データをコピー")}</button>
                      <button type="button" className="mini" onClick={() => {
                        void confirm({
                          title: t("保管データを削除"), message: t("読み込めなかった保存データを削除しますか？元に戻せません。"),
                          confirmLabel: t("削除する"), cancelLabel: t("キャンセル"), danger: true,
                        }).then((ok) => { if (ok) { localStorage.removeItem(damagedKey(STORE_KEY)); setDamagedState(null); } });
                      }}>{t("削除")}</button>
                    </div>
                  </>
                )}
                <label>{t("UI設定の初期化")}</label>
                <p className="dim small">{t("テーマ・レイアウト・プロジェクトとスレッドの一覧・エージェント設定を初期状態に戻します。プロジェクトのフォルダやファイル自体は消えません。")}</p>
                {resetArm
                  ? <button className="danger-btn" onClick={() => { localStorage.removeItem(STORE_KEY); location.reload(); }}>{t("本当に初期化して再読み込み")}</button>
                  : <button onClick={() => setResetArm(true)}>{t("UI設定を初期化…")}</button>}
              </>
            );
          })()}

          {section === "shortcuts" && (
            <>
              {shortcutList(IS_MAC).map((group) => (
                <React.Fragment key={group.title}>
                  <label>{t(group.title)}</label>
                  <dl className="shortcut-list">
                    {group.items.map((item) => (
                      <div key={item.keys}><dt>{t(item.label)}</dt><dd><kbd>{item.keys}</kbd></dd></div>
                    ))}
                  </dl>
                </React.Fragment>
              ))}
              {!IS_MAC && <p className="dim small">{t("ターミナルの操作中は、Ctrl+K と Ctrl+Shift+J 以外のショートカットはシェルに渡されます。")}</p>}
            </>
          )}
          {section === "about" && (
            <>
              <p><strong>AURQIS</strong> {t("バージョン")} {updaterState.currentVersion}</p>
              <div className="agent-pref update-card">
                <div className="agent-pref-head">
                  <strong>{t("アップデート")}</strong>
                  <span className={`update-badge st-${updaterState.status}`}>
                    {updaterStatusLabel(updaterState)}
                  </span>
                  <div className="agent-pref-actions">
                    <button
                      type="button"
                      className="mini"
                      disabled={updaterState.status === "checking" || updaterState.status === "downloading" || updaterState.status === "installing"}
                      onClick={() => { void onCheckForUpdates(); }}
                    >
                      {updaterState.status === "checking" ? t("確認中…") : t("アップデートを確認")}
                    </button>
                  </div>
                </div>
                <p className="dim small">{t("起動中は 1 時間ごとに自動でアップデートを確認します")}</p>
                <div className="pref-row">
                  <span className="dim small">{t("最終確認")}</span>
                  <span className="dim small">
                    {updaterState.lastCheckedAt
                      ? new Date(updaterState.lastCheckedAt).toLocaleString(currentLang() === "en" ? "en-US" : "ja-JP")
                      : t("未確認")}
                  </span>
                </div>
                {(!updaterState.configured || updaterState.status === "unconfigured") && (
                  <div className="gh-notice muted update-notice">
                    {t("自動アップデートを有効にするには、署名公開鍵（pubkey）を設定してください。")}
                  </div>
                )}
                {updaterState.status === "error" && updaterState.error && (
                  <div className="gh-notice err update-notice">
                    {updaterState.error}
                  </div>
                )}
                {updaterState.availableVersion && (
                  <div className="update-avail-box">
                    <div className="update-avail-head">
                      <strong>v{updaterState.availableVersion}</strong>
                      {updaterState.releaseDate && (
                        <span className="dim small">
                          {formatUpdaterReleaseDate(updaterState.releaseDate)}
                        </span>
                      )}
                    </div>
                    {updaterState.releaseNotes && (
                      <pre className="update-notes">{updaterState.releaseNotes}</pre>
                    )}
                    {(updaterState.status === "downloading" || updaterState.status === "installing") && (
                      <div className="update-progress-wrap">
                        <div className="update-progress-bar">
                          <div
                            className={`update-progress-fill${updaterState.status === "installing" || updaterState.totalBytes == null ? " indet" : ""}`}
                            style={{
                              width: updaterState.status === "installing"
                                ? "100%"
                                : updaterState.totalBytes && updaterState.totalBytes > 0
                                  ? `${Math.min(100, Math.round((updaterState.downloadedBytes / updaterState.totalBytes) * 100))}%`
                                  : "45%",
                            }}
                          />
                        </div>
                        <div className="update-progress-meta dim small">
                          <span>
                            {updaterState.status === "installing"
                              ? t("インストール中…")
                              : t("ダウンロード中…")}
                          </span>
                          <span>
                            {updaterState.totalBytes && updaterState.totalBytes > 0
                              ? `${Math.min(100, Math.round((updaterState.downloadedBytes / updaterState.totalBytes) * 100))}% (${formatUpdaterBytes(updaterState.downloadedBytes)} / ${formatUpdaterBytes(updaterState.totalBytes)})`
                              : formatUpdaterBytes(updaterState.downloadedBytes)}
                          </span>
                        </div>
                      </div>
                    )}
                    <div className="pref-row">
                      <button
                        type="button"
                        className="update-install-btn"
                        disabled={updaterState.status === "downloading" || updaterState.status === "installing"}
                        onClick={() => { void onInstallUpdateAndRestart(); }}
                      >
                        {updaterState.status === "downloading"
                          ? t("ダウンロード中…")
                          : updaterState.status === "installing"
                            ? t("インストール中…")
                            : t("ダウンロードして再起動")}
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <p className="dim small">{tf("接続中のアダプター：{names}", { names: adapters.map((a) => a.name).join(", ") || t("読み込み中…") })}</p>
              <p className="dim small">{t("プロジェクトフォルダの既定値はホームディレクトリです（設定 ＞ 一般 の「規定のフォルダ」で変更可）。セッション対応表はアプリデータ内の sessions.json に保存され、再起動後に resume で引き継がれます。")}</p>
              <p className="dim small">{t("AURQIS は、複数の AI コーディングエージェントと共有スレッドで協働するためのオープンソースのデスクトップ環境です。アダプターはローカルプロセスとして起動し、資格情報やセッション状態はこの端末内にのみ保存されます。")}</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// Participant selection shared by the participants editor and the
// new-thread flow. A standalone-only agent (orchestration === false)
