import { isUntitledThread } from "../stored-text";
import { tf } from "../i18n";
import { readAppResource } from "../mcp-app-view";
import { reduceRightTabs } from "../right-tabs";
import type React from "react";
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  defaultProjectNameFromFolder,
  parseOptionalNonEmptyString,
  planCreateThread,
  planSetThreadModel,
  validatePostMessageText,
} from "../mcp-tools";
import { isPendingMessage } from "../chat-cleanup";
import { clearTurnSendKeys, type TurnSendTracker } from "../turn-delivery";
import type { AdapterInfo, ChatThread, DescribeResult, Msg, Project, UiState } from "../types";
import { adapterIdOf, busyKey, effectiveAgents, uid } from "../helpers";

export interface UseMcpBridgeParams {
  stateRef: React.MutableRefObject<UiState>;
  commitUi: (updater: (prev: UiState) => UiState) => UiState;
  adaptersRef: React.MutableRefObject<AdapterInfo[]>;
  describesRef: React.MutableRefObject<Record<string, DescribeResult>>;
  busyRef: React.MutableRefObject<Record<string, boolean>>;
  setBusy: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  relayMarks: React.MutableRefObject<Set<string>>;
  continuationWaitRef: React.MutableRefObject<Map<string, { waitId: string; sessionId: string }>>;
  turnTriggerRef: React.MutableRefObject<Map<string, { msgId: string; agentId?: string; name: string; excerpt: string }>>;
  turnSendTrackerRef: React.MutableRefObject<TurnSendTracker>;
  sessionInfoCache: React.MutableRefObject<Map<string, { cwd: string; mode: string; exec: string }>>;
  defaultRoot: string;
  getDefaultRootFallback: () => string;
  participantsOf: (chat: ChatThread) => string[];
  standaloneOnly: (id: string) => boolean;
  nameOf: (id: string) => string;
  targetsFor: (chat: ChatThread, text: string) => string[];
  deliverDirect: (chat: ChatThread, agentId: string, text: string, meta?: { id?: string | null; at?: number; restored?: boolean }) => void;
  fanoutNotify: (chat: ChatThread, agentIds: string[], extra?: Msg) => void;
  stopChatSessions: (chat: ChatThread) => Promise<void>;
  finalizeStrayStreaming: (chatId: string, sessionId?: string) => void;
}

