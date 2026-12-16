import { failureNote } from "../stored-text";
import { t, tf } from "../i18n";
import type React from "react";
import { invoke } from "@tauri-apps/api/core";
import { resolveTurnSendOverrides } from "../approval-policy";
import { capMessages } from "../state-storage";
import type { ApprovalState, ChatThread, DescribeResult, Msg, PolicyTask, RunTask, ThreadRun, UiState } from "../types";
import { adapterIdOf, busyKey, uid } from "../helpers";

export interface UseConsultationRunParams {
  setUi: (action: React.SetStateAction<UiState>) => void;
  stateRef: React.MutableRefObject<UiState>;
  describesRef: React.MutableRefObject<Record<string, DescribeResult>>;
  setBusy: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  relayMarks: React.MutableRefObject<Set<string>>;
  taskSessions: React.MutableRefObject<Map<string, { chatId: string; runId: string; taskIdx: number; agentId: string }>>;
  sessionInfoCache: React.MutableRefObject<Map<string, { cwd: string; mode: string; exec: string }>>;
  startedTasks: React.MutableRefObject<Set<string>>;
  changeCardMarks: React.MutableRefObject<Set<string>>;
  nameOf: (id: string) => string;
  deliver: (chat: ChatThread, agentId: string, body: string) => Promise<string>;
  tryAutoApprove: (chatId: string, agentId: string, sessionId: string, a: ApprovalState) => boolean;
}

