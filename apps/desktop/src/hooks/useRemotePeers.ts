import { isUntitledThread } from "../stored-text";
import type React from "react";
import { flushSync } from "react-dom";
import { updatePeerProject, type ProjectCommand } from "../remote/projects";
import { t, tf } from "../i18n";
import { showToast } from "../toast";
import { useEffect, useMemo, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  type PeerAgent,
  type PeerChat,
  type PeerClientCachedFramesEntry,
  type PeerClientFrameEvent,
  type PeerClientStatusEvent,
  type PeerConnStatus,
  type PeerHostClientsChangedEvent,
  type PeerHostCommandEvent,
  type PeerHostInfo,
  type PeerHostPairInfo,
  type PeerHostStatus,
  type PeerMsg,
  type PeerSummary,
  type RemoteChatSeed,
  type RemotePeerRuntime,
  type RemoteTarget,
  type RemoteWorkspaceTarget,
  type TailnetInfo,
  type TailscaleServeStatus,
  createEmptyRemoteRuntime,
  makeRemoteWsKey,
} from "../remote/types";
import { buildHostAvatarsSignature } from "../remote/avatars";
import { normalizeParticipantRoles } from "../thread-roles";
import type {
  AdapterInfo,
  AvatarFrame,
  ChatThread,
  DescribeResult,
  Msg,
  PolicyTask,
  UiState,
} from "../types";
import {
  AGENT_FALLBACK_NAMES,
  USER_MARKER,
  adapterIdOf,
  busyKey,
  effectiveAgents,
  parseMentions,
  pendingCount,
  uid,
  userDisplayName} from "../helpers";
import { resolveReplyTargets } from "../thread-roles";
import { appendDecisionLog } from "../context-efficiency";

interface ChatPublication {
  previous?: Msg[];
  sentImages: Set<string>;
  queue: Promise<void>;
  broadcastQueued: boolean;
}

export interface UseRemotePeersParams {
  ui: UiState;
  setUi: (action: React.SetStateAction<UiState>) => void;
  stateRef: React.MutableRefObject<UiState>;
  adapters: AdapterInfo[];
  adaptersRef: React.MutableRefObject<AdapterInfo[]>;
  describes: Record<string, DescribeResult>;
  describesRef: React.MutableRefObject<Record<string, DescribeResult>>;
  busy: Record<string, boolean>;
  busyRef: React.MutableRefObject<Record<string, boolean>>;
  adapterIcons: Record<string, string>;
  adapterIconsRef: React.MutableRefObject<Record<string, string>>;
  displayAvatars: Record<string, string>;
  displayAvatarsRef: React.MutableRefObject<Record<string, string>>;
  avatarFrames: Record<string, AvatarFrame>;
  avatarFramesRef: React.MutableRefObject<Record<string, AvatarFrame>>;
  peerHostStatus: PeerHostStatus | null;
  setPeerHostStatus: React.Dispatch<React.SetStateAction<PeerHostStatus | null>>;
  peerHostStatusRef: React.MutableRefObject<PeerHostStatus | null>;
  setPeerHostError: React.Dispatch<React.SetStateAction<string | null>>;
  setTailnetInfo: React.Dispatch<React.SetStateAction<TailnetInfo | null>>;
  tailscaleServe: TailscaleServeStatus | null;
  setTailscaleServe: React.Dispatch<React.SetStateAction<TailscaleServeStatus | null>>;
  setTailscaleServeError: React.Dispatch<React.SetStateAction<string | null>>;
  hostSubscribedChatsRef: React.MutableRefObject<Map<string, Set<string>>>;
  pushPeerHostAvatarsRef: React.MutableRefObject<(targetConnId?: string | null) => void>;
  setRemoteStates: React.Dispatch<React.SetStateAction<Record<string, RemotePeerRuntime>>>;
  activeRemote: RemoteTarget | null;
  setActiveRemote: React.Dispatch<React.SetStateAction<RemoteTarget | null>>;
  activeRemoteRef: React.MutableRefObject<RemoteTarget | null>;
  setActiveRemoteWs: React.Dispatch<React.SetStateAction<RemoteWorkspaceTarget | null>>;
  setRemoteOpenTabsByWs: React.Dispatch<React.SetStateAction<Record<string, string[]>>>;
  setRemoteActiveTabByWs: React.Dispatch<React.SetStateAction<Record<string, string | null>>>;
  activeRemoteWs: RemoteWorkspaceTarget | null;
  setRemoteInput: (peerId: string, chatId: string, input: string) => void;
  activeRemoteRuntime: RemotePeerRuntime | null;
  activeRemoteChat: PeerChat | null;
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  replyDraft: Msg | null;
  setReplyDraft: React.Dispatch<React.SetStateAction<Msg | null>>;
  credStateCache: React.MutableRefObject<{ at: number; map: Record<string, string[]> }>;
  credStateForSnapshot: () => Promise<Record<string, string[]>>;
  resolveAttachmentDataUrl: (id: string) => Promise<string | undefined>;
  rateLimitsForAgent: (st: UiState, agentId: string) => { windows: { key: string; remaining: number; resetsAt?: number | null }[] } | null;
  chatStatusFor: (st: UiState, c: ChatThread) => { k: string; d?: string };
  participantsOf: (chat: ChatThread) => string[];
  targetsFor: (chat: ChatThread, text: string, replyToAgentId?: string | null) => string[];
  agentName: (id: string) => string;
  deliverDirect: (chat: ChatThread, agentId: string, text: string, meta?: { id?: string | null; at?: number; restored?: boolean }) => void;
  fanoutNotify: (chat: ChatThread, agentIds: string[], extra?: Msg) => void;
  respondApproval: (m: Msg, decision: string) => Promise<void>;
  respondChanges: (
    m: Msg,
    action: "merge" | "discard" | "diff" | "testlog" | "pr",
    remote?: boolean,
    prPayload?: { title: string; body: string; draft: boolean },
  ) => Promise<string | null>;
  respondPolicy: (m: Msg, action: "run" | "cancel") => void;
  updatePolicyTask: (m: Msg, idx: number, patch: Partial<PolicyTask> | null) => void;
  stopChatSessions: (chat: ChatThread) => Promise<void>;
  createChatFromPhone: (projectId: string | null, title?: string, cwd?: string) => ChatThread;
  patchChat: (chatId: string, patch: Partial<ChatThread>) => void;
  setChatArchived: (chatId: string, archived: boolean) => void;
  deleteChat: (chatId: string) => void;
  toggleReaction: (m: Msg, emoji: string) => void;
  ensureDmChat: (agentId: string) => void;
  applyPhoneAgentSettings: (f: Record<string, unknown>) => void;
  activateRemoteChat: (peerId: string, chatId: string, projectIdOverride?: string | null) => void;
  resetAgentSessions: (chatId: string, agentIds: readonly string[], reasonLabel?: string) => void;
  addDecisionLogEntry: (chatId: string, text: string) => void;
  editDecisionLogEntry: (chatId: string, index: number, text: string) => void;
  deleteDecisionLogEntry: (chatId: string, index: number) => void;
  dismissAwaitingDecision: (chatId: string) => void;
}

