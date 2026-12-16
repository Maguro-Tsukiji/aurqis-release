import type React from "react";
import { useEffect, useRef } from "react";
import { dueAutomations, nextRunAt, type Automation, type AutomationResult } from "../automations";
import { busyKey, uid } from "../helpers";
import type { AdapterInfo, ChatThread, Msg, UiState } from "../types";

const TICK_MS = 20_000;

export interface UseAutomationsParams {
  stateRef: React.MutableRefObject<UiState>;
  commitUi: (updater: (prev: UiState) => UiState) => UiState;
  agentListRef: React.MutableRefObject<AdapterInfo[]>;
  busyRef: React.MutableRefObject<Record<string, boolean>>;
  fallbackFolder: () => string;
  fanoutNotify: (chat: ChatThread, agentIds: string[], extra?: Msg, opts?: { bypassGateFor?: readonly string[] }) => void;
}

/** Starts scheduled prompts, each in a thread of its own, while the app is open. */
export function useAutomations({ stateRef, commitUi, agentListRef, busyRef, fallbackFolder, fanoutNotify }: UseAutomationsParams) {
  const start = (automation: Automation): { result: AutomationResult; chatId?: string } => {
    const state = stateRef.current;
    const { agentId, projectId, lastChatId } = automation;
    const project = projectId ? state.projects.find((p) => p.id === projectId && !p.archived) : undefined;
    const agentReady = agentListRef.current.some((a) => a.id === agentId) && !state.agentOff?.[agentId];
    if (!agentReady || (projectId && !project)) return { result: "unavailable" };
    if (lastChatId && busyRef.current[busyKey(lastChatId, agentId)]) return { result: "busy" };
    const now = Date.now();
    const chat: ChatThread = {
      id: uid("c"), title: automation.name, projectId: project?.id ?? null, dmAgent: null,
      cwd: project?.folder || state.defaultProjectFolder || fallbackFolder(),
      responder: agentId, sessions: {}, role: "edit", model: "", effort: "", createdAt: now, participants: [agentId],
    };
    const msg: Msg = { id: uid("m"), chatId: chat.id, kind: "user", text: automation.prompt, ts: now, targets: [agentId] };
    commitUi((prev) => ({ ...prev, chats: [chat, ...prev.chats], messages: [...prev.messages, msg] }));
    fanoutNotify(chat, [agentId], msg, { bypassGateFor: [agentId] });
    return { result: "started", chatId: chat.id };
  };

  const record = (id: string, { result, chatId }: { result: AutomationResult; chatId?: string }, next?: number) => commitUi((prev) => ({
    ...prev,
    automations: prev.automations?.map((a) => (a.id === id
      ? { ...a, lastAt: Date.now(), lastResult: result, ...(chatId ? { lastChatId: chatId } : {}), ...(next ? { nextAt: next } : {}) }
      : a)),
  }));

  const runNow = (automation: Automation): string | undefined => {
    const outcome = start(automation);
    record(automation.id, outcome);
    return outcome.chatId;
  };

  const tick = () => {
    // Agents are still loading right after launch.
    if (!agentListRef.current.length) return;
    const now = Date.now();
    for (const { automation, late } of dueAutomations(stateRef.current.automations ?? [], now)) {
      record(automation.id, late ? { result: "missed" } : start(automation), nextRunAt(automation.schedule, now));
    }
  };
  const tickRef = useRef(tick);
  tickRef.current = tick;
  useEffect(() => {
    const timer = window.setInterval(() => tickRef.current(), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  return { runAutomationNow: runNow };
}
