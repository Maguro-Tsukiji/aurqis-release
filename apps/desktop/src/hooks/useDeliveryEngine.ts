import { tf } from "../i18n";
import React, { useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { resolveTurnSendOverrides } from "../approval-policy";
import {
  PENDING_STORE_KEY,
  extractChatIdFromBusyKey,
  prunePendingQueuePayload,
} from "../chat-cleanup";
import {
  beginTurnSend,
  cancelTurnSend,
  finishTurnSend,
  type TurnSendTracker,
} from "../turn-delivery";
import {
  isSendTimeoutError,
  pickLatestMsgTarget,
  type PendingCursorTarget,
} from "../delivery-cursor";
import {
  buildSessionRoleSignature,
  canUseDeltaDelivery,
  compressDigestBody,
  recordDeliveryEfficiency,
  selectDeltaMessages,
} from "../context-efficiency";
import {
  formatMsgBodyForAgent,
  parseTranscript,
} from "../state-storage";
import type {
  AdapterInfo,
  ChatThread,
  DecisionCredState,
  DecisionManifest,
  DescribeResult,
  Msg,
  PendingDirectEntry,
  PendingNotifyEntry,
  UiState,
} from "../types";
import {
  USER_MARKER,
  adapterIdOf,
  busyKey,
  isDecisionUsable,
  parseMentions,
  uid,
  userDisplayName,
} from "../helpers";
import {
  DECISION_GATE_ADAPTERS,
  type ThreadReviewEntry,
  buildNotifyRoleSummary,
  formatParticipantRolesList,
  getMissingRoleAgents,
  isMultiAgentThread,
} from "../thread-roles";

export interface FanoutNotifyOptions {
  bypassGateFor?: readonly string[];
  interruptAgents?: readonly string[];
  note?: string;
}

export interface UseDeliveryEngineParams {
  setUi: (action: React.SetStateAction<UiState>) => void;
  stateRef: React.MutableRefObject<UiState>;
  agentListRef: React.MutableRefObject<AdapterInfo[]>;
  describesRef: React.MutableRefObject<Record<string, DescribeResult>>;
  busyRef: React.MutableRefObject<Record<string, boolean>>;
  setBusy: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  relayMarks: React.MutableRefObject<Set<string>>;
  pendingNotify: React.MutableRefObject<Map<string, PendingNotifyEntry>>;
  pendingDirect: React.MutableRefObject<Map<string, PendingDirectEntry[]>>;
  pendingQueuesRestoredRef: React.MutableRefObject<boolean>;
  continuationWaitRef: React.MutableRefObject<Map<string, { waitId: string; sessionId: string }>>;
  turnTriggerRef: React.MutableRefObject<Map<string, { msgId: string; agentId?: string; name: string; excerpt: string }>>;
  pendingTurnCursorRef: React.MutableRefObject<Map<string, PendingCursorTarget>>;
  turnSendTrackerRef: React.MutableRefObject<TurnSendTracker>;
  sessionInfoCache: React.MutableRefObject<Map<string, { cwd: string; mode: string; exec: string }>>;
  transcriptPathRef: React.MutableRefObject<Map<string, string>>;
  transcriptSigRef: React.MutableRefObject<Map<string, string>>;
  digestCacheRef: React.MutableRefObject<Map<string, Promise<string>>>;
  decisionRef: React.MutableRefObject<{ manifest: DecisionManifest | null; credState: DecisionCredState | null }>;
  pendingReviewsRef: React.MutableRefObject<Map<string, ThreadReviewEntry[]>>;
  nlog: (ev: string, data: Record<string, unknown>) => void;
  savePendingQueues: () => void;
  isRateHeld: (chatId: string, agentId: string) => boolean;
  rateHoldUntil: (chatId: string, agentId: string) => number;
  noteTurnTrigger: (chatId: string, agentId: string, m?: Msg | null) => void;
  addSeenMark: (msgId: string, agentId: string) => void;
  commitSeenCursorForAgent: (chatId: string, agentId: string, msg: Msg) => void;
  participantsOf: (chat: ChatThread) => string[];
  standaloneOnly: (id: string) => boolean;
  threadContext: (chat: ChatThread, transcriptPath?: string) => string;
  soloContext: (chat: ChatThread, transcriptPath?: string) => string;
  agentName: (id: string) => string;
  nameOf: (id: string) => string;
}

export function useDeliveryEngine({
  setUi,
  stateRef,
  agentListRef,
  describesRef,
  busyRef,
  setBusy,
  relayMarks,
  pendingNotify,
  pendingDirect,
  pendingQueuesRestoredRef,
  continuationWaitRef,
  turnTriggerRef,
  pendingTurnCursorRef,
  turnSendTrackerRef,
  sessionInfoCache,
  transcriptPathRef,
  transcriptSigRef,
  digestCacheRef,
  decisionRef,
  pendingReviewsRef,
  nlog,
  savePendingQueues,
  isRateHeld,
  rateHoldUntil,
  noteTurnTrigger,
  addSeenMark,
  commitSeenCursorForAgent,
  participantsOf,
  standaloneOnly,
  threadContext,
  soloContext,
  agentName,
  nameOf,
}: UseDeliveryEngineParams) {
  // Tracks the last role/review/auto-merge signature delivered per live sessionId
  // so subsequent delta turns omit unchanging boilerplate.
  const sessionRoleSigRef = useRef(new Map<string, string>());

  const deliver = async (
    chat: ChatThread,
    agentId: string,
    body: string,
    opts?: { buildFreshBody?: () => Promise<string> | string },
  ): Promise<string> => {
    const fresh = stateRef.current.chats.find((c) => c.id === chat.id) ?? chat;
    const resolveLatestSend = () => {
      const latestChat = stateRef.current.chats.find((c) => c.id === chat.id) ?? fresh;
      const latestPrefs = stateRef.current.agentPrefs?.[agentId];
      const latestSp = stateRef.current.sessionPrefs?.[`${chat.id}:${agentId}`];
      const aid = adapterIdOf(stateRef.current, agentId);
      const models = describesRef.current[aid]?.models ?? [];
      return resolveTurnSendOverrides({
        role: latestChat.role,
        prefs: latestPrefs,
        sessionPrefs: latestSp,
        models,
      });
    };
    const sendWithPolicy = async (sidToSend: string, textToSend: string, forceNoExecAllow = false) => {
      const ov = resolveLatestSend();
      const sendArgs = {
        sessionId: sidToSend,
        text: textToSend,
        mode: ov.mode,
        approvalMode: ov.approvalMode,
        execAllow: forceNoExecAllow ? false : ov.execAllow,
        execAllowConfirmed: forceNoExecAllow ? false : ov.execAllowConfirmed,
        model: ov.model,
        effort: ov.effort,
      };
      const sendKey = busyKey(chat.id, agentId);
      const sendToken = beginTurnSend(turnSendTrackerRef.current, sendKey);
      sessionInfoCache.current.delete(sidToSend);
      try {
        try {
          await invoke("session_send", sendArgs);
        } catch (e) {
          if (!forceNoExecAllow && /exec-allow-confirmation-required/.test(String(e))) {
            await invoke("session_send", { ...sendArgs, execAllow: false, execAllowConfirmed: false });
            if (stateRef.current.chats.some((c) => c.id === chat.id)) {
              setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
                ? {
                    ...prev,
                    messages: [...prev.messages, { id: uid("m"), chatId: chat.id, kind: "system", text: tf("{name} の exec=allow はホストの確認条件を満たさないため、このターンは承認つき（on-request）で送信しました", { name: agentName(agentId) }), ts: Date.now() }],
                  }
                : prev));
            }
          } else {
            throw e;
          }
        }
      } catch (err) {
        cancelTurnSend(turnSendTrackerRef.current, sendKey, sendToken);
        throw err;
      } finally {
        sessionInfoCache.current.delete(sidToSend);
      }
      if (finishTurnSend(turnSendTrackerRef.current, sendKey, sendToken) === "flush-now") {
        clearTurnAndFlush(chat, agentId, sendKey);
      }
    };
    const discardTimedOutSession = (timedOutSid: string) => {
      nlog("deliver.timeout_discard_session", { chat: chat.id, agent: agentId, sid: timedOutSid });
      setUi((prev) => ({
        ...prev,
        chats: prev.chats.map((c) => {
          if (c.id !== chat.id || c.sessions[agentId] !== timedOutSid) return c;
          const nextSessions = { ...c.sessions };
          delete nextSessions[agentId];
          return { ...c, sessions: nextSessions };
        }),
      }));
      void invoke("session_dispose", { sessionId: timedOutSid }).catch(() => undefined);
    };
    let sid: string | undefined = fresh.sessions[agentId];
    if (sid) {
      try {
        await sendWithPolicy(sid, body);
        nlog("deliver.reuse_ok", { chat: chat.id, agent: agentId, sid });
        return sid;
      } catch (e) {
        if (isSendTimeoutError(e)) {
          discardTimedOutSession(sid);
          throw e;
        }
        // dot's adapter answers "busy: A turn is already pending" while
        // it still has an unprocessed turn. That turn reads the latest
        // thread state when it runs, so this notification is covered:
        // count it as delivered instead of logging an error every post.
        if (/already pending/i.test(String(e))) { nlog("deliver.already_pending", { chat: chat.id, agent: agentId, sid }); return sid; }
        // After an app restart the stored session id may be dead. The
        // wording differs per adapter (the host's "unknown session",
        // dot's "not_found: Session is closed; resume unsupported",
        // ...); any of them means the id is unusable, so drop the
        // stale mapping and recreate below.
        if (!/unknown session|not_found|session is closed|no such session/i.test(String(e))) throw e;
        if (!stateRef.current.chats.some((c) => c.id === chat.id)) throw e;
        setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
          ? {
              ...prev,
              messages: [...prev.messages, { id: uid("m"), chatId: chat.id, kind: "system", text: tf("{name} のセッションは再起動で失われていたため、新しく作り直しました（前回の文脈は引き継がれません）", { name: agentName(agentId) }), ts: Date.now() }],
            }
          : prev));
        sid = undefined;
      }
    }
    const prefs = stateRef.current.agentPrefs?.[agentId];
    const createOv = resolveLatestSend();
    const createArgs = {
      adapterId: adapterIdOf(stateRef.current, agentId), cwd: fresh.cwd, prompt: null,
      model: createOv.model, effort: createOv.effort, soul: prefs?.soul || null,
      role: fresh.role, mode: createOv.mode,
      // exec=allow only when the user enabled it in Settings; enabling a
      // non-confining adapter there required an explicit confirmation,
      // which is what execAllowConfirmed attests to the host (decision A).
      execAllow: createOv.execAllow, execAllowConfirmed: createOv.execAllowConfirmed,
      hostTools: true,
      approvalMode: createOv.approvalMode,
    };
    let execAllowFallback = false;
    try {
      sid = await invoke<string>("session_create", createArgs);
    } catch (e) {
      if (!/exec-allow-confirmation-required/.test(String(e))) throw e;
      // Host refused an unconfirmed exec=allow: fall back to the default
      // per-command approval policy and say so in the thread.
      execAllowFallback = true;
      sid = await invoke<string>("session_create", { ...createArgs, execAllow: false, execAllowConfirmed: false });
      if (stateRef.current.chats.some((c) => c.id === chat.id)) {
        setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
          ? {
              ...prev,
              messages: [...prev.messages, { id: uid("m"), chatId: chat.id, kind: "system", text: tf("{name} の exec=allow はホストの確認条件を満たさないため、このセッションは承認つき（on-request）で作成しました", { name: agentName(agentId) }), ts: Date.now() }],
            }
          : prev));
      }
    }
    const created = sid;
    if (!stateRef.current.chats.some((c) => c.id === chat.id)) {
      void invoke("session_dispose", { sessionId: created }).catch(() => undefined);
      return created;
    }
    setUi((prev) => ({
      ...prev,
      chats: prev.chats.map((c) => (c.id === chat.id ? { ...c, sessions: { ...c.sessions, [agentId]: created } } : c)),
    }));
    let textToSend = body;
    if (!fresh.dmAgent) {
      const tp = await writeTranscript(fresh);
      const freshBody = opts?.buildFreshBody ? await opts.buildFreshBody() : body;
      textToSend = (standaloneOnly(agentId) ? soloContext(fresh, tp) : threadContext(fresh, tp)) + freshBody;
    }
    try {
      await sendWithPolicy(sid, textToSend, execAllowFallback);
    } catch (e) {
      if (isSendTimeoutError(e)) discardTimedOutSession(sid);
      throw e;
    }
    nlog("deliver.created_ok", { chat: chat.id, agent: agentId, sid });
    return sid;
  };

  // ---------- Board-style notifications ----------
  // A new post in a shared thread notifies every participant: "there
  // is something new, check the thread and reply if needed". The
  // notification carries a digest of the recent posts so the agent
  // literally checks the thread. An agent that has nothing to add
  // answers [[no-reply]], which never reaches the thread. No relay /
  // share / skip system messages are produced at all.

  const transcriptHead = (chat: ChatThread): string => {
    const proj = chat.projectId ? stateRef.current.projects.find((p) => p.id === chat.projectId) : undefined;
    const parts = participantsOf(chat);
    const roleLine = isMultiAgentThread(chat, parts)
      ? `Role: ${formatParticipantRolesList(parts, chat.participantRoles, nameOf)}\n`
      : "";
    return `# スレッド「${chat.title}」全文\n\nプロジェクト: ${proj ? `${proj.name}（${proj.folder}）` : "なし"}\n参加者: ${parts.map((id) => `${nameOf(id)}（@${id}）`).join("、")}\n${roleLine}オーナー表記: 発言者ラベルの ${USER_MARKER} はオーナー（このアプリの利用者、表示名「${userDisplayName(stateRef.current)}」）です。\n`;
  };

  // One transcript entry per post. The heading carries the message
  // id as an HTML comment: the Rust side treats the file as an
  // append-only log and uses the marker to never write a post
  // twice, so history survives the in-memory ring buffer (item 90).
  const transcriptEntry = (m: Msg): { id: string; block: string } => {
    const who = m.kind === "user" ? USER_MARKER : nameOf(m.agentId ?? "");
    const when = new Date(m.ts).toLocaleString("ja-JP", { hour12: false });
    const reply = m.replyTo ? `（${m.replyTo.agentId ? m.replyTo.name : USER_MARKER} への返信）` : "";
    return { id: m.id, block: `## [${when}] ${who}${reply} <!-- msg:${m.id} -->\n\n${formatMsgBodyForAgent(m)}` };
  };

  // Agents cannot read the thread themselves; the host keeps a full
  // transcript file per shared thread (the project's .aurqis2/threads,
  // or app data for project-less threads) and notifications name the
  // path, so an agent can go and read the whole history when needed.
  // The file is append-only on the Rust side (item 90): every post in
  // state is offered on each call and only the ones not yet in the
  // file are appended, so posts later evicted from the in-memory
  // ring buffer are NOT lost from the record. The sig gate here only
  // avoids redundant invokes when the visible set did not change.
  const writeTranscript = async (chat: ChatThread, extra?: Msg): Promise<string | undefined> => {
    let msgs = stateRef.current.messages
      .filter((m) => m.chatId === chat.id && (m.kind === "user" || m.kind === "agent") && !m.streaming);
    if (extra && !msgs.some((m) => m.id === extra.id)) msgs = [...msgs, extra];
    const last = msgs[msgs.length - 1];
    const sig = `${msgs.length}:${last ? `${last.id}:${last.text.length}` : ""}`;
    const cached = transcriptPathRef.current.get(chat.id);
    if (cached && transcriptSigRef.current.get(chat.id) === sig) return cached;
    const proj = chat.projectId ? stateRef.current.projects.find((p) => p.id === chat.projectId) : undefined;
    try {
      const path = await invoke<string>("write_thread_transcript", {
        chatId: chat.id, folder: proj?.folder ?? null,
        head: transcriptHead(chat), entries: msgs.map(transcriptEntry),
      });
      transcriptPathRef.current.set(chat.id, path);
      transcriptSigRef.current.set(chat.id, sig);
      return path;
    } catch {
      return cached;
    }
  };

  // Item 109: merge any transcript posts missing from state
  // back into the chat (returns how many were restored, or -1
  // when the thread has no transcript file).
  const restoreFromTranscript = async (chat: ChatThread): Promise<number> => {
    const proj = chat.projectId ? stateRef.current.projects.find((p) => p.id === chat.projectId) : undefined;
    let text: string;
    try {
      text = await invoke<string>("read_thread_transcript", { chatId: chat.id, folder: proj?.folder ?? null });
    } catch (err) { nlog("restore.chat", { chat: chat.id, result: "no-file", err: String(err) }); return -1; }
    if (!stateRef.current.chats.some((c) => c.id === chat.id)) return 0;
    const nameToId = new Map<string, string>();
    for (const a of agentListRef.current) nameToId.set(agentName(a.id), a.id);
    const parsed = parseTranscript(text, chat.id, nameToId, [userDisplayName(stateRef.current), "ユーザー", "User", ...(stateRef.current.pastUserNames ?? [])]);
    const have = new Set(stateRef.current.messages.filter((m) => m.chatId === chat.id).map((m) => m.id));
    const fresh = parsed.filter((m) => !have.has(m.id));
    nlog("restore.chat", { chat: chat.id, result: "parsed", chars: text.length, parsed: parsed.length, fresh: fresh.length });
    if (fresh.length > 0) {
      setUi((prev) => {
        if (!prev.chats.some((c) => c.id === chat.id)) return prev;
        const haveNow = new Set(prev.messages.map((m) => m.id));
        const add = fresh.filter((m) => !haveNow.has(m.id));
        if (add.length === 0) return prev;
        return { ...prev, messages: [...prev.messages, ...add].sort((a, b) => a.ts - b.ts) };
      });
    }
    return fresh.length;
  };

  // Item 109: at startup, self-heal every shared thread whose
  // posts were evicted before item 106 landed. Dedup by id
  // makes this a no-op when nothing is missing.
  const restoreAllTranscripts = async () => {
    const shared = stateRef.current.chats.filter((c) => !c.dmAgent);
    nlog("restore.start", { chats: stateRef.current.chats.length });
    await Promise.allSettled(
      shared.map((chat) =>
        restoreFromTranscript(chat).catch((err) => {
          nlog("restore.chat", { chat: chat.id, result: "error", err: String(err) });
          return -1;
        }),
      ),
    );
  };

  const formatDigestPost = (m: Msg, isLatest = true): string => {
    const who = m.kind === "user" ? USER_MARKER : agentName(m.agentId ?? "");
    const reply = m.replyTo ? `（${m.replyTo.agentId ? m.replyTo.name : USER_MARKER} への返信）` : "";
    const full = formatMsgBodyForAgent(m);
    const body = compressDigestBody(full, { isLatest, msgId: m.id });
    return `${who}${reply}：${body}`;
  };

  const formatDigestList = (msgs: readonly Msg[], latestCount = 1): string => {
    const splitAt = Math.max(0, msgs.length - latestCount);
    return msgs.map((m, i) => formatDigestPost(m, i >= splitAt)).join("\n");
  };

  const recentDigest = (chat: ChatThread, extra?: Msg): string => {
    let msgs = stateRef.current.messages
      .filter((m) => m.chatId === chat.id && (m.kind === "user" || m.kind === "agent") && !m.streaming);
    // The post that triggered this notification was pushed to state a
    // moment ago and may not be visible through stateRef yet (or is
    // still flagged streaming); merge it in explicitly or the digest
    // arrives empty and agents rightly stay silent.
    if (extra && !msgs.some((m) => m.id === extra.id)) msgs = [...msgs, extra];
    return formatDigestList(msgs.slice(-10), 1);
  };

  const notifyText = (chat: ChatThread, extra?: Msg, transcriptPath?: string, digest?: string, workflowNote?: string): string => {
    const latestChat = stateRef.current.chats.find((c) => c.id === chat.id) ?? chat;
    const parts = participantsOf(latestChat);
    const roleSummary = buildNotifyRoleSummary(
      parts,
      latestChat.participantRoles,
      nameOf,
      USER_MARKER,
      pendingReviewsRef.current.get(latestChat.id),
      !!stateRef.current.autoMergeOnConductorComplete,
    );
    const noteBlock = workflowNote ? `\n\n${workflowNote}` : "";
    return `【新着】スレッド「${latestChat.title}」に新しい発言があります。（発言者ラベルの ${USER_MARKER} はオーナーです）\n\n―― 直近の発言 ――\n${digest ?? recentDigest(latestChat, extra)}${noteBlock}${roleSummary}\n\n返事が必要だと思えば返信してください。不要なら [[no-reply]] とだけ返してください（スレッドには表示されません）。${transcriptPath ? `\n\nこのスレッドの全文（直近10件より前の発言も含む）はファイルにあります。経緯が必要なら読んでください：\n${transcriptPath}` : ""}`;
  };

  const compactNotifyText = (
    chat: ChatThread,
    deltaBody: string,
    includeRoleSummary: boolean,
    workflowNote?: string,
  ): string => {
    const latestChat = stateRef.current.chats.find((c) => c.id === chat.id) ?? chat;
    const parts = participantsOf(latestChat);
    const roleSummary = includeRoleSummary
      ? buildNotifyRoleSummary(
          parts,
          latestChat.participantRoles,
          nameOf,
          USER_MARKER,
          pendingReviewsRef.current.get(latestChat.id),
          !!stateRef.current.autoMergeOnConductorComplete,
        )
      : "";
    const noteBlock = workflowNote ? `\n\n${workflowNote}` : "";
    return `【新着】スレッド「${latestChat.title}」の未読発言：\n${deltaBody}${noteBlock}${roleSummary}\n\n不要なら [[no-reply]]。`;
  };

  // ---------- Digest selection (decision adapter) ----------
  // In a long shared thread the plain digest only shows the newest
  // 10 posts, relevant or not. When a decision adapter is
  // configured (Jev, Clef, any system-one backend), it scores the
  // older posts against the newest ones: posts a recipient still
  // needs in view are kept verbatim in the digest, the rest are
  // left to the transcript file. The newest posts are always
  // pinned. No decision adapter, a judge failure, or a short
  // thread all fall back to the plain digest.
  const DIGEST_PIN_RECENT = 6;
  const DIGEST_CANDIDATE_CAP = 40;
  const DIGEST_KEEP_THRESHOLD = 0.5;

  const digestMessages = (chat: ChatThread, extra?: Msg): Msg[] => {
    let msgs = stateRef.current.messages
      .filter((m) => m.chatId === chat.id && (m.kind === "user" || m.kind === "agent") && !m.streaming);
    if (extra && !msgs.some((m) => m.id === extra.id)) msgs = [...msgs, extra];
    return msgs;
  };

  const selectDigest = (chat: ChatThread, extra?: Msg): Promise<string> => {
    const msgs = digestMessages(chat, extra);
    if (msgs.length <= 10) return Promise.resolve(recentDigest(chat, extra));
    const cacheKey = `${chat.id}:${msgs[msgs.length - 1].id}`;
    const hit = digestCacheRef.current.get(cacheKey);
    if (hit) return hit;
    const promise = (async (): Promise<string> => {
      const fallback = recentDigest(chat, extra);
      const dref = decisionRef.current;
      if (!isDecisionUsable(dref.manifest, dref.credState)) return fallback;
      const manifest = dref.manifest!;
      try {
        const pinned = msgs.slice(-DIGEST_PIN_RECENT);
        const candidates = msgs.slice(0, msgs.length - DIGEST_PIN_RECENT).slice(-DIGEST_CANDIDATE_CAP);
        if (candidates.length === 0) return fallback;
        const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
        const state = `共有スレッド「${chat.title}」に新しい発言がありました。発言者ラベルの ${USER_MARKER} はオーナー（このアプリの利用者）です。通知のダイジェストに残すべき過去の発言を選んでください。\n\n―― 最新の発言（常にダイジェストに残ります）――\n${pinned.map((m) => formatDigestPost({ ...m, text: clip(m.text, 600) })).join("\n")}\n\n―― 候補の過去発言 ――\n${candidates.map((m, i) => {
          const who = m.kind === "user" ? USER_MARKER : agentName(m.agentId ?? "");
          return `[c${i}] ${who}：${clip(m.text, 400)}`;
        }).join("\n")}\n\n各候補について、受け手のエージェントが最新の発言に適切に応答するために、その候補を今も把握している必要があるかを判定してください。担当作業の前提、未解決の質問・依頼、決定事項に関わるものは必要です。決着済みの話題、相づち、重複は不要です。迷った場合は必要側に倒してください。`;
        const questions: [string, string][] = candidates.map((_, i) => [`c${i}`, `命題：候補の過去発言 c${i} は、受け手が最新の発言に適切に応答するために今も把握している必要がある。`]);
        const raw = await invoke<string>("decision_judge", { adapterId: manifest.id, state, questions });
        const parsed = JSON.parse(raw) as { answers?: Record<string, { noul?: number }>; result?: { answers?: Record<string, { noul?: number }> } };
        const answers = parsed.answers ?? parsed.result?.answers ?? {};
        const kept = candidates.filter((_, i) => {
          const p = answers[`c${i}`]?.noul;
          return p === undefined || p >= DIGEST_KEEP_THRESHOLD;
        });
        const dropped = candidates.length - kept.length;
        nlog("digest.selected", { chat: chat.id, kept: kept.length, dropped, candidates: candidates.length, judge: manifest.id });
        if (dropped === 0) return fallback;
        const note = `（古い発言${dropped}件は、今回の応答には関連が薄いと判定され省略されました。全文は下記のスレッドファイルにあります）\n`;
        return note + formatDigestList([...kept, ...pinned], 1);
      } catch (err) {
        nlog("digest.error", { chat: chat.id, err: String(err) });
        return fallback;
      }
    })();
    digestCacheRef.current.set(cacheKey, promise);
    if (digestCacheRef.current.size > 64) digestCacheRef.current.clear();
    return promise;
  };

  const notifyAgent = (
    chat: ChatThread,
    agentId: string,
    extra?: Msg,
    opts?: { bypassGate?: boolean; note?: string; interrupt?: boolean },
  ) => {
    if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
    const key = busyKey(chat.id, agentId);
    const buildPendingEntry = (): PendingNotifyEntry => {
      const prev = pendingNotify.current.get(key);
      const bypassGate = Boolean(opts?.bypassGate || opts?.interrupt || prev?.bypassGate);
      const note = opts?.note ?? prev?.note;
      return {
        triggerId: extra?.id ?? null,
        at: Date.now(),
        ...(bypassGate ? { bypassGate: true } : {}),
        ...(note ? { note } : {}),
      };
    };
    if (isRateHeld(chat.id, agentId)) {
      pendingNotify.current.set(key, buildPendingEntry());
      savePendingQueues();
      nlog("notify.held_ratelimit", { chat: chat.id, agent: agentId, trigger: extra?.id ?? null, until: rateHoldUntil(chat.id, agentId) });
      return;
    }
    if (busyRef.current[key]) {
      pendingNotify.current.set(key, buildPendingEntry());
      savePendingQueues();
      nlog("notify.coalesced", { chat: chat.id, agent: agentId, trigger: extra?.id ?? null, interrupt: !!opts?.interrupt });
      if (opts?.interrupt) {
        maybeCutWait(chat, agentId);
        const liveChat = stateRef.current.chats.find((c) => c.id === chat.id) ?? chat;
        const sid = liveChat.sessions[agentId];
        if (sid) {
          nlog("notify.interrupt", { chat: chat.id, agent: agentId, session: sid, trigger: extra?.id ?? null });
          void invoke("session_interrupt", { sessionId: sid }).catch(() => undefined);
        }
      } else {
        maybeCutWait(chat, agentId);
      }
      return;
    }
    busyRef.current = { ...busyRef.current, [key]: true };
    setBusy((prev) => ({ ...prev, [key]: true }));
    void (async () => {
      try {
        const liveChat = stateRef.current.chats.find((c) => c.id === chat.id) ?? chat;
        const tp = liveChat.dmAgent ? undefined : await writeTranscript(liveChat, extra);
        if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
        const latestChat = stateRef.current.chats.find((c) => c.id === chat.id) ?? liveChat;
        const currentSid = latestChat.sessions[agentId];
        const cursor = stateRef.current.deliveryCursors?.[key];
        const useDelta = !latestChat.dmAgent && canUseDeltaDelivery(cursor, currentSid);
        const parts = participantsOf(latestChat);
        const roleSig = buildSessionRoleSignature({
          participants: parts,
          roles: latestChat.participantRoles,
          reviews: pendingReviewsRef.current.get(latestChat.id),
          autoMergeToMain: !!stateRef.current.autoMergeOnConductorComplete,
        });

        noteTurnTrigger(chat.id, agentId, extra);
        const cursorTarget = pickLatestMsgTarget(stateRef.current.messages, chat.id, extra);
        if (cursorTarget) pendingTurnCursorRef.current.set(key, cursorTarget);

        const buildFullNotify = async () => {
          const digest = latestChat.dmAgent ? undefined : await selectDigest(latestChat, extra);
          return notifyText(latestChat, extra, tp, digest, opts?.note);
        };

        let bodyToSend: string;
        let roleChanged = true;
        if (useDelta && cursor && currentSid) {
          const unread = selectDeltaMessages({
            messages: digestMessages(latestChat, extra),
            cursor,
            recipientAgentId: agentId,
            extra,
          });
          const deltaBody = formatDigestList(unread, 2);
          roleChanged = sessionRoleSigRef.current.get(currentSid) !== roleSig;
          bodyToSend = compactNotifyText(latestChat, deltaBody, roleChanged, opts?.note);
          nlog("notify.delta", { chat: chat.id, agent: agentId, unread: unread.length, roleChanged });
        } else {
          bodyToSend = await buildFullNotify();
        }
        if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
        const deliveredSid = await deliver(latestChat, agentId, bodyToSend, useDelta ? { buildFreshBody: buildFullNotify } : undefined);
        sessionRoleSigRef.current.set(deliveredSid, roleSig);
        const actualMode: "delta" | "full" = useDelta && deliveredSid === currentSid ? "delta" : "full";
        if (!latestChat.dmAgent) {
          const estimatedFullChars = actualMode === "delta"
            ? notifyText(latestChat, extra, tp, recentDigest(latestChat, extra), opts?.note).length
            : bodyToSend.length;
          setUi((prev) => {
            if (!prev.chats.some((c) => c.id === chat.id)) return prev;
            const nextStats = recordDeliveryEfficiency(prev.contextEfficiency?.[chat.id], {
              mode: actualMode,
              sentChars: bodyToSend.length,
              estimatedFullChars,
              roleOmitted: actualMode === "delta" && !roleChanged,
            });
            return {
              ...prev,
              contextEfficiency: { ...(prev.contextEfficiency ?? {}), [chat.id]: nextStats },
            };
          });
        }
        nlog("notify.delivered", { chat: chat.id, agent: agentId, trigger: extra?.id ?? null, mode: actualMode });
      }
      catch (err) {
        pendingTurnCursorRef.current.delete(key);
        if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
        busyRef.current = { ...busyRef.current, [key]: false };
        setBusy((prev) => ({ ...prev, [key]: false }));
        // "A turn is already pending" means the agent still has an
        // unprocessed turn that will see this post; not an error.
        if (/already pending/i.test(String(err))) { nlog("notify.already_pending", { chat: chat.id, agent: agentId }); return; }
        nlog("notify.error", { chat: chat.id, agent: agentId, err: String(err) });
        setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
          ? { ...prev, messages: [...prev.messages, { id: uid("m"), chatId: chat.id, kind: "system", text: tf("{name} への通知エラー: {error}", { name: agentName(agentId), error: String(err) }), ts: Date.now() }] }
          : prev));
      }
    })();
  };

  // ---------- Decision gate (decision adapters) ----------
  // When enabled with an API key set, broadcast notifications to the
  // fast local / direct agents (claude-code, codex, antigravity, API
  // adapters) are judged first by the decision adapter in ONE call
  // covering all idle recipients: only those judged likely to reply
  // are actually notified, saving their no-reply turns. Queue and
  // remote-relay adapters are slow anyway (pickup cycles), so they
  // always pass through, as does anyone @mentioned in the triggering
  // post. Busy agents are judged when their coalesced notification is
  // flushed. Any decision adapter failure fails open (everyone is
  // notified).
  const GATE_AGENTS = DECISION_GATE_ADAPTERS;
  const GATE_THRESHOLD = 0.3;
  const gateRecord = (chat: ChatThread, agentId: string, text: string) => {
    setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
      ? { ...prev, messages: [...prev.messages, { id: uid("m"), chatId: chat.id, kind: "activity" as const, text, ts: Date.now(), agentId }] }
      : prev));
  };
  const fanoutNotify = (chat: ChatThread, agentIds: string[], extra?: Msg, opts?: FanoutNotifyOptions) => {
    if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
    if (agentIds.length === 0) return;
    const bypassSet = new Set<string>(opts?.bypassGateFor ?? []);
    const interruptSet = new Set<string>(opts?.interruptAgents ?? []);
    // Direct replies targeting a specific agent should never be dropped by the decision gate.
    if (extra?.kind === "user" && extra.replyTo?.agentId) {
      bypassSet.add(extra.replyTo.agentId);
    }
    nlog("fanout.start", {
      chat: chat.id,
      targets: agentIds,
      bypass: [...bypassSet],
      interrupt: [...interruptSet],
      trigger: extra ? { id: extra.id, author: extra.agentId ?? "user", head: extra.text.slice(0, 60) } : null,
    });
    // Defense in depth (protocol v1.6 §5): a standalone-only agent
    // is reachable through fan-out only in its own solo thread —
    // never from a shared thread, whatever list the caller built.
    const allowed = agentIds.filter((a) => {
      if (!standaloneOnly(a)) return true;
      const parts = participantsOf(chat);
      const solo = !chat.dmAgent && parts.length === 1 && parts[0] === a;
      if (!solo) nlog("fanout.blocked_standalone", { chat: chat.id, agent: a });
      return solo;
    });
    // Standalone-only agents are conversationalists: the user's
    // post reaches them as a plain dialogue turn (the raw text,
    // DM-style), never as a board notification with a digest and a
    // [[no-reply]] convention. Their replies always post.
    const board: string[] = [];
    for (const a of allowed) {
      if (standaloneOnly(a) && extra && !extra.agentId) {
        nlog("fanout.dmstyle", { chat: chat.id, agent: a, trigger: extra.id });
        deliverDirect(chat, a, formatMsgBodyForAgent(extra), { id: extra.id, at: extra.ts });
      } else {
        board.push(a);
      }
    }
    const idle: string[] = [];
    for (const a of board) {
      if (busyRef.current[busyKey(chat.id, a)]) {
        notifyAgent(chat, a, extra, {
          bypassGate: bypassSet.has(a) || interruptSet.has(a),
          interrupt: interruptSet.has(a),
          note: opts?.note,
        });
      } else {
        idle.push(a);
      }
    }
    if (idle.length === 0) return;
    const dref = decisionRef.current;
    // adaptersRef, not the closure `adapters`: this function is also
    // reached from the long-lived adapter-event listener, whose
    // first-render closure still holds the initial empty array, and
    // with an empty list parseMentions resolves nothing — @mentions
    // then never bypass the decision gate for agent posts (observed
    // 2026-11-19: a post explicitly @mentioning codex was gate-judged
    // and skipped at 0.28).
    const mentioned = parseMentions(extra?.text ?? "", agentListRef.current);
    const judged = isDecisionUsable(dref.manifest, dref.credState)
      ? idle.filter((a) => GATE_AGENTS.has(adapterIdOf(stateRef.current, a)) && !mentioned.includes(a) && !bypassSet.has(a) && !interruptSet.has(a))
      : [];
    for (const a of idle) {
      if (!judged.includes(a)) {
        notifyAgent(chat, a, extra, {
          bypassGate: bypassSet.has(a) || interruptSet.has(a),
          note: opts?.note,
        });
      }
    }
    if (judged.length === 0) return;
    const manifest = dref.manifest;
    if (!manifest) return;
    void (async () => {
      try {
        const liveChat = stateRef.current.chats.find((c) => c.id === chat.id) ?? chat;
        const liveParts = participantsOf(liveChat);
        const roleGateNote = isMultiAgentThread(liveChat, liveParts)
          ? (() => {
              const summary = formatParticipantRolesList(liveParts, liveChat.participantRoles, nameOf);
              const missing = getMissingRoleAgents(liveParts, liveChat.participantRoles);
              return missing.length > 0
                ? `\n現在の Role 割り当て: ${summary}（未決定の Role があるため、Role 決定に関する議論・割り当てには関係するエージェントが応答すべきです）`
                : `\n現在の Role 割り当て: ${summary}`;
            })()
          : "";
        const state = `共有スレッド「${liveChat.title}」に新しい発言がありました。発言者ラベルの ${USER_MARKER} はオーナー（このアプリの利用者）です。${roleGateNote}\n以下は直近の発言です。\n\n${recentDigest(liveChat, extra)}\n\n各エージェントについて、そのエージェントがこの新着発言に返信すべきかどうかを判定してください。返信すべきなのは、そのエージェントへの質問・依頼・メンション、そのエージェントが担当している作業・Role に関わる内容、議論への実質的な追加がある場合です。なお、Role は主に実作業（指揮・実装・レビュー）の担当区分であり、設計議論・相談・意見交換への実質的な参加は担当 Role に関係なく返信すべき対象に含まれます。相づち、他の人が既に答えた内容の繰り返しには返信は不要です。ただし、スレッド自体が雑談・歓談のためのものなら、雑談に参加すること（話題への感想や、自分の好きなもの・経験を出すこと）自体が実質的な追加になります。雑談であることだけを理由に返信不要とはしないでください。迷った場合は返信すべき側に倒してください。`;
        const questions: [string, string][] = judged.map((a, i) => [`q${i}`, `命題：エージェント「${agentName(a)}」は、この新着発言に対して返信すべきである。`]);
        const raw = await invoke<string>("decision_judge", { adapterId: manifest.id, state, questions });
        const parsed = JSON.parse(raw) as { answers?: Record<string, { noul?: number }>; result?: { answers?: Record<string, { noul?: number }> } };
        const answers = parsed.answers ?? parsed.result?.answers ?? {};
        if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
        judged.forEach((a, i) => {
          const p = answers[`q${i}`]?.noul;
          if (p === undefined || p >= GATE_THRESHOLD) { nlog("gate.pass", { chat: chat.id, agent: a, p: p ?? null }); notifyAgent(chat, a, extra, { note: opts?.note }); }
          else { nlog("gate.skip", { chat: chat.id, agent: a, p }); gateRecord(chat, a, tf("{v}: {name} への通知をスキップ（返信すべき確率 {v2}）", { v: manifest.name, name: agentName(a), v2: p.toFixed(2) })); if (extra) { addSeenMark(extra.id, a); commitSeenCursorForAgent(chat.id, a, extra); } }
        });
      } catch (err) {
        if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
        nlog("gate.error", { chat: chat.id, judged, err: String(err) });
        for (const a of judged) notifyAgent(chat, a, extra, { note: opts?.note });
        gateRecord(chat, manifest.id, tf("{v}: 判定に失敗したため全員に通知しました（{error}）", { v: manifest.name, error: String(err) }));
      }
    })();
  };

  // Item 93: if the agent is parked in an auto-continuation wait
  // AND a user post is queued for it (either queue), cancel just
  // that wait. Checked at both moments the two conditions can
  // complete: when a post queues (deliverDirect / notifyAgent) and
  // when the wait starts (turn.waiting). The adapter matches the
  // waitId, so a request that arrives after the wait already ended
  // is a no-op and can never disturb a running generation.
  const maybeCutWait = (chat: ChatThread, agentId: string) => {
    const key = busyKey(chat.id, agentId);
    const w = continuationWaitRef.current.get(key);
    if (!w) return;
    const hasDirect = (pendingDirect.current.get(key)?.length ?? 0) > 0;
    if (!hasDirect && !pendingNotify.current.has(key)) return;
    nlog("notify.cut_wait", { chat: chat.id, agent: agentId, waitId: w.waitId });
    void invoke("session_cancel_wait", { sessionId: w.sessionId, waitId: w.waitId }).catch(() => undefined);
  };

  const deliverDirect = (chat: ChatThread, agentId: string, text: string, meta?: { id?: string | null; at?: number; restored?: boolean }) => {
    if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
    const key = busyKey(chat.id, agentId);
    const entry: PendingDirectEntry = { id: meta?.id ?? null, text, at: meta?.at ?? Date.now(), restored: meta?.restored };
    if (isRateHeld(chat.id, agentId)) {
      const q = pendingDirect.current.get(key) ?? [];
      q.push(entry);
      pendingDirect.current.set(key, q);
      savePendingQueues();
      nlog("notify.held_ratelimit", { chat: chat.id, agent: agentId, direct: true, until: rateHoldUntil(chat.id, agentId) });
      return;
    }
    if (busyRef.current[key]) {
      const q = pendingDirect.current.get(key) ?? [];
      q.push(entry);
      pendingDirect.current.set(key, q);
      savePendingQueues();
      // First of the two check moments (item 93): the post may
      // queue after the wait already started.
      maybeCutWait(chat, agentId);
      return;
    }
    deliverEntryNow(chat, agentId, entry);
  };

  // Deliver one direct entry to the agent right away; the caller
  // has already decided it must not wait in the queue. Also used
  // by the queued-message stack's "send now" action, which
  // bypasses the busy wait on purpose.
  const deliverEntryNow = (chat: ChatThread, agentId: string, entry: PendingDirectEntry) => {
    const key = busyKey(chat.id, agentId);
    // A post restored after a restart is delivered with a short
    // host note carrying its original send time (item 92), so the
    // agent can tell it arrived late. The user's text itself is
    // passed through unchanged after the note.
    const deliverText = entry.restored
      ? `（再配送のお知らせ：この投稿は ${new Date(entry.at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} に送られたものです）\n${entry.text}`
      : entry.text;
    busyRef.current = { ...busyRef.current, [key]: true };
    setBusy((prev) => ({ ...prev, [key]: true }));
    if (entry.id) noteTurnTrigger(chat.id, agentId, stateRef.current.messages.find((m) => m.id === entry.id));
    const directTarget = entry.id
      ? { msgId: entry.id, ts: entry.at }
      : pickLatestMsgTarget(stateRef.current.messages, chat.id);
    if (directTarget) pendingTurnCursorRef.current.set(key, directTarget);
    void (async () => {
      try { await deliver(chat, agentId, deliverText); }
      catch (err) {
        pendingTurnCursorRef.current.delete(key);
        if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
        busyRef.current = { ...busyRef.current, [key]: false };
        setBusy((prev) => ({ ...prev, [key]: false }));
        setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
          ? { ...prev, messages: [...prev.messages, { id: uid("m"), chatId: chat.id, kind: "system", text: tf("{name} への送信エラー: {error}", { name: agentName(agentId), error: String(err) }), ts: Date.now() }] }
          : prev));
      }
    })();
  };

  // Called when an agent's turn ends: deliver whatever piled up while
  // it was busy (DM texts in order, or one coalesced notification).
  const flushPending = (chat: ChatThread, agentId: string) => {
    const liveChat = stateRef.current.chats.find((c) => c.id === chat.id);
    if (!liveChat) return;
    const key = busyKey(liveChat.id, agentId);
    if (isRateHeld(liveChat.id, agentId)) { nlog("flush.held_ratelimit", { chat: liveChat.id, agent: agentId, until: rateHoldUntil(liveChat.id, agentId) }); return; }
    const q = pendingDirect.current.get(key);
    nlog("flush", { chat: liveChat.id, agent: agentId, directQueued: q?.length ?? 0, notifyPending: pendingNotify.current.has(key) });
    if (q && q.length > 0) {
      const next = q.shift()!;
      if (q.length === 0) pendingDirect.current.delete(key);
      savePendingQueues();
      deliverDirect(liveChat, agentId, next.text, next);
      return;
    }
    if (pendingNotify.current.has(key)) {
      const pend = pendingNotify.current.get(key);
      pendingNotify.current.delete(key);
      savePendingQueues();
      // Items 107/108: hand the original trigger post along, so
      // the flushed turn is judged on it and the reply can quote
      // it (previously the flush dropped the trigger entirely).
      const trig = pend?.triggerId ? stateRef.current.messages.find((m) => m.id === pend.triggerId) : undefined;
      fanoutNotify(liveChat, [agentId], trig, {
        ...(pend?.bypassGate ? { bypassGateFor: [agentId] } : {}),
        ...(pend?.note ? { note: pend.note } : {}),
      });
    }
  };

  const clearTurnAndFlush = (chat: ChatThread, agentId: string, key: string) => {
    relayMarks.current.delete(key);
    continuationWaitRef.current.delete(key);
    turnTriggerRef.current.delete(key);
    busyRef.current = { ...busyRef.current, [key]: false };
    setBusy((prev) => ({ ...prev, [key]: false }));
    flushPending(chat, agentId);
  };

  // Queued-message stack actions. Cancel drops the entry without
  // delivering it (the post itself stays in the chat history).
  // Send-now removes the entry and delivers it immediately, even
  // while the agent is mid-turn.
  const cancelQueuedDirect = (key: string, entry: PendingDirectEntry) => {
    const q = pendingDirect.current.get(key);
    if (!q) return;
    const idx = q.indexOf(entry);
    if (idx < 0) return;
    q.splice(idx, 1);
    if (q.length === 0) pendingDirect.current.delete(key);
    savePendingQueues();
    nlog("queue.cancel", { key });
  };

  const forceSendQueuedDirect = (key: string, entry: PendingDirectEntry) => {
    const chatId = extractChatIdFromBusyKey(key);
    const sep = key.lastIndexOf(":");
    const agentId = sep >= 0 ? key.slice(sep + 1) : "";
    const chat = chatId ? stateRef.current.chats.find((cc) => cc.id === chatId) : undefined;
    const q = pendingDirect.current.get(key);
    if (!chat || !agentId || !q) return;
    const idx = q.indexOf(entry);
    if (idx < 0) return;
    q.splice(idx, 1);
    if (q.length === 0) pendingDirect.current.delete(key);
    savePendingQueues();
    nlog("queue.force_send", { chat: chat.id, agent: agentId });
    deliverEntryNow(chat, agentId, entry);
  };


  // Item 92: restore the persisted delivery queues once at startup
  // (after the adapters load) and flush each surviving key. Entries
  // whose chat is gone, or whose agent is now OFF, are dropped —
  // the post itself stays in the chat history; only the pending
  // delivery ends. Delivery removes entries as adapters accept
  // them; anything still queued re-persists with its original id
  // and timestamp.
  const restorePendingQueues = () => {
    pendingQueuesRestoredRef.current = true;
    const rawData = ((): unknown => {
      try {
        const raw = localStorage.getItem(PENDING_STORE_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch { return null; }
    })();
    if (!rawData) return;
    const validChatIds = new Set(stateRef.current.chats.map((c) => c.id));
    const { payload, changed } = prunePendingQueuePayload(rawData, validChatIds);
    const keys = new Set<string>();
    for (const [k, arr] of Object.entries(payload.direct)) {
      const entries = arr.map((e) => ({ ...e, restored: true }));
      if (entries.length > 0) {
        const existing = pendingDirect.current.get(k);
        pendingDirect.current.set(k, existing ? [...entries, ...existing] : entries);
        keys.add(k);
      }
    }
    for (const [k, v] of Object.entries(payload.notify)) {
      if (!pendingNotify.current.has(k)) {
        pendingNotify.current.set(k, { ...v, restored: true });
      }
      keys.add(k);
    }
    if (keys.size === 0) {
      if (changed) savePendingQueues();
      return;
    }
    nlog("pending.restored", { keys: [...keys] });
    for (const key of keys) {
      const chatId = extractChatIdFromBusyKey(key);
      const sep = key.lastIndexOf(":");
      const agentId = sep >= 0 ? key.slice(sep + 1) : "";
      const chat = chatId ? stateRef.current.chats.find((c) => c.id === chatId) : undefined;
      if (!chat || !agentId || stateRef.current.agentOff?.[agentId]) {
        pendingDirect.current.delete(key);
        pendingNotify.current.delete(key);
        nlog("pending.drop", { key, reason: !chat ? "chat-gone" : "agent-off" });
        continue;
      }
      flushPending(chat, agentId);
    }
    savePendingQueues();
  };

  // Name lookup via the ref: engine functions are captured by the
  // long-lived event listener, where closure state would be stale.

  return {
    deliver,
    restoreFromTranscript,
    restoreAllTranscripts,
    fanoutNotify,
    maybeCutWait,
    deliverDirect,
    flushPending,
    clearTurnAndFlush,
    cancelQueuedDirect,
    forceSendQueuedDirect,
    restorePendingQueues,
  };
}