export function useRemotePeers({
  ui,
  setUi,
  stateRef,
  adapters,
  adaptersRef,
  describes,
  describesRef,
  busy,
  busyRef,
  adapterIcons,
  adapterIconsRef,
  displayAvatars,
  displayAvatarsRef,
  avatarFrames,
  avatarFramesRef,
  peerHostStatus,
  setPeerHostStatus,
  peerHostStatusRef,
  setPeerHostError,
  setTailnetInfo,
  tailscaleServe,
  setTailscaleServe,
  setTailscaleServeError,
  hostSubscribedChatsRef,
  pushPeerHostAvatarsRef,
  setRemoteStates,
  activeRemote,
  setActiveRemote,
  activeRemoteRef,
  setActiveRemoteWs,
  setRemoteOpenTabsByWs,
  setRemoteActiveTabByWs,
  activeRemoteWs,
  setRemoteInput,
  activeRemoteRuntime,
  activeRemoteChat,
  input,
  setInput,
  replyDraft,
  setReplyDraft,
  credStateCache,
  credStateForSnapshot,
  resolveAttachmentDataUrl,
  rateLimitsForAgent,
  chatStatusFor,
  participantsOf,
  targetsFor,
  agentName,
  deliverDirect,
  fanoutNotify,
  respondApproval,
  respondChanges,
  respondPolicy,
  updatePolicyTask,
  stopChatSessions,
  createChatFromPhone,
  patchChat,
  setChatArchived,
  deleteChat,
  toggleReaction,
  ensureDmChat,
  applyPhoneAgentSettings,
  activateRemoteChat,
  resetAgentSessions,
  addDecisionLogEntry,
  editDecisionLogEntry,
  deleteDecisionLogEntry,
  dismissAwaitingDecision,
}: UseRemotePeersParams) {
  const viewKey = JSON.stringify([activeRemoteWs?.peerId, activeRemoteWs?.projectId, activeRemote?.chatId, ui.activeWorkspace, ui.activeChatId]);
  const viewRef = useRef(viewKey);
  viewRef.current = viewKey;
  const latestCreate = useRef("");
  const pendingCreates = useRef(new Map<string, {
    peerId: string; projectId: string | null; origin: string; prompt?: string; onCreated?: (chatId: string) => void; timer: number; resolve: (created: boolean) => void;
  }>());
  const clearPendingCreates = (peerId?: string) => {
    for (const [id, pending] of pendingCreates.current) {
      if (!peerId || pending.peerId === peerId) {
        window.clearTimeout(pending.timer);
        pendingCreates.current.delete(id);
        pending.resolve(false);
      }
    }
  };
  useEffect(() => () => clearPendingCreates(), []);

  const buildPeerSummary = async (): Promise<PeerSummary> => {
    const st = stateRef.current;
    const credSet = await credStateForSnapshot();
    const lastByChat = new Map<string, { text: string; ts: number; agentId?: string | null }>();
    for (let i = st.messages.length - 1; i >= 0; i--) {
      const m = st.messages[i];
      if (lastByChat.has(m.chatId)) continue;
      if (m.kind === "activity") continue;
      const preview = (
        m.text ||
        (m.attachments?.length ? `🖼 ${m.attachments[0].name}` : "") ||
        (m.files?.length ? `📄 ${m.files[0].name}` : "") ||
        m.approval?.summary ||
        m.changes?.shortStat ||
        m.policy?.approach ||
        ""
      ).trim();
      if (!preview) continue;
      lastByChat.set(m.chatId, {
        text: preview.split(USER_MARKER).join(userDisplayName(st)).slice(0, 120),
        ts: m.ts,
        agentId: m.agentId ?? null,
      });
    }
    // Strictly build from LOCAL state only — never re-export remotePeers/remoteStates (prevents A<->B loops).
    return {
      projects: st.projects.map((p) => ({
        id: p.id,
        name: p.name,
        folder: p.folder,
        archived: !!p.archived,
      })),
      chats: st.chats.map((c) => {
        const lastMessage = lastByChat.get(c.id);
        return {
          id: c.id,
          title: c.title,
          projectId: c.projectId ?? null,
          dmAgent: c.dmAgent ?? null,
          cwd: c.cwd,
          role: c.role,
          participants: participantsOf(c),
          ...(c.participantRoles && Object.keys(c.participantRoles).length > 0
            ? { participantRoles: normalizeParticipantRoles(c.participantRoles, participantsOf(c)) }
            : {}),
          ...(c.decisionLog && c.decisionLog.length > 0 ? { decisionLog: c.decisionLog } : {}),
          ...(c.awaitingDecision
            ? {
                awaitingDecision: {
                  ...c.awaitingDecision,
                  summary: c.awaitingDecision.summary.split(USER_MARKER).join(userDisplayName(st)),
                },
              }
            : {}),
          sessionAgents: Object.keys(c.sessions ?? {}),
          pinned: !!c.pinned,
          archived: !!c.archived,
          createdAt: c.createdAt,
          pending: pendingCount(st, c.id),
          status: chatStatusFor(st, c),
          busyAgents: Object.entries(busyRef.current)
            .filter(([k, v]) => v && k.startsWith(`${c.id}:`))
            .map(([k]) => k.slice(c.id.length + 1)),
          ...(lastMessage ? { lastMessage } : {}),
        };
      }),
      agents: effectiveAgents(st, adaptersRef.current).map((e) => {
        const a = adaptersRef.current.find((x) => x.id === adapterIdOf(st, e.id)) ?? e;
        const pref = st.agentPrefs?.[e.id] ?? {};
        const models = describesRef.current[a.id]?.models ?? [];
        const rl = rateLimitsForAgent(st, e.id);
        return {
          id: e.id,
          adapterId: adapterIdOf(st, e.id),
          name: e.name,
          baseName: a.name,
          off: !!st.agentOff?.[e.id],
          model: pref.model ?? null,
          effort: pref.effort ?? null,
          approval: pref.approval ?? "ask",
          execAllow: !!pref.execAllow,
          models: models.map((m) => ({
            id: m.id,
            label: m.label ?? m.id,
            efforts: m.efforts ?? [],
            defaultEffort: m.defaultEffort ?? null,
            isDefault: !!m.isDefault,
          })),
          credentials: (a.credentials ?? []).map((c) => ({
            key: c.key,
            label: c.label,
            secret: !!c.secret,
            set: (credSet[a.id] ?? []).includes(c.key),
          })),
          solo: describesRef.current[a.id]?.capabilities?.orchestration === false,
          rateLimits: rl ? { windows: rl.windows } : null,
        };
      }),
      runs: st.runs ?? {},
      usageTotals: st.usageTotals ?? {},
      contextEfficiency: st.contextEfficiency ?? {},
      rateLimits: st.rateLimits ?? {},
      sessionPrefs: st.sessionPrefs ?? {},
    };
  };

  // The set's identity changes when its chat loses the last subscriber.
  const publications = useRef(new WeakMap<Set<string>, ChatPublication>());
  const serializePeerChatMessages = async (
    fullList: Msg[], selected: Msg[], sentImages?: Set<string>,
  ): Promise<PeerMsg[]> => {
    const dispName = userDisplayName(stateRef.current);
    const filt = (s: string): string => s.split(USER_MARKER).join(dispName);
    const withImgIds = new Set(fullList.filter((m) => m.kind !== "activity").slice(-15).map((m) => m.id));
    return Promise.all(
      selected.map(async (m) => {
        let attachments: PeerMsg["attachments"] | undefined;
        if (m.attachments?.length) {
          const withImages = withImgIds.has(m.id);
          attachments = [];
          for (const a of m.attachments) {
            if (!withImages || sentImages?.has(a.id)) {
              attachments.push({ id: a.id, name: a.name, mime: a.mime });
              continue;
            }
            const dataUrl = await resolveAttachmentDataUrl(a.id);
            if (dataUrl) {
              attachments.push({ id: a.id, name: a.name, mime: a.mime, dataUrl });
            } else {
              attachments.push({ id: a.id, name: a.name, mime: a.mime });
            }
          }
        }
        return {
          id: m.id,
          chatId: m.chatId,
          kind: m.kind,
          text: filt(m.text),
          ts: m.ts,
          ...(m.streaming ? { streaming: true } : {}),
          ...(m.agentId ? { agentId: m.agentId } : {}),
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
          ...(m.approval
            ? {
                approval: {
                  approvalId: m.approval.approvalId,
                  kind: m.approval.kind,
                  summary: filt(m.approval.summary),
                  detail: m.approval.detail ? filt(m.approval.detail) : m.approval.detail,
                  choices: m.approval.choices,
                  decision: m.approval.decision,
                },
              }
            : {}),
          ...(m.changes ? { changes: m.changes } : {}),
          ...(m.changedFiles?.length ? { changedFiles: m.changedFiles, turnId: m.turnId } : {}),
          ...(m.policy ? { policy: { ...m.policy, approach: m.policy.approach ? filt(m.policy.approach) : m.policy.approach } } : {}),
          ...(m.toolStatus ? { toolStatus: m.toolStatus } : {}),
          ...(m.targets ? { targets: m.targets } : {}),
          ...(m.replyTo ? { replyTo: { ...m.replyTo, name: filt(m.replyTo.name), excerpt: filt(m.replyTo.excerpt) } } : {}),
          ...(m.reactions ? { reactions: m.reactions } : {}),
          ...(attachments ? { attachments } : {}),
          ...(m.files?.length ? { files: m.files } : {}),
        };
      }),
    );
  };

  const publishChat = (chatId: string, targetConnId?: string) => {
    const subscribers = hostSubscribedChatsRef.current.get(chatId);
    if (!subscribers?.size) return;
    let entry = publications.current.get(subscribers);
    if (!entry) {
      entry = { sentImages: new Set(), queue: Promise.resolve(), broadcastQueued: false };
      publications.current.set(subscribers, entry);
    }
    const publication = entry;
    if (!targetConnId && publication.broadcastQueued) return;
    if (!targetConnId) publication.broadcastQueued = true;
    const isCurrent = () => peerHostStatusRef.current?.running
      && hostSubscribedChatsRef.current.get(chatId) === subscribers
      && (!targetConnId || subscribers.has(targetConnId));

    // Subscribing needs a full snapshot. Serialize it with broadcasts so a slow
    // attachment read can't replace newer rows with an older initial snapshot.
    publication.queue = publication.queue.then(async () => {
      if (!targetConnId) publication.broadcastQueued = false;
      if (!isCurrent()) return;
      const rows = stateRef.current.messages.filter(m => m.chatId === chatId);
      const previous = publication.previous;
      let selected = rows;
      let upsert = false;
      if (!targetConnId && previous && (rows.length === previous.length || rows.length === previous.length + 1)
          && previous.every((m, i) => m.id === rows[i].id)) {
        // Rows are immutable, so this also detects same-length edits and a
        // stream that is still growing above a second agent's response.
        const changes = rows.filter((m, i) => m !== previous[i]);
        if (!changes.length) return;
        if (changes.length === 1) { selected = changes; upsert = true; }
      }
      const payload = await serializePeerChatMessages(rows, selected, targetConnId ? undefined : publication.sentImages);
      if (!isCurrent()) return;
      if (upsert) {
        const results = await Promise.allSettled([...subscribers].map(connId => invoke("peer_host_send_reply", {
          connId, frame: { type: "chat.message.upsert", chatId, message: payload[0] },
        })));
        if (results.length > 0 && results.every(r => r.status === "rejected")) {
          throw results[0].reason;
        }
      } else {
        await invoke("peer_host_push_chat_messages", { chatId, messages: payload, targetConnId: targetConnId ?? null });
      }
      if (!targetConnId || !previous) {
        publication.previous = rows;
        for (const msg of payload) {
          for (const image of msg.attachments ?? []) if (image.dataUrl) publication.sentImages.add(image.id);
        }
      }
    }).catch(() => { /* Keep the last delivered state for the next publish or subscription. */ });
  };

  const peerSummaryInFlightRef = useRef(false);
  const peerSummaryPendingRef = useRef(false);
  const pushPeerHostSummaryNow = () => {
    if (!peerHostStatusRef.current?.running) return;
    if (peerSummaryInFlightRef.current) {
      peerSummaryPendingRef.current = true;
      return;
    }
    peerSummaryInFlightRef.current = true;
    void (async () => {
      try {
        const summary = await buildPeerSummary();
        if (!peerHostStatusRef.current?.running) return;
        await invoke("peer_host_push_summary", { summary });
      } catch {
        /* ignore */
      } finally {
        peerSummaryInFlightRef.current = false;
        if (peerSummaryPendingRef.current) {
          peerSummaryPendingRef.current = false;
          pushPeerHostSummaryRef.current();
        }
      }
    })();
  };
  const pushPeerHostSummaryRef = useRef(pushPeerHostSummaryNow);
  pushPeerHostSummaryRef.current = pushPeerHostSummaryNow;

  const pushPeerHostAvatars = (targetConnId?: string | null) => {
    if (!peerHostStatusRef.current?.running) return;
    window.setTimeout(() => {
      if (!peerHostStatusRef.current?.running) return;
      const mergedAvatars = { ...adapterIconsRef.current, ...displayAvatarsRef.current };
      void invoke("peer_host_push_avatars", {
        avatars: mergedAvatars,
        frames: avatarFramesRef.current,
        targetConnId: targetConnId ?? null,
      }).catch(() => undefined);
    }, 0);
  };
  pushPeerHostAvatarsRef.current = pushPeerHostAvatars;

  const refreshTailscaleServeStatus = async () => {
    try {
      const st = await invoke<TailscaleServeStatus>("peer_tailscale_serve_status");
      setTailscaleServe(st);
      setTailscaleServeError(st.error ?? null);
    } catch (err) {
      setTailscaleServeError(String(err));
    }
  };

  const enableTailscaleServe = async (portOverride?: number) => {
    setTailscaleServeError(null);
    try {
      const port =
        peerHostStatusRef.current?.port ??
        portOverride ??
        stateRef.current.peerHost?.port ??
        18420;
      const st = await invoke<TailscaleServeStatus>("peer_tailscale_serve_enable", { port });
      setTailscaleServe(st);
      if (st.error) setTailscaleServeError(st.error);
    } catch (err) {
      setTailscaleServeError(String(err));
    }
  };

  const disableTailscaleServe = async () => {
    setTailscaleServeError(null);
    try {
      const httpsPort = tailscaleServe?.httpsPort ?? undefined;
      const st = await invoke<TailscaleServeStatus>(
        "peer_tailscale_serve_disable",
        httpsPort ? { httpsPort } : {},
      );
      setTailscaleServe(st);
      if (st.error) setTailscaleServeError(st.error);
    } catch (err) {
      setTailscaleServeError(String(err));
    }
  };

  const refreshTailnetInfo = () => {
    void invoke<TailnetInfo>("peer_tailnet_info")
      .then((info) => setTailnetInfo(info))
      .catch(() => undefined);
    void refreshTailscaleServeStatus();
  };

  const peerHostStartErrorRef = useRef("");
  const startPeerHost = async (bindMode: "tailnet" | "all" | "loopback", port: number, autoPairOverride?: boolean) => {
    setPeerHostError(null);
    const autoPairSameUser = autoPairOverride ?? Boolean(stateRef.current.peerHost?.autoPairSameUser);
    try {
      const status = await invoke<PeerHostStatus>("peer_host_start", { bindMode, port, autoPairSameUser });
      setPeerHostStatus(status);
      peerHostStatusRef.current = status;
      pushPeerHostSummaryNow();
      pushPeerHostAvatars();
      return status;
    } catch (err) {
      peerHostStartErrorRef.current = String(err);
      setPeerHostError(String(err));
      const cur = await invoke<PeerHostStatus>("peer_host_status").catch(() => null);
      if (cur) setPeerHostStatus(cur);
      return null;
    }
  };

  const togglePeerHostAutoPair = async (enabled: boolean) => {
    setUi((prev) => ({
      ...prev,
      peerHost: { ...(prev.peerHost ?? {}), autoPairSameUser: enabled },
    }));
    try {
      const status = await invoke<PeerHostStatus>("peer_host_set_auto_pair", { enabled });
      setPeerHostStatus(status);
      peerHostStatusRef.current = status;
    } catch (err) {
      setPeerHostError(String(err));
    }
  };

  const stopPeerHost = async () => {
    setPeerHostError(null);
    try {
      const status = await invoke<PeerHostStatus>("peer_host_stop");
      setPeerHostStatus(status);
      peerHostStatusRef.current = status;
      hostSubscribedChatsRef.current.clear();
    } catch (err) {
      setPeerHostError(String(err));
    }
  };

  const togglePeerHostEnabled = async (enabled: boolean, bindMode: "tailnet" | "all" | "loopback", port: number) => {
    setUi((prev) => ({
      ...prev,
      peerHost: { ...(prev.peerHost ?? {}), enabled, bindMode, port },
    }));
    if (enabled) {
      await startPeerHost(bindMode, port);
    } else {
      await stopPeerHost();
    }
  };

  const createPeerHostPairCode = async (): Promise<PeerHostPairInfo | null> => {
    setPeerHostError(null);
    try {
      const info = await invoke<PeerHostPairInfo>("peer_host_pair_create");
      setPeerHostStatus((prev) => (prev ? { ...prev, pairInfo: info } : prev));
      return info;
    } catch (err) {
      setPeerHostError(String(err));
      return null;
    }
  };

  const disconnectPeerHostDevice = async (deviceId: string) => {
    try {
      const status = await invoke<PeerHostStatus>("peer_host_disconnect_device", { deviceId });
      setPeerHostStatus(status);
    } catch (err) {
      setPeerHostError(String(err));
    }
  };

  const revokePeerHostDevice = async (deviceId: string) => {
    try {
      const status = await invoke<PeerHostStatus>("peer_host_revoke_device", { deviceId });
      setPeerHostStatus(status);
    } catch (err) {
      setPeerHostError(String(err));
    }
  };

  const postFromPeer = (
    chatId: string,
    rawText: string,
    replyTo?: { msgId: string; agentId?: string; name: string; excerpt: string },
  ) => {
    const chat = stateRef.current.chats.find((c) => c.id === chatId);
    const text = rawText.trim();
    if (!chat || !text) return;
    if (chat.dmAgent && stateRef.current.agentOff?.[chat.dmAgent]) {
      const dmName = agentName(chat.dmAgent);
      setUi((prev) => ({
        ...prev,
        messages: [
          ...prev.messages,
          { id: uid("m"), chatId, kind: "user" as const, text, ts: Date.now() },
          { id: uid("m"), chatId, kind: "system" as const, text: tf("{name} は設定で OFF になっているため送信しませんでした（リモートから）", { name: dmName }), ts: Date.now() },
        ],
      }));
      return;
    }
    const targets = targetsFor(chat, text, replyTo?.agentId);
    const sendText = replyTo ? `（${replyTo.name} の発言への返信です：「${replyTo.excerpt.slice(0, 120)}」）\n${text}` : text;
    const userMsg: Msg = {
      id: uid("m"),
      chatId,
      kind: "user",
      text,
      ts: Date.now(),
      targets,
      ...(replyTo ? { replyTo } : {}),
    };
    const resolvedDecision = !!chat.awaitingDecision && !!text.trim();
    const sysDecisionMsg: Msg | null = resolvedDecision
      ? { id: uid("m"), chatId, kind: "system", text: t("オーナーの回答を確定事項（Decision Log）に記録しました。"), ts: Date.now() }
      : null;
    setUi((prev) => ({
      ...prev,
      chats: prev.chats.map((c) => {
        if (c.id !== chatId) return c;
        return {
          ...c,
          ...(isUntitledThread(c.title) ? { title: text.slice(0, 40) } : {}),
          ...(resolvedDecision
            ? {
                decisionLog: appendDecisionLog(c.decisionLog, text),
                awaitingDecision: null,
              }
            : {}),
        };
      }),
      messages: sysDecisionMsg ? [...prev.messages, userMsg, sysDecisionMsg] : [...prev.messages, userMsg],
    }));
    if (chat.dmAgent) deliverDirect(chat, chat.dmAgent, sendText, { id: userMsg.id, at: userMsg.ts });
    else fanoutNotify(chat, targets, userMsg);
  };

  const peerHostDispatchRef = useRef<(ev: PeerHostCommandEvent) => void>(() => undefined);
  peerHostDispatchRef.current = ({ connId, command: cmd }) => {
    if (!cmd || typeof cmd.type !== "string") return;
    switch (cmd.type) {
      case "sync": {
        pushPeerHostSummaryRef.current();
        pushPeerHostAvatars(connId);
        break;
      }
      case "chat.subscribe": {
        const chatId = typeof cmd.chatId === "string" ? cmd.chatId : "";
        if (!chatId) break;
        let conns = hostSubscribedChatsRef.current.get(chatId);
        if (!conns) {
          conns = new Set();
          hostSubscribedChatsRef.current.set(chatId, conns);
        }
        conns.add(connId);
        publishChat(chatId, connId);
        break;
      }
      case "chat.unsubscribe": {
        const chatId = typeof cmd.chatId === "string" ? cmd.chatId : "";
        if (!chatId) break;
        const conns = hostSubscribedChatsRef.current.get(chatId);
        if (conns) {
          conns.delete(connId);
          if (conns.size === 0) {
            hostSubscribedChatsRef.current.delete(chatId);
          }
        }
        break;
      }
      case "post": {
        if (typeof cmd.chatId === "string" && typeof cmd.text === "string") {
          const rt = cmd.replyTo && typeof cmd.replyTo === "object"
            ? (cmd.replyTo as { msgId: string; agentId?: string; name: string; excerpt: string })
            : undefined;
          postFromPeer(cmd.chatId, cmd.text, rt);
        }
        break;
      }
      case "approval": {
        if (typeof cmd.chatId === "string" && typeof cmd.approvalId === "string") {
          const m = stateRef.current.messages.find(
            (x) => x.chatId === cmd.chatId && !!x.approval && x.approval.approvalId === cmd.approvalId && !x.approval.decision,
          );
          if (m) {
            const decision = typeof cmd.decision === "string" ? cmd.decision : "allow";
            void respondApproval(m, decision);
          }
        }
        break;
      }
      case "changes": {
        if (typeof cmd.chatId === "string" && typeof cmd.msgId === "string") {
          const m = stateRef.current.messages.find(
            (x) => x.id === cmd.msgId && x.chatId === cmd.chatId && x.changes && !x.changes.decision,
          );
          if (m) void respondChanges(m, cmd.action === "discard" ? "discard" : "merge", true);
        }
        break;
      }
      case "policy": {
        if (typeof cmd.chatId === "string" && typeof cmd.msgId === "string") {
          const m = stateRef.current.messages.find(
            (x) => x.id === cmd.msgId && x.chatId === cmd.chatId && x.policy && x.policy.state === "pending",
          );
          if (m) respondPolicy(m, cmd.action === "cancel" ? "cancel" : "run");
        }
        break;
      }
      case "policy-task": {
        if (typeof cmd.chatId === "string" && typeof cmd.msgId === "string" && typeof cmd.idx === "number") {
          const m = stateRef.current.messages.find(
            (x) => x.id === cmd.msgId && x.chatId === cmd.chatId && x.policy && x.policy.state === "pending",
          );
          if (m) {
            const patch = cmd.patch === null ? null : (cmd.patch as Partial<PolicyTask>);
            updatePolicyTask(m, cmd.idx, patch);
          }
        }
        break;
      }
      case "interrupt": {
        if (typeof cmd.chatId === "string") {
          const chat = stateRef.current.chats.find((c) => c.id === cmd.chatId);
          if (chat) {
            void (async () => {
              for (const [agentId, sid] of Object.entries(chat.sessions)) {
                if (busyRef.current[busyKey(chat.id, agentId)]) {
                  try { await invoke("session_interrupt", { sessionId: sid }); } catch { /* noop */ }
                }
              }
            })();
          }
        }
        break;
      }
      case "stop-sessions": {
        if (typeof cmd.chatId === "string") {
          const chat = stateRef.current.chats.find((c) => c.id === cmd.chatId);
          if (chat) {
            void stopChatSessions(chat);
          }
        }
        break;
      }
      case "reset-sessions": {
        if (typeof cmd.chatId === "string" && Array.isArray(cmd.agentIds)) {
          const ids = cmd.agentIds.filter((x): x is string => typeof x === "string" && x.length > 0);
          if (ids.length > 0) {
            resetAgentSessions(cmd.chatId, ids, t("リモートからの操作"));
          }
        }
        break;
      }
      case "decision-log": {
        if (typeof cmd.chatId === "string" && typeof cmd.action === "string") {
          if (cmd.action === "add" && typeof cmd.text === "string" && cmd.text.trim()) {
            addDecisionLogEntry(cmd.chatId, cmd.text);
          } else if (cmd.action === "edit" && typeof cmd.index === "number" && typeof cmd.text === "string" && cmd.text.trim()) {
            editDecisionLogEntry(cmd.chatId, cmd.index, cmd.text);
          } else if (cmd.action === "remove" && typeof cmd.index === "number") {
            deleteDecisionLogEntry(cmd.chatId, cmd.index);
          } else if (cmd.action === "dismiss-awaiting") {
            dismissAwaitingDecision(cmd.chatId);
          }
        }
        break;
      }
      case "create-project":
      case "rename-project":
      case "archive-project":
      case "delete-project": {
        void (async () => {
          let reply: { projectId: string } | { error: string };
          try {
            let validated = cmd;
            if (cmd.type === "create-project") {
              if (typeof cmd.folder !== "string" || !cmd.folder.trim() || typeof cmd.name !== "string" || !cmd.name.trim()) {
                throw new Error(t("名前とフォルダを指定してください"));
              }
              const folder = await invoke<string>("mcp_validate_project_dir", { folder: cmd.folder });
              validated = { ...cmd, folder };
            }
            const newId = uid("p");
            // Commit before sending the acknowledgement or building the summary.
            // React may replay the updater, so generate the ID outside it.
            flushSync(() => setUi((prev) => {
              const result = updatePeerProject(prev, validated, newId);
              reply = "error" in result ? { error: result.error } : { projectId: result.projectId };
              return result.state;
            }));
            if ("projectId" in reply!) pushPeerHostSummaryRef.current();
          } catch (error) {
            reply = { error: error instanceof Error ? error.message : String(error) };
          }
          if (typeof cmd.requestId === "string") {
            await invoke("peer_host_send_reply", {
              connId, frame: { type: "project.result", requestId: cmd.requestId, ...reply! },
            }).catch(() => undefined);
          }
        })();
        break;
      }
      case "create-chat": {
        const projectId = typeof cmd.projectId === "string" ? cmd.projectId : null;
        const title = typeof cmd.title === "string" ? cmd.title.trim().slice(0, 120) : undefined;
        const cwd = typeof cmd.cwd === "string" ? cmd.cwd : undefined;
        const chat = createChatFromPhone(projectId, title, cwd);
        void invoke("peer_host_send_reply", {
          connId,
          frame: {
            type: "chat.created",
            chatId: chat.id,
            projectId: chat.projectId,
            ...(typeof cmd.requestId === "string" ? { requestId: cmd.requestId } : {}),
          },
        }).catch(() => undefined);
        window.setTimeout(() => pushPeerHostSummaryRef.current(), 60);
        break;
      }
      case "rename-chat": {
        if (typeof cmd.chatId === "string" && typeof cmd.title === "string") {
          const title = cmd.title.trim().slice(0, 120);
          if (title) patchChat(cmd.chatId, { title });
        }
        break;
      }
      case "archive-chat": {
        if (typeof cmd.chatId === "string") {
          setChatArchived(cmd.chatId, Boolean(cmd.archived));
        }
        break;
      }
      case "pin-chat": {
        if (typeof cmd.chatId === "string") {
          patchChat(cmd.chatId, { pinned: Boolean(cmd.pinned) });
        }
        break;
      }
      case "delete-chat": {
        if (typeof cmd.chatId === "string") {
          deleteChat(cmd.chatId);
        }
        break;
      }
      case "set-participants": {
        if (typeof cmd.chatId === "string" && Array.isArray(cmd.participants)) {
          const st = stateRef.current;
          const chat = st.chats.find((c) => c.id === cmd.chatId);
          const known = new Set(effectiveAgents(st, adaptersRef.current).map((a) => a.id));
          const list = (cmd.participants as unknown[]).filter((x): x is string => typeof x === "string" && known.has(x));
          const solo = list.filter((id) => describesRef.current[adapterIdOf(st, id)]?.capabilities?.orchestration === false);
          if (chat && !chat.dmAgent && list.length > 0 && (solo.length === 0 || list.length === 1)) {
            const rawRoles =
              cmd.participantRoles && typeof cmd.participantRoles === "object" && !Array.isArray(cmd.participantRoles)
                ? (cmd.participantRoles as Record<string, unknown>)
                : chat.participantRoles;
            const nextRoles = list.length >= 2 ? normalizeParticipantRoles(rawRoles, list) : {};
            setUi((prev) => ({
              ...prev,
              chats: prev.chats.map((x) => {
                if (x.id !== chat.id) return x;
                const updated: ChatThread = { ...x, participants: list };
                if (Object.keys(nextRoles).length > 0) updated.participantRoles = nextRoles;
                else delete updated.participantRoles;
                return updated;
              }),
            }));
          }
        }
        break;
      }
      case "patch-chat": {
        if (typeof cmd.chatId === "string") {
          const patch: Partial<ChatThread> = {};
          const role = typeof cmd.role === "string" && ["edit", "plan", "verify"].includes(cmd.role) ? cmd.role : undefined;
          if (role) patch.role = role;
          if (cmd.participantRoles && typeof cmd.participantRoles === "object" && !Array.isArray(cmd.participantRoles)) {
            const chat = stateRef.current.chats.find((c) => c.id === cmd.chatId);
            if (chat && !chat.dmAgent) {
              const parts = participantsOf(chat);
              const cleaned = parts.length >= 2
                ? normalizeParticipantRoles(cmd.participantRoles as Record<string, unknown>, parts)
                : {};
              patch.participantRoles = Object.keys(cleaned).length > 0 ? cleaned : undefined;
            }
          }
          if (Object.keys(patch).length > 0) patchChat(cmd.chatId, patch);
        }
        break;
      }
      case "react": {
        if (typeof cmd.chatId === "string" && typeof cmd.msgId === "string" && typeof cmd.emoji === "string") {
          const m = stateRef.current.messages.find((x) => x.id === cmd.msgId && x.chatId === cmd.chatId);
          if (m) toggleReaction(m, cmd.emoji);
        }
        break;
      }
      case "open-dm": {
        if (
          typeof cmd.agentId === "string" &&
          effectiveAgents(stateRef.current, adaptersRef.current).some((a) => a.id === cmd.agentId)
        ) {
          ensureDmChat(cmd.agentId);
          window.setTimeout(() => pushPeerHostSummaryRef.current(), 50);
        }
        break;
      }
      case "agent-settings": {
        if (typeof cmd.agentId === "string") {
          applyPhoneAgentSettings(cmd);
          window.setTimeout(() => pushPeerHostSummaryRef.current(), 50);
        }
        break;
      }
      case "adapter-credentials": {
        if (
          typeof cmd.agentId === "string" &&
          cmd.values &&
          typeof cmd.values === "object" &&
          !Array.isArray(cmd.values)
        ) {
          void invoke("set_adapter_credentials", {
            adapterId: adapterIdOf(stateRef.current, cmd.agentId),
            values: cmd.values as Record<string, string>,
          })
            .then(() => {
              credStateCache.current = { at: 0, map: {} };
              window.setTimeout(() => pushPeerHostSummaryRef.current(), 50);
            })
            .catch(() => undefined);
        }
        break;
      }
      default:
        break;
    }
  };

  // Host startup & Tailnet detection
  useEffect(() => {
    refreshTailnetInfo();
    void (async () => {
      try {
        const cur = await invoke<PeerHostStatus>("peer_host_status");
        setPeerHostStatus(cur);
        peerHostStatusRef.current = cur;
        const cfg = stateRef.current.peerHost;
        // `aurqis2 serve` decides how to share; the saved setting stays as it is.
        const serve = await invoke<{ bindMode: "tailnet" | "all" | "loopback"; port: number } | null>("serve_options");
        if (serve) {
          const started = await startPeerHost(serve.bindMode, serve.port, Boolean(cfg?.autoPairSameUser));
          await invoke("serve_report", { error: started ? null : peerHostStartErrorRef.current });
          return;
        }
        if (typeof cfg?.autoPairSameUser === "boolean" && cur.autoPairSameUser !== cfg.autoPairSameUser) {
          const updated = await invoke<PeerHostStatus>("peer_host_set_auto_pair", { enabled: cfg.autoPairSameUser }).catch(() => cur);
          setPeerHostStatus(updated);
          peerHostStatusRef.current = updated;
        }
        if (cfg?.enabled && !cur.running) {
          await startPeerHost(cfg.bindMode ?? "tailnet", cfg.port ?? 18420, Boolean(cfg.autoPairSameUser));
        } else if (cur.running) {
          pushPeerHostSummaryRef.current();
        }
      } catch {
        /* ignore */
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Host Tauri event listeners
  useEffect(() => {
    let unCmd: (() => void) | undefined;
    let unClients: (() => void) | undefined;
    void listen<PeerHostCommandEvent>("peer-host-command", (ev) => {
      peerHostDispatchRef.current(ev.payload);
    }).then((u) => { unCmd = u; }).catch(() => undefined);
    void listen<PeerHostClientsChangedEvent>("peer-host-clients-changed", (ev) => {
      const devices = ev.payload?.devices ?? [];
      setPeerHostStatus((prev) => (prev ? { ...prev, devices } : prev));
      if (devices.every((d) => !d.online)) {
        hostSubscribedChatsRef.current.clear();
      }
    }).then((u) => { unClients = u; }).catch(() => undefined);
    return () => {
      unCmd?.();
      unClients?.();
    };
  }, []);

  // Host summary broadcast (debounced ~250ms while Host server is running; new clients receive cached summary on connect/sync)
  const hostSummarySigRef = useRef("");
  useEffect(() => {
    if (!peerHostStatus?.running) {
      hostSummarySigRef.current = "";
      return;
    }
    const timer = window.setTimeout(() => {
      if (!peerHostStatusRef.current?.running) return;
      const curUi = stateRef.current;
      const lastByChat = new Map<string, { id: string; streaming: boolean; len: number }>();
      for (let i = curUi.messages.length - 1; i >= 0; i--) {
        const m = curUi.messages[i];
        if (lastByChat.has(m.chatId) || m.kind === "activity") continue;
        const preview = (
          m.text ||
          (m.attachments?.length ? m.attachments[0].name : "") ||
          (m.files?.length ? m.files[0].name : "") ||
          m.approval?.summary ||
          m.changes?.shortStat ||
          m.policy?.approach ||
          ""
        ).trim();
        if (!preview) continue;
        lastByChat.set(m.chatId, { id: m.id, streaming: Boolean(m.streaming), len: m.streaming ? 0 : preview.length });
      }
      let sig = `b:${Object.entries(busyRef.current).filter(([, v]) => v).map(([k]) => k).join(",")}`;
      sig += `|p:${curUi.projects.map((p) => `${p.id}:${p.name}:${p.archived ? 1 : 0}`).join(",")}`;
      sig += `|c:${curUi.chats.map((c) => {
        const lm = lastByChat.get(c.id);
        return `${c.id}:${c.title}:${c.role}:${c.pinned ? 1 : 0}:${c.archived ? 1 : 0}:${Object.keys(c.sessions).length}:${pendingCount(curUi, c.id)}:${(c.participants ?? []).join(".")}:${JSON.stringify(c.participantRoles ?? {})}:${lm ? `${lm.id}.${lm.streaming ? 1 : 0}.${lm.len}` : ""}`;
      }).join(",")}`;
      sig += `|a:${adaptersRef.current.map((a) => a.id).join(",")}:${JSON.stringify(curUi.agentNames ?? {})}:${JSON.stringify(curUi.agentOff ?? {})}:${JSON.stringify(curUi.agentPrefs ?? {})}:${JSON.stringify(curUi.sessionPrefs ?? {})}:${JSON.stringify(curUi.agents ?? [])}:${JSON.stringify(curUi.agentRemoved ?? [])}`;
      sig += `|r:${JSON.stringify(curUi.runs ?? {})}|u:${JSON.stringify(curUi.usageTotals ?? {})}|q:${JSON.stringify(curUi.rateLimits ?? {})}`;
      if (sig === hostSummarySigRef.current) return;
      hostSummarySigRef.current = sig;
      pushPeerHostSummaryRef.current();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    peerHostStatus?.running,
    ui.projects,
    ui.chats,
    ui.messages,
    ui.agentNames,
    ui.agentOff,
    ui.agentPrefs,
    ui.sessionPrefs,
    ui.agents,
    ui.agentRemoved,
    ui.runs,
    ui.usageTotals,
    ui.rateLimits,
    busy,
    adapters,
    describes,
  ]);

  // Host avatars broadcast (only when avatar content or framing changes; new clients receive cached avatars on connect/sync)
  const hostAvatarsSigRef = useRef("");
  useEffect(() => {
    if (!peerHostStatus?.running) {
      hostAvatarsSigRef.current = "";
      return;
    }
    const merged = { ...adapterIcons, ...displayAvatars };
    const sig = buildHostAvatarsSignature(merged, avatarFrames, 0);
    if (sig === hostAvatarsSigRef.current) return;
    const timer = window.setTimeout(() => {
      hostAvatarsSigRef.current = sig;
      pushPeerHostAvatarsRef.current();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [peerHostStatus?.running, adapterIcons, displayAvatars, avatarFrames]);

  // Start the next delivery window on the first change. A continuous stream in
  // this chat or another chat must not postpone it until the sender goes idle.
  const chatPublishTimer = useRef<number | null>(null);
  useEffect(() => {
    const subscriptions = hostSubscribedChatsRef.current;
    if (!peerHostStatus?.running || !subscriptions.size || chatPublishTimer.current !== null) return;
    const streaming = ui.messages.some(m => m.streaming && subscriptions.has(m.chatId));
    chatPublishTimer.current = window.setTimeout(() => {
      chatPublishTimer.current = null;
      for (const chatId of subscriptions.keys()) publishChat(chatId);
    }, streaming ? 200 : 80);
  }, [ui.messages, peerHostStatus?.running]);
  useEffect(() => () => {
    if (chatPublishTimer.current !== null) window.clearTimeout(chatPublishTimer.current);
    chatPublishTimer.current = null;
  }, []);

  // Client-side helper to send frames to a remote peer
  const sendRemoteFrame = (peerId: string, frame: Record<string, unknown>) => {
    void invoke("peer_client_send", { peerId, frame }).catch(() => undefined);
  };

  const projectRequests = useRef(new Map<string, {
    peerId: string;
    finish: (result: { projectId: string } | { error: string }) => void;
  }>());
  const mutateRemoteProject = (peerId: string, command: ProjectCommand) => new Promise<string>((resolve, reject) => {
    const requestId = uid("project");
    const finish = (result: { projectId: string } | { error: string }) => {
      if (!projectRequests.current.delete(requestId)) return;
      window.clearTimeout(timer);
      if ("error" in result) reject(new Error(t(result.error))); else resolve(result.projectId);
    };
    const timer = window.setTimeout(() => finish({ error: t("リモートマシンから応答がありません") }), 30_000);
    projectRequests.current.set(requestId, { peerId, finish });
    void invoke("peer_client_send", { peerId, frame: { ...command, requestId } })
      .catch((error) => finish({ error: String(error) }));
  });
  const rejectProjectRequests = (peerId?: string) => {
    for (const pending of projectRequests.current.values()) {
      if (!peerId || pending.peerId === peerId) pending.finish({ error: t("リモート接続が切断されました") });
    }
  };

  const previousProjectIds = useRef(new Map<string, Set<string>>());
  const applyRemoteSummary = (peerId: string, summary: PeerSummary) => {
    setRemoteStates((prev) => {
      const cur = prev[peerId] ?? createEmptyRemoteRuntime("online");
      return { ...prev, [peerId]: { ...cur, summary } };
    });
    const currentIds = new Set(summary.projects.map((p) => p.id));
    const removed = [...(previousProjectIds.current.get(peerId) ?? [])].filter((id) => !currentIds.has(id));
    previousProjectIds.current.set(peerId, currentIds);
    if (!removed.length) return;
    const home = makeRemoteWsKey(peerId, null);
    const removedKeys = removed.map((id) => makeRemoteWsKey(peerId, id));
    const unassigned = new Set(summary.chats.filter((chat) => !chat.projectId).map((chat) => chat.id));
    setRemoteOpenTabsByWs((prev) => {
      const next = { ...prev };
      const tabs = new Set(next[home]);
      for (const key of removedKeys) {
        for (const id of next[key] ?? []) if (unassigned.has(id)) tabs.add(id);
        delete next[key];
      }
      return { ...next, [home]: [...tabs] };
    });
    const active = activeRemoteRef.current;
    setRemoteActiveTabByWs((prev) => {
      const next = { ...prev };
      for (const key of removedKeys) delete next[key];
      if (active?.peerId === peerId && unassigned.has(active.chatId)) next[home] = active.chatId;
      return next;
    });
    setActiveRemoteWs((prev) => prev?.peerId === peerId && prev.projectId && removed.includes(prev.projectId)
      ? { peerId, projectId: null } : prev);
  };

  const applyRemoteAvatars = (
    peerId: string,
    av: Record<string, string>,
    fr: Record<string, AvatarFrame>,
  ) => {
    setRemoteStates((prev) => {
      const cur = prev[peerId] ?? createEmptyRemoteRuntime("online");
      return { ...prev, [peerId]: { ...cur, avatars: av, avatarFrames: fr } };
    });
  };

  const requestRemoteSync = (peerId: string) => {
    sendRemoteFrame(peerId, { type: "sync" });
    if (activeRemoteRef.current?.peerId === peerId) {
      sendRemoteFrame(peerId, { type: "chat.subscribe", chatId: activeRemoteRef.current.chatId });
    }
  };

  // Client-side Tauri event listeners
  useEffect(() => {
    let active = true;
    let unStatus: (() => void) | undefined;
    let unFrame: (() => void) | undefined;

    void (async () => {
      try {
        const [uStatus, uFrame] = await Promise.all([
          listen<PeerClientStatusEvent>("peer-client-status", (ev) => {
            const { peerId, status, error, host } = ev.payload;
            if (status !== "online") rejectProjectRequests(peerId);
            setRemoteStates((prev) => {
              const cur = prev[peerId] ?? createEmptyRemoteRuntime();
              return {
                ...prev,
                [peerId]: {
                  ...cur,
                  status,
                  error: error || undefined,
                  ...(host ? { hostInfo: host } : {}),
                },
              };
            });
            if (status === "online") {
              requestRemoteSync(peerId);
            } else {
              clearPendingCreates(peerId);
            }
          }),
          listen<PeerClientFrameEvent>("peer-client-frame", (ev) => {
            const { peerId, frame } = ev.payload;
            if (!frame || typeof frame.type !== "string") return;
            if (frame.type === "project.result" && typeof frame.requestId === "string") {
              const request = projectRequests.current.get(frame.requestId);
              if (request?.peerId === peerId) {
                if (typeof frame.error === "string") request.finish({ error: frame.error });
                else if (typeof frame.projectId === "string") request.finish({ projectId: frame.projectId });
              }
            } else if (frame.type === "state.summary" && frame.summary && typeof frame.summary === "object") {
              applyRemoteSummary(peerId, frame.summary as PeerSummary);
            } else if (frame.type === "chat.messages" && typeof frame.chatId === "string" && Array.isArray(frame.messages)) {
              const chatId = frame.chatId;
              const incoming = frame.messages as PeerMsg[];
              setRemoteStates((prev) => {
                const cur = prev[peerId] ?? createEmptyRemoteRuntime("online");
                const prevMsgs = cur.messagesByChat[chatId];
                let messages = incoming;
                if (prevMsgs && prevMsgs.length > 0) {
                  const cachedUrls = new Map<string, string>();
                  for (const pm of prevMsgs) {
                    if (!pm.attachments) continue;
                    for (const a of pm.attachments) {
                      if (a.dataUrl) cachedUrls.set(a.id, a.dataUrl);
                    }
                  }
                  if (cachedUrls.size > 0) {
                    messages = incoming.map((m) => {
                      if (!m.attachments?.some((a) => !a.dataUrl && cachedUrls.has(a.id))) return m;
                      return {
                        ...m,
                        attachments: m.attachments.map((a) =>
                          a.dataUrl ? a : (cachedUrls.has(a.id) ? { ...a, dataUrl: cachedUrls.get(a.id) } : a),
                        ),
                      };
                    });
                  }
                }
                return {
                  ...prev,
                  [peerId]: {
                    ...cur,
                    messagesByChat: { ...cur.messagesByChat, [chatId]: messages },
                  },
                };
              });
            } else if (frame.type === "chat.message.upsert" && typeof frame.chatId === "string" && frame.message && typeof frame.message === "object") {
              const chatId = frame.chatId;
              const rawMsg = frame.message as PeerMsg;
              setRemoteStates((prev) => {
                const cur = prev[peerId] ?? createEmptyRemoteRuntime("online");
                const prevMsgs = cur.messagesByChat[chatId] ?? [];
                let msg = rawMsg;
                if (rawMsg.attachments?.some((a) => !a.dataUrl)) {
                  const cachedUrls = new Map<string, string>();
                  for (const pm of prevMsgs) {
                    if (!pm.attachments) continue;
                    for (const a of pm.attachments) {
                      if (a.dataUrl) cachedUrls.set(a.id, a.dataUrl);
                    }
                  }
                  if (cachedUrls.size > 0) {
                    msg = {
                      ...rawMsg,
                      attachments: rawMsg.attachments.map((a) =>
                        a.dataUrl ? a : (cachedUrls.has(a.id) ? { ...a, dataUrl: cachedUrls.get(a.id) } : a),
                      ),
                    };
                  }
                }
                const idx = prevMsgs.findIndex((m) => m.id === msg.id);
                const nextMsgs = idx >= 0
                  ? prevMsgs.map((m, i) => (i === idx ? msg : m))
                  : [...prevMsgs, msg];
                return {
                  ...prev,
                  [peerId]: {
                    ...cur,
                    messagesByChat: { ...cur.messagesByChat, [chatId]: nextMsgs },
                  },
                };
              });
            } else if (frame.type === "avatars.data") {
              const av = (frame.avatars && typeof frame.avatars === "object" ? frame.avatars : {}) as Record<string, string>;
              const fr = (frame.frames && typeof frame.frames === "object" ? frame.frames : {}) as Record<string, AvatarFrame>;
              applyRemoteAvatars(peerId, av, fr);
            } else if (frame.type === "chat.created" && typeof frame.chatId === "string") {
              // Current hosts echo requestId. Older hosts can only be matched unambiguously
              // when exactly one ordinary (unseeded) create is outstanding for that peer.
              let requestId = typeof frame.requestId === "string" ? frame.requestId : undefined;
              if (!requestId) {
                const candidates = [...pendingCreates.current].filter(([, value]) => value.peerId === peerId);
                if (candidates.length === 1 && !candidates[0][1].prompt && !candidates[0][1].onCreated) requestId = candidates[0][0];
              }
              const pending = requestId && pendingCreates.current.get(requestId);
              if (requestId && pending && pending.peerId === peerId) {
                window.clearTimeout(pending.timer);
                pendingCreates.current.delete(requestId);
                if (pending.prompt) setRemoteInput(peerId, frame.chatId, pending.prompt);
                pending.onCreated?.(frame.chatId);
                if (requestId === latestCreate.current && viewRef.current === pending.origin) {
                  const projectId = frame.projectId === null || typeof frame.projectId === "string" ? frame.projectId : pending.projectId;
                  activateRemoteChat(peerId, frame.chatId, projectId);
                }
                pending.resolve(true);
              }
            }
          }),
        ]);
        if (!active) {
          uStatus();
          uFrame();
          return;
        }
        unStatus = uStatus;
        unFrame = uFrame;

        // Hydrate any cached summary/avatars already received by the Rust client
        // before React attached listeners (cold connect race or WebView reload).
        const cached = await invoke<Record<string, PeerClientCachedFramesEntry>>("peer_client_cached_frames").catch(() => ({}));
        if (!active) return;
        for (const [peerId, entry] of Object.entries(cached)) {
          if (entry.summary && typeof entry.summary === "object") {
            applyRemoteSummary(peerId, entry.summary);
          }
          if (entry.avatars && typeof entry.avatars === "object") {
            applyRemoteAvatars(peerId, entry.avatars, entry.frames ?? {});
          }
        }
      } catch { /* ignore unmount / IPC setup failure */ }
    })();

    return () => {
      active = false;
      unStatus?.();
      unFrame?.();
      rejectProjectRequests();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Client-side managed auto-connect/disconnect based on ui.remotePeers
  const connectedPeerUrlsRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    const peers = ui.remotePeers ?? [];
    const currentIds = new Set(peers.map((p) => p.id));
    for (const prevId of [...connectedPeerUrlsRef.current.keys()]) {
      if (!currentIds.has(prevId)) {
        connectedPeerUrlsRef.current.delete(prevId);
      }
    }
    void (async () => {
      const statusMap = await invoke<Record<string, { status: PeerConnStatus; error?: string; host?: PeerHostInfo; hasToken: boolean }>>("peer_client_status").catch(() => ({} as Record<string, { status: PeerConnStatus; error?: string; host?: PeerHostInfo; hasToken: boolean }>));
      setRemoteStates((prev) => {
        const next = { ...prev };
        for (const [pid, st] of Object.entries(statusMap)) {
          const cur = next[pid] ?? createEmptyRemoteRuntime(st.status);
          next[pid] = { ...cur, status: st.status, error: st.error, ...(st.host ? { hostInfo: st.host } : {}) };
        }
        return next;
      });
      for (const peer of peers) {
        const trackedUrl = connectedPeerUrlsRef.current.get(peer.id);
        const backendSt = statusMap[peer.id]?.status;
        if (peer.enabled) {
          if (!trackedUrl && (backendSt === "online" || backendSt === "connecting")) {
            connectedPeerUrlsRef.current.set(peer.id, peer.url);
            if (backendSt === "online") {
              requestRemoteSync(peer.id);
            }
          } else if (trackedUrl !== peer.url || (backendSt !== "online" && backendSt !== "connecting" && backendSt !== "auth-error")) {
            connectedPeerUrlsRef.current.set(peer.id, peer.url);
            void invoke("peer_client_connect", { peerId: peer.id, url: peer.url }).catch((err) => {
              setRemoteStates((prev) => {
                const cur = prev[peer.id] ?? createEmptyRemoteRuntime("offline");
                return { ...prev, [peer.id]: { ...cur, status: "offline", error: String(err) } };
              });
            });
          }
        } else {
          if (trackedUrl || (backendSt && backendSt !== "off")) {
            connectedPeerUrlsRef.current.delete(peer.id);
            void invoke("peer_client_disconnect", { peerId: peer.id }).catch(() => undefined);
          }
        }
      }
    })();
  }, [ui.remotePeers]);

  // Client-side active remote chat subscription
  const prevSubRemoteRef = useRef<RemoteTarget | null>(null);
  useEffect(() => {
    const prev = prevSubRemoteRef.current;
    if (prev && (!activeRemote || prev.peerId !== activeRemote.peerId || prev.chatId !== activeRemote.chatId)) {
      sendRemoteFrame(prev.peerId, { type: "chat.unsubscribe", chatId: prev.chatId });
    }
    if (activeRemote && (!prev || prev.peerId !== activeRemote.peerId || prev.chatId !== activeRemote.chatId)) {
      sendRemoteFrame(activeRemote.peerId, { type: "chat.subscribe", chatId: activeRemote.chatId });
    }
    prevSubRemoteRef.current = activeRemote;
  }, [activeRemote?.peerId, activeRemote?.chatId]);

  const reconnectRemotePeer = (peerId: string) => {
    const peer = (ui.remotePeers ?? []).find((p) => p.id === peerId);
    if (!peer) return;
    connectedPeerUrlsRef.current.set(peer.id, peer.url);
    void invoke("peer_client_connect", { peerId: peer.id, url: peer.url }).catch((err) => {
      setRemoteStates((prev) => {
        const cur = prev[peer.id] ?? createEmptyRemoteRuntime("offline");
        return { ...prev, [peer.id]: { ...cur, status: "offline", error: String(err) } };
      });
    });
  };

  const toggleRemotePeerEnabled = (peerId: string, enabled: boolean) => {
    setUi((prev) => ({
      ...prev,
      remotePeers: (prev.remotePeers ?? []).map((p) => (p.id === peerId ? { ...p, enabled } : p)),
    }));
  };

  const removeRemotePeer = (peerId: string) => {
    clearPendingCreates(peerId);
    rejectProjectRequests(peerId);
    previousProjectIds.current.delete(peerId);
    connectedPeerUrlsRef.current.delete(peerId);
    void invoke("peer_client_remove", { peerId }).catch(() => undefined);
    setUi((prev) => ({
      ...prev,
      remotePeers: (prev.remotePeers ?? []).filter((p) => p.id !== peerId),
    }));
    setRemoteStates((prev) => {
      if (!(peerId in prev)) return prev;
      const next = { ...prev };
      delete next[peerId];
      return next;
    });
    const wsPrefix = `peer-ws:${peerId}:`;
    setRemoteOpenTabsByWs((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith(wsPrefix))),
    );
    setRemoteActiveTabByWs((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith(wsPrefix))),
    );
    setActiveRemoteWs((prev) => (prev?.peerId === peerId ? null : prev));
    setActiveRemote((prev) => (prev?.peerId === peerId ? null : prev));
  };

  const createRemoteChat = (peerId: string, projectId: string | null, seed?: RemoteChatSeed): Promise<boolean> => {
    const requestId = uid("rc");
    latestCreate.current = requestId;
    return new Promise((resolve) => {
      const fail = (message: string) => {
        if (!pendingCreates.current.delete(requestId)) return;
        window.clearTimeout(timer);
        showToast(message, "error");
        resolve(false);
      };
      const timer = window.setTimeout(() => fail(t("リモートスレッドの作成がタイムアウトしました")), 30_000);
      pendingCreates.current.set(requestId, { peerId, projectId, origin: viewRef.current, prompt: seed?.prompt, onCreated: seed?.onCreated, timer, resolve });
      const frame = { type: "create-chat", projectId, requestId, ...(seed ? { title: seed.title, cwd: seed.cwd } : {}) };
      void invoke("peer_client_send", { peerId, frame }).catch((error) => fail(String(error)));
    });
  };

  const remoteAgentList = useMemo<PeerAgent[]>(
    () => activeRemoteRuntime?.summary?.agents ?? [],
    [activeRemoteRuntime?.summary?.agents],
  );
  const remoteAgentAdapterInfos = useMemo<AdapterInfo[]>(
    () => remoteAgentList.map((a) => ({ id: a.id, name: a.name })),
    [remoteAgentList],
  );
  const remoteAgentName = (id: string): string =>
    remoteAgentList.find((a) => a.id === id)?.name ?? AGENT_FALLBACK_NAMES[id] ?? id;
  const remoteParticipantsOf = (chat: PeerChat): string[] => {
    if (chat.dmAgent) return [chat.dmAgent];
    const activeIds = remoteAgentList.filter((a) => !a.off).map((a) => a.id);
    if (chat.participants.length > 0) return chat.participants.filter((id) => activeIds.includes(id));
    return remoteAgentList.filter((a) => !a.off && !a.solo).map((a) => a.id);
  };
  const remoteTargetsFor = (chat: PeerChat, text: string, replyToAgentId?: string | null): string[] => {
    if (chat.dmAgent) return [chat.dmAgent];
    const parts = remoteParticipantsOf(chat);
    const mentioned = parseMentions(text, remoteAgentAdapterInfos);
    return resolveReplyTargets({
      dmAgent: chat.dmAgent,
      participants: parts,
      mentioned,
      replyToAgentId,
    });
  };
  const posting = useRef(new Set<string>());
  const sendRemoteMessage = async (body = input) => {
    const text = body.trim();
    if (!text || !activeRemote || !activeRemoteChat || activeRemoteRuntime?.status !== "online") return false;
    const key = JSON.stringify([activeRemote.peerId,activeRemoteChat.id]);
    if (posting.current.has(key)) return false;
    posting.current.add(key);
    const reply = replyDraft && replyDraft.chatId === activeRemoteChat.id ? replyDraft : null;
    const replyName = reply ? (reply.agentId ? remoteAgentName(reply.agentId) : t("自分")) : "";
    const replyTo = reply
      ? { msgId: reply.id, agentId: reply.agentId, name: replyName, excerpt: reply.text.slice(0, 80) }
      : undefined;
    try {
      await invoke("peer_client_send",{peerId:activeRemote.peerId,frame:{type:"post",chatId:activeRemoteChat.id,text,...(replyTo?{replyTo}:{})}});
      setInput(prev => prev === input ? "" : prev);
      if(reply) setReplyDraft(prev=>prev?.id===reply.id ? null : prev);
      return true;
    } catch(error) {
      showToast(String(error),"error");
      return false;
    } finally { posting.current.delete(key); }
  };

  return {
    refreshTailnetInfo,
    refreshTailscaleServeStatus,
    enableTailscaleServe,
    disableTailscaleServe,
    startPeerHost,
    togglePeerHostEnabled,
    togglePeerHostAutoPair,
    createPeerHostPairCode,
    disconnectPeerHostDevice,
    revokePeerHostDevice,
    sendRemoteFrame,
    mutateRemoteProject,
    reconnectRemotePeer,
    toggleRemotePeerEnabled,
    removeRemotePeer,
    createRemoteChat,
    remoteAgentList,
    remoteAgentAdapterInfos,
    remoteAgentName,
    remoteParticipantsOf,
    remoteTargetsFor,
    sendRemoteMessage,
    connectedPeerUrlsRef,
  };
}