export function useConsultationRun({
  setUi,
  stateRef,
  describesRef,
  setBusy,
  relayMarks,
  taskSessions,
  sessionInfoCache,
  startedTasks,
  changeCardMarks,
  nameOf,
  deliver,
  tryAutoApprove,
}: UseConsultationRunParams) {
  const sysNote = (chatId: string, text: string) =>
    setUi((prev) => (prev.chats.some((c) => c.id === chatId)
      ? { ...prev, messages: capMessages([...prev.messages, { id: uid("m"), chatId, kind: "system" as const, text, ts: Date.now() }]) }
      : prev));



  const updateRun = (chatId: string, fn: (r: ThreadRun) => ThreadRun) =>
    setUi((prev) => (prev.runs?.[chatId] ? { ...prev, runs: { ...prev.runs, [chatId]: fn(prev.runs[chatId]) } } : prev));

  const deleteRun = (chatId: string) =>
    setUi((prev) => {
      if (!prev.runs?.[chatId]) return prev;
      const runs = { ...prev.runs };
      delete runs[chatId];
      return { ...prev, runs };
    });

  const appendTaskLog = (chatId: string, taskIdx: number, line: string) =>
    updateRun(chatId, (r) => ({
      ...r,
      tasks: r.tasks.map((t, i) => (i === taskIdx ? { ...t, log: [...t.log, line].slice(-40) } : t)),
    }));
  /// the run instead of triggering generic distribution.
  const deliverPhase = async (chat: ChatThread, agentId: string, body: string): Promise<boolean> => {
    setBusy((prev) => ({ ...prev, [busyKey(chat.id, agentId)]: true }));
    relayMarks.current.add(busyKey(chat.id, agentId));
    try {
      await deliver(chat, agentId, body);
      return true;
    } catch (err) {
      relayMarks.current.delete(busyKey(chat.id, agentId));
      setBusy((prev) => ({ ...prev, [busyKey(chat.id, agentId)]: false }));
      sysNote(chat.id, tf("{name} へ届けられませんでした: {error}", { name: nameOf(agentId), error: String(err) }));
      return false;
    }
  };

  const deliverTask = async (chat: ChatThread, run: ThreadRun, taskIdx: number) => {
    const task = run.tasks[taskIdx];
    const key = `${run.id}:${taskIdx}`;
    try {
      const prefs = stateRef.current.agentPrefs?.[task.agentId];
      const taskAdapterId = adapterIdOf(stateRef.current, task.agentId);
      const taskOv = resolveTurnSendOverrides({
        role: "edit",
        prefs,
        models: describesRef.current[taskAdapterId]?.models ?? [],
      });
      const args = {
        adapterId: taskAdapterId, cwd: chat.cwd, prompt: null,
        model: taskOv.model, effort: taskOv.effort, soul: prefs?.soul || null,
        role: "edit", mode: taskOv.mode,
        execAllow: taskOv.execAllow, execAllowConfirmed: taskOv.execAllowConfirmed,
        hostTools: false,
        approvalMode: taskOv.approvalMode,
      };
      let sid: string;
      let usedExecAllow = taskOv.execAllow;
      try {
        sid = await invoke<string>("session_create", args);
      } catch (e) {
        if (!/exec-allow-confirmation-required/.test(String(e))) throw e;
        usedExecAllow = false;
        sid = await invoke<string>("session_create", { ...args, execAllow: false, execAllowConfirmed: false });
      }
      taskSessions.current.set(sid, { chatId: chat.id, runId: run.id, taskIdx, agentId: task.agentId });
      updateRun(chat.id, (r) => ({ ...r, tasks: r.tasks.map((t, i) => (i === taskIdx ? { ...t, sessionId: sid } : t)) }));
      try {
        const st = await invoke<{ hasWorktree?: boolean; provision?: string }>("worktree_status", { sessionId: sid });
        if (st.hasWorktree && st.provision) appendTaskLog(chat.id, taskIdx, `🧰 ${st.provision}`);
      } catch { /* best effort */ }
      const body = `【担当タスク】合議で決まった方針に基づく、あなたの担当タスクです。専用の worktree で作業しています。実装して、完了したら変更内容を簡潔に報告してください。\n\n方針：${run.approach ?? ""}\nあなたのタスク：${task.title}\n元の依頼：${run.request}`;
      sessionInfoCache.current.delete(sid);
      try {
        await invoke("session_send", {
          sessionId: sid,
          text: body,
          mode: taskOv.mode,
          approvalMode: taskOv.approvalMode,
          execAllow: usedExecAllow,
          execAllowConfirmed: usedExecAllow,
          model: taskOv.model,
          effort: taskOv.effort,
        });
      } finally {
        sessionInfoCache.current.delete(sid);
      }
    } catch (err) {
      startedTasks.current.delete(key);
      updateRun(chat.id, (r) => ({ ...r, tasks: r.tasks.map((t, i) => (i === taskIdx ? { ...t, status: "failed" as const, log: [...t.log, tf("開始エラー: {error}", { error: String(err) })] } : t)) }));
      setTimeout(() => { void pumpRun(chat.id); }, 60);
    }
  };

  const pumpRun = async (chatId: string) => {
    const run = stateRef.current.runs?.[chatId];
    const chat = stateRef.current.chats.find((c) => c.id === chatId);
    if (!run || !chat || run.phase !== "executing") return;
    // Tasks whose dependencies failed (or point nowhere) can never run.
    if (run.tasks.some((t) => t.status === "queued" && t.dependsOn.some((d) => !run.tasks[d] || run.tasks[d].status === "failed"))) {
      updateRun(chatId, (r) => ({
        ...r,
        tasks: r.tasks.map((task) => (task.status === "queued" && task.dependsOn.some((d) => !r.tasks[d] || r.tasks[d].status === "failed")
          ? { ...task, status: "failed" as const, log: [...task.log, t("依存タスクが失敗したため実行しませんでした")] }
          : task)),
      }));
    }
    const fresh = stateRef.current.runs?.[chatId] ?? run;
    let slots = 2 - fresh.tasks.filter((t) => t.status === "running").length;
    for (let i = 0; i < fresh.tasks.length && slots > 0; i++) {
      const t = fresh.tasks[i];
      if (t.status !== "queued") continue;
      if (!t.dependsOn.every((d) => fresh.tasks[d]?.status === "done")) continue;
      const key = `${fresh.id}:${i}`;
      if (startedTasks.current.has(key)) continue;
      startedTasks.current.add(key);
      slots--;
      updateRun(chatId, (r) => ({ ...r, tasks: r.tasks.map((x, j) => (j === i ? { ...x, status: "running" as const } : x)) }));
      void deliverTask(chat, fresh, i);
    }
    finishCheck(chatId);
  };

  const finishCheck = (chatId: string) => {
    const run = stateRef.current.runs?.[chatId];
    const chat = stateRef.current.chats.find((c) => c.id === chatId);
    if (!run || !chat || run.phase !== "executing" || run.tasks.length === 0) return;
    const settled = (t: RunTask) =>
      t.status === "done" || t.status === "failed" ||
      (t.status === "queued" && t.dependsOn.some((d) => !run.tasks[d] || run.tasks[d].status === "failed"));
    if (!run.tasks.every(settled)) return;
    updateRun(chatId, (r) => ({ ...r, phase: "done" }));
    setUi((prev) => ({
      ...prev,
      messages: prev.messages.map((m) => (m.policy && m.policy.runId === run.id ? { ...m, policy: { ...m.policy, state: "done" as const } } : m)),
    }));
    const lines = run.tasks.map((t, i) => `${i + 1}. ${t.title}（${nameOf(t.agentId)}）：${t.status === "done" ? "完了" : "失敗"}`).join("\n");
    void deliverPhase(chat, run.coordinatorId,
      `【完了要約】割り振った子タスクがすべて終わりました。各タスクの変更は変更カードとして出ています。全体として何が変わったか、残っている注意点を簡潔にまとめてください。\n\n${lines}`);
  };

  const handleTaskEvent = (ref: { chatId: string; runId: string; taskIdx: number; agentId: string }, e: { type?: string; sessionId?: string; text?: string; callId?: string }) => {
    const sessionId = e.sessionId ?? "";
    switch (e.type) {
      case "tool.requested": {
        // Task sessions are created without host tools; if an adapter
        // still asks, answer with an error result so nothing hangs.
        if (e.callId) {
          void invoke("tool_respond", { sessionId, callId: e.callId, ok: false, output: null, error: "host tools are not available in task sessions" }).catch(() => undefined);
        }
        break;
      }
      case "tool.activity": {
        const t = e as { summary?: string };
        appendTaskLog(ref.chatId, ref.taskIdx, t.summary ?? "tool");
        break;
      }
      case "message.completed": {
        if (e.text) appendTaskLog(ref.chatId, ref.taskIdx, tf("報告: {v}", { v: e.text.slice(0, 400) }));
        break;
      }
      case "approval.requested": {
        const a = e as unknown as ApprovalState;
        if (tryAutoApprove(ref.chatId, ref.agentId, sessionId, a)) break;
        setUi((prev) => (prev.chats.some((c) => c.id === ref.chatId)
          ? {
              ...prev,
              messages: capMessages([...prev.messages, {
                id: uid("m"), chatId: ref.chatId, kind: "approval" as const, text: a.summary ?? t("承認リクエスト"), ts: Date.now(),
                agentId: ref.agentId, sessionId,
                approval: { approvalId: a.approvalId, kind: a.kind, summary: a.summary, detail: a.detail, choices: a.choices ?? ["allow", "deny"] },
              }]),
            }
          : prev));
        break;
      }
      case "approval.resolved": {
        const r = e as { approvalId?: string; decision?: string };
        setUi((prev) => ({
          ...prev,
          messages: prev.messages.map((m) => (m.approval && m.approval.approvalId === r.approvalId ? { ...m, approval: { ...m.approval, decision: r.decision } } : m)),
        }));
        break;
      }
      case "turn.completed": {
        updateRun(ref.chatId, (r) => ({ ...r, tasks: r.tasks.map((t, i) => (i === ref.taskIdx && t.status === "running" ? { ...t, status: "done" as const } : t)) }));
        void offerChangeCard(ref.chatId, ref.agentId, sessionId);
        setTimeout(() => { void pumpRun(ref.chatId); }, 60);
        break;
      }
      case "turn.failed":
      case "session.failed": {
        const f = e as { errorKind?: string; detail?: string };
        appendTaskLog(ref.chatId, ref.taskIdx, failureNote(nameOf(ref.agentId), f));
        updateRun(ref.chatId, (r) => ({ ...r, tasks: r.tasks.map((t, i) => (i === ref.taskIdx && t.status === "running" ? { ...t, status: "failed" as const } : t)) }));
        setTimeout(() => { void pumpRun(ref.chatId); }, 60);
        break;
      }
      default: break;
    }
  };

  const offerChangeCard = async (chatId: string, agentId: string, sessionId: string) => {
    if (!stateRef.current.chats.some((c) => c.id === chatId)) return;
    try {
      const st = await invoke<{ hasWorktree?: boolean; hasChanges?: boolean; path?: string; files?: string[]; fileChanges?: import("../types").FileChange[]; stat?: string; shortStat?: string; ahead?: number }>("worktree_status", { sessionId });
      if (!st.hasWorktree || !st.hasChanges) return;
      if (!stateRef.current.chats.some((c) => c.id === chatId)) return;
      const sig = `${sessionId}:${st.ahead ?? 0}:${JSON.stringify(st.fileChanges ?? st.files ?? [])}`;
      if (changeCardMarks.current.has(sig)) return;
      changeCardMarks.current.add(sig);
      const cardId = uid("m");
      setUi((prev) => (prev.chats.some((c) => c.id === chatId)
        ? {
            ...prev,
            messages: capMessages([...prev.messages, {
              id: cardId, chatId, kind: "changes" as const, text: "", ts: Date.now(), agentId, sessionId,
              changes: { sessionId, files: st.files ?? [], fileChanges: st.fileChanges, worktreePath: st.path, stat: st.stat ?? "", shortStat: st.shortStat ?? "", ahead: st.ahead ?? 0, test: { state: "running" as const, label: t("テスト実行中…") } },
            }]),
          }
        : prev));
      // The host verifies the worktree independently: run the project's
      // tests and attach the verdict to the card, so the merge decision
      // does not rest on the agent's word.
      try {
        const tr = await invoke<{ hasTest?: boolean; hasTypecheck?: boolean; ok?: boolean; pm?: string; failedCheck?: string | null; checks?: string[]; tail?: string }>("worktree_test", { sessionId });
        const checkNames = tr.checks?.length ? tr.checks.join(" / ") : "test";
        const failedName = tr.failedCheck || checkNames;
        const test = !tr.hasTest
          ? { state: "none" as const, label: "" }
          : tr.ok
            ? { state: "pass" as const, label: tf("✔ 検証合格（{v} {check}）", { v: tr.pm ?? "", check: checkNames }) }
            : { state: "fail" as const, label: tf("✘ 検証失敗（{v} {failedName}）", { v: tr.pm ?? "", failedName }), tail: tr.tail };
        setUi((prev) => ({
          ...prev,
          messages: prev.messages.map((x) => (x.id === cardId && x.changes ? { ...x, changes: { ...x.changes, test } } : x)),
        }));
      } catch {
        setUi((prev) => ({
          ...prev,
          messages: prev.messages.map((x) => (x.id === cardId && x.changes ? { ...x, changes: { ...x.changes, test: { state: "none" as const, label: "" } } } : x)),
        }));
      }
    } catch { /* no worktree for this session */ }
  };

  const respondPolicy = (m: Msg, action: "run" | "cancel") => {
    if (!m.policy) return;
    const chatId = m.chatId;
    if (action === "cancel") {
      setUi((prev) => ({ ...prev, messages: prev.messages.map((x) => (x.id === m.id && x.policy ? { ...x, policy: { ...x.policy, state: "cancelled" as const } } : x)) }));
      deleteRun(chatId);
      sysNote(chatId, t("方針は取りやめました"));
      return;
    }
    setUi((prev) => ({ ...prev, messages: prev.messages.map((x) => (x.id === m.id && x.policy ? { ...x, policy: { ...x.policy, state: "running" as const } } : x)) }));
    updateRun(chatId, (r) => ({
      ...r, phase: "executing",
      tasks: m.policy!.tasks.map((t) => ({ ...t, status: "queued" as const, log: [] })),
    }));
    setTimeout(() => { void pumpRun(chatId); }, 60);
  };

  const updatePolicyTask = (m: Msg, idx: number, patch: Partial<PolicyTask> | null) => {
    setUi((prev) => ({
      ...prev,
      messages: prev.messages.map((x) => {
        if (x.id !== m.id || !x.policy || x.policy.state !== "pending") return x;
        const tasks = patch === null
          ? x.policy.tasks.filter((_, i) => i !== idx).map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => d !== idx).map((d) => (d > idx ? d - 1 : d)) }))
          : x.policy.tasks.map((t, i) => (i === idx ? { ...t, ...patch } : t));
        return { ...x, policy: { ...x.policy, tasks } };
      }),
    }));
  };

  return {
    handleTaskEvent,
    offerChangeCard,
    respondPolicy,
    updatePolicyTask,
  };
}