export function useMcpBridge({
  stateRef,
  commitUi,
  adaptersRef,
  describesRef,
  busyRef,
  setBusy,
  relayMarks,
  continuationWaitRef,
  turnTriggerRef,
  turnSendTrackerRef,
  sessionInfoCache,
  defaultRoot,
  getDefaultRootFallback,
  participantsOf,
  standaloneOnly,
  nameOf,
  targetsFor,
  deliverDirect,
  fanoutNotify,
  stopChatSessions,
  finalizeStrayStreaming,
}: UseMcpBridgeParams) {
  const DEFAULT_ROOT = getDefaultRootFallback();
  const handleMcpTool = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const st = stateRef.current;
    switch (tool) {
      case "open_app_view": {
        const view = readAppResource(args);
        const id = uid("app");
        commitUi(prev => reduceRightTabs(prev, {type: "app", id, view}));
        return { tab: `app:${id}`, uri: view.uri };
      }
      case "list_projects":
        return st.projects.map((p) => ({ id: p.id, name: p.name, folder: p.folder, archived: p.archived }));
      case "create_project": {
        const rawFolder = parseOptionalNonEmptyString(args.folder, "folder");
        if (!rawFolder) throw new Error("folder is required");
        const folder = await invoke<string>("mcp_validate_project_dir", { folder: rawFolder });
        const customName = parseOptionalNonEmptyString(args.name, "name");
        const name = customName ?? defaultProjectNameFromFolder(folder);
        const project: Project = { id: uid("p"), name, folder, archived: false, collapsed: false };
        commitUi((prev) => (
          prev.projects.some((p) => p.id === project.id)
            ? prev
            : { ...prev, projects: [...prev.projects, project] }
        ));
        return project;
      }
      case "list_threads": {
        const pid = parseOptionalNonEmptyString(args.projectId, "projectId");
        return st.chats
          .filter((c) => !pid || c.projectId === pid)
          .map((c) => ({
            id: c.id, title: c.title, projectId: c.projectId, dmAgent: c.dmAgent,
            participants: participantsOf(c), archived: !!c.archived, createdAt: c.createdAt,
            messageCount: st.messages.reduce((n, m) => n + (m.chatId === c.id ? 1 : 0), 0),
          }));
      }
      case "create_thread": {
        const latest = stateRef.current;
        const agents = effectiveAgents(latest, adaptersRef.current);
        const plan = planCreateThread({
          args,
          projects: latest.projects,
          chats: latest.chats,
          agents,
          agentOff: latest.agentOff,
          defaultAgent: latest.defaultAgent,
          isStandaloneOnly: standaloneOnly,
          getAgentName: nameOf,
        });
        if (plan.existingDm) {
          let existing = plan.existingDm;
          if (existing.archived) {
            const nextState = commitUi((prev) => ({
              ...prev,
              chats: prev.chats.map((c) => (c.id === existing.id ? { ...c, archived: false } : c)),
            }));
            existing = nextState.chats.find((c) => c.id === existing.id) ?? { ...existing, archived: false };
          }
          return {
            id: existing.id,
            title: existing.title,
            projectId: existing.projectId,
            dmAgent: existing.dmAgent,
            participants: participantsOf(existing),
            existing: true,
          };
        }
        const chat: ChatThread = {
          id: uid("c"),
          title: plan.title,
          projectId: plan.projectId,
          dmAgent: plan.dmAgent,
          cwd: plan.cwdProjectFolder ?? (latest.defaultProjectFolder || defaultRoot || DEFAULT_ROOT),
          responder: plan.responder,
          sessions: {},
          role: "edit",
          model: "",
          effort: "",
          createdAt: Date.now(),
          ...(plan.participants ? { participants: plan.participants } : {}),
        };
        commitUi((prev) => (
          prev.chats.some((c) => c.id === chat.id)
            ? prev
            : { ...prev, chats: [chat, ...prev.chats] }
        ));
        return {
          id: chat.id,
          title: chat.title,
          projectId: chat.projectId,
          dmAgent: chat.dmAgent,
          participants: participantsOf(chat),
        };
      }
      case "read_thread": {
        const chatId = parseOptionalNonEmptyString(args.chatId, "chatId");
        const chat = chatId ? st.chats.find((c) => c.id === chatId) : undefined;
        if (!chat) throw new Error(`thread not found: ${String(args.chatId)}`);
        const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(Math.floor(args.limit), 200) : 50;
        const msgs = st.messages.filter((m) => m.chatId === chat.id).slice(-limit);
        return {
          chatId: chat.id, title: chat.title,
          messages: msgs.map((m) => ({ id: m.id, kind: m.kind, agentId: m.agentId ?? null, text: (m.text ?? "").slice(0, 2000), ts: m.ts })),
        };
      }
      case "list_adapters":
        return adaptersRef.current.map((a) => {
          const d = describesRef.current[a.id];
          return {
            id: a.id, name: a.name, pluginToggle: !!a.pluginToggle,
            capabilities: d?.capabilities ?? null,
            models: (d?.models ?? []).map((m) => m.id),
            agents: effectiveAgents(st, adaptersRef.current).filter((g) => adapterIdOf(st, g.id) === a.id).map((g) => g.id),
          };
        });
      case "list_agents":
        return effectiveAgents(st, adaptersRef.current).map((a) => ({
          id: a.id, name: nameOf(a.id), adapterId: adapterIdOf(st, a.id),
          off: !!st.agentOff?.[a.id],
          isInstance: (st.agents ?? []).some((g) => g.id === a.id),
        }));
      case "post_message": {
        const chatId = parseOptionalNonEmptyString(args.chatId, "chatId");
        if (!chatId) throw new Error("chatId is required");
        const text = validatePostMessageText(args.text);
        const chat = st.chats.find((c) => c.id === chatId);
        if (!chat) throw new Error(`thread not found: ${chatId}`);
        if (chat.archived) throw new Error(`thread is archived: ${chat.id}`);
        if (chat.dmAgent && st.agentOff?.[chat.dmAgent]) throw new Error(tf("{name} は OFF のため送信できません", { name: nameOf(chat.dmAgent) }));
        const targets = targetsFor(chat, text);
        const userMsg: Msg = { id: uid("m"), chatId: chat.id, kind: "user", text, ts: Date.now(), targets };
        const nextUi = commitUi((prev) => {
          if (!prev.chats.some((c) => c.id === chat.id)) return prev;
          if (prev.messages.some((m) => m.id === userMsg.id)) return prev;
          return {
            ...prev,
            chats: prev.chats.map((c) => (c.id === chat.id && isUntitledThread(c.title) ? { ...c, title: text.slice(0, 40) } : c)),
            messages: [...prev.messages, userMsg],
          };
        });
        const updatedChat = nextUi.chats.find((c) => c.id === chat.id) ?? chat;
        if (updatedChat.dmAgent) deliverDirect(updatedChat, updatedChat.dmAgent, text, { id: userMsg.id, at: userMsg.ts });
        else fanoutNotify(updatedChat, targets, userMsg);
        return { messageId: userMsg.id, targets };
      }
      case "get_thread_settings": {
        const chatId = parseOptionalNonEmptyString(args.chatId, "chatId");
        const chat = chatId ? st.chats.find((c) => c.id === chatId) : undefined;
        if (!chat) throw new Error(`thread not found: ${String(args.chatId)}`);
        const agentPrefs: Record<string, { model?: string; effort?: string }> = {};
        for (const [k, v] of Object.entries(st.sessionPrefs ?? {})) {
          if (k.startsWith(`${chat.id}:`)) agentPrefs[k.slice(chat.id.length + 1)] = v;
        }
        return { chatId: chat.id, model: chat.model, effort: chat.effort, role: chat.role, responder: chat.responder, agentPrefs };
      }
      case "set_thread_model": {
        const chatId = parseOptionalNonEmptyString(args.chatId, "chatId");
        const chat = chatId ? st.chats.find((c) => c.id === chatId) : undefined;
        if (!chat) throw new Error(`thread not found: ${String(args.chatId)}`);
        const agents = effectiveAgents(st, adaptersRef.current);
        const modelsForAgent = (id: string) => describesRef.current[adapterIdOf(stateRef.current, id)]?.models ?? [];
        const plan = planSetThreadModel({
          chat,
          args,
          agents,
          participantsOfChat: (c) => participantsOf(c as ChatThread),
          modelsForAgent,
          sessionPrefs: st.sessionPrefs,
          agentPrefs: st.agentPrefs,
        });
        commitUi((prev) => ({
          ...prev,
          sessionPrefs: planSetThreadModel({
            chat: prev.chats.find((c) => c.id === chat.id) ?? chat,
            args,
            agents: effectiveAgents(prev, adaptersRef.current),
            participantsOfChat: (c) => participantsOf(c as ChatThread),
            modelsForAgent: (id) => describesRef.current[adapterIdOf(prev, id)]?.models ?? [],
            sessionPrefs: prev.sessionPrefs,
            agentPrefs: prev.agentPrefs,
          }).nextSessionPrefs,
        }));
        return {
          chatId: plan.chatId,
          agentId: plan.agentId,
          appliedAgents: plan.appliedAgents,
          model: plan.model,
          effort: plan.effort,
        };
      }
      case "list_pending_approvals": {
        const pending: unknown[] = [];
        for (const m of st.messages) {
          if (!isPendingMessage(m)) continue;
          const chat = st.chats.find((c) => c.id === m.chatId);
          pending.push({
            messageId: m.id, chatId: m.chatId, chatTitle: chat?.title ?? null,
            kind: m.kind, agentId: m.agentId ?? null, ts: m.ts,
            summary: m.kind === "approval" ? (m.approval?.summary ?? "")
              : m.kind === "changes" ? (m.changes?.shortStat ?? "")
              : m.kind === "policy" ? (m.policy?.approach ?? "").slice(0, 200)
              : "",
            detail: m.kind === "approval" ? (m.approval?.kind ?? null)
              : m.kind === "changes" ? (m.changes?.files ?? []).slice(0, 20)
              : m.kind === "policy" ? (m.policy?.tasks ?? []).map((tk) => tk.title)
              : null,
          });
        }
        return { count: pending.length, pending };
      }
      case "stop_session": {
        const chatId = parseOptionalNonEmptyString(args.chatId, "chatId");
        const chat = chatId ? st.chats.find((c) => c.id === chatId) : undefined;
        if (!chat) throw new Error(`thread not found: ${String(args.chatId)}`);
        const agentId = parseOptionalNonEmptyString(args.agentId, "agentId");
        if (!agentId) {
          const stoppedAgents = Object.keys(chat.sessions);
          await stopChatSessions(chat);
          return { chatId: chat.id, stoppedAgents };
        }
        const sid = chat.sessions[agentId];
        const key = busyKey(chat.id, agentId);
        if (!sid && !busyRef.current[key]) {
          throw new Error(`no live session for agent ${agentId} in this thread`);
        }
        let stopTimedOut = false;
        let stopError: string | null = null;
        try {
          if (sid) {
            try {
              await Promise.race([
                invoke("session_stop", { sessionId: sid }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("session_stop timed out (20s)")), 20_000)),
              ]);
            } catch (err) {
              const msg = String(err);
              if (/timeout|timed out/i.test(msg)) {
                stopTimedOut = true;
                stopError = msg;
              } else if (!/unknown session|not_found/i.test(msg)) {
                stopError = msg;
              }
            }
            if (!stopTimedOut) {
              try {
                await Promise.race([
                  invoke("session_dispose", { sessionId: sid }),
                  new Promise((_, reject) => setTimeout(() => reject(new Error("session_dispose timed out")), 5_000)),
                ]);
              } catch { /* best-effort cleanup */ }
            }
          }
        } finally {
          relayMarks.current.delete(key);
          continuationWaitRef.current.delete(key);
          turnTriggerRef.current.delete(key);
          clearTurnSendKeys(turnSendTrackerRef.current, (k) => k === key);
          if (sid) sessionInfoCache.current.delete(sid);
          const nextBusyRef = { ...busyRef.current };
          delete nextBusyRef[key];
          busyRef.current = nextBusyRef;
          setBusy((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
          finalizeStrayStreaming(chat.id, sid);
          commitUi((prev) => {
            const errNote = stopError
              ? tf("{name} のセッション終了に失敗しました: {error}", { name: nameOf(agentId), error: stopError })
              : null;
            return {
              ...prev,
              chats: prev.chats.map((c) => {
                if (c.id !== chat.id || !(agentId in c.sessions)) return c;
                const nextSessions = { ...c.sessions };
                delete nextSessions[agentId];
                return { ...c, sessions: nextSessions };
              }),
              ...(errNote
                ? {
                    messages: [
                      ...prev.messages,
                      { id: uid("m"), chatId: chat.id, kind: "system" as const, text: errNote, ts: Date.now() },
                    ],
                  }
                : {}),
            };
          });
        }
        if (stopError) {
          throw new Error(`session_stop failed (local session state cleaned up): ${stopError}`);
        }
        return { chatId: chat.id, agentId, sessionId: sid ?? null, stopped: true };
      }
      default:
        throw new Error(`unknown tool: ${tool}`);
    }
  };
  const handleMcpToolRef = useRef(handleMcpTool);
  handleMcpToolRef.current = handleMcpTool;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<{ id: string; tool: string; args: Record<string, unknown> }>("mcp-request", (ev) => {
      const { id, tool, args } = ev.payload;
      void (async () => {
        try {
          const result = await handleMcpToolRef.current(tool, args ?? {});
          await invoke("mcp_respond", { id, result: result ?? null, error: null });
        } catch (err) {
          await invoke("mcp_respond", { id, result: null, error: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
        }
      })();
    }).then((u) => {
      if (disposed) {
        u();
      } else {
        unlisten = u;
        void invoke("mcp_set_bridge_ready", { ready: true }).catch(() => undefined);
      }
    }).catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
      void invoke("mcp_set_bridge_ready", { ready: false }).catch(() => undefined);
    };
  }, []);

}
