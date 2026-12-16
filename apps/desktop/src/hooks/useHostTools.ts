import type { GitText } from "./useGitDiff";
import type React from "react";
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { invokeOnTarget } from "../remote/rpc";
import { showToast } from "../toast";
import { t, tf } from "../i18n";
import { confirm } from "../confirm-dialog";
import { autoApproveReasonLabel, evaluateApprovalPolicy } from "../approval-policy";
import { capMessages } from "../state-storage";
import type { ApprovalState, ChatThread, Msg, RightTabKind, UiState } from "../types";
import { resolveActiveRightTab, sanitizeRightTabs, uid } from "../helpers";

export interface UseHostToolsParams {
  ui: UiState;
  setUi: (action: React.SetStateAction<UiState>) => void;
  stateRef: React.MutableRefObject<UiState>;
  activeChat: ChatThread | null;
  sessionInfoCache: React.MutableRefObject<Map<string, { cwd: string; mode: string; exec: string }>>;
  skipNextGitRefreshRef: React.MutableRefObject<boolean>;
  ghTargetCwdRef: React.MutableRefObject<string>;
  beginGitDetail: () => (text?: GitText) => boolean;
  openRightTab: (kind: RightTabKind, ensurePaneOpen?: boolean) => void;
  refreshGit: (cwd: string) => Promise<void>;
  refreshGitHub: (cwd: string, peerId?: string | null) => Promise<void>;
  nlog: (ev: string, data: Record<string, unknown>) => void;
  agentName: (id: string) => string;
  onWorktreeMerged?: (chatId: string, executorId?: string) => void;
}

export function useHostTools({
  ui,
  setUi,
  stateRef,
  activeChat,
  sessionInfoCache,
  skipNextGitRefreshRef,
  ghTargetCwdRef,
  beginGitDetail,
  openRightTab,
  refreshGit,
  refreshGitHub,
  nlog,
  agentName,
  onWorktreeMerged,
}: UseHostToolsParams) {
  // ---------- Approval policy (auto-allow) ----------
  // Per-adapter policy (Settings or /approval) and execAllow are
  // evaluated live here for both incoming approval.requested events
  // and any already-pending approval cards whenever policy changes.
  const autoResolvedApprovalIdsRef = useRef<Set<string>>(new Set());
  const tryAutoApprove = (chatId: string, agentId: string, sessionId: string, a: ApprovalState): boolean => {
    const res = evaluateApprovalPolicy(
      a,
      stateRef.current.agentPrefs?.[agentId],
      sessionInfoCache.current.get(sessionId)?.mode,
    );
    if (!res) return false;
    autoResolvedApprovalIdsRef.current.add(a.approvalId);
    const summary = (a.summary ?? "").trim();
    void invoke("approval_respond", { sessionId, approvalId: a.approvalId, decision: "allow" }).catch(() => undefined);
    setUi((prev) => (prev.chats.some((c) => c.id === chatId)
      ? {
          ...prev,
          messages: capMessages([...prev.messages, {
            id: uid("m"), chatId, kind: "system" as const, ts: Date.now(), agentId, sessionId,
            text: tf("{name} の承認（{v}）を{v2}で自動許可しました", { name: agentName(agentId), v: summary || a.kind, v2: autoApproveReasonLabel(res.reason) }),
          }]),
        }
      : prev));
    return true;
  };



  // ---------- Host-provided tools (spec v1.7) ----------
  // Adapters that declare hostTools borrow the host's tool set. The
  // adapter emits tool.requested; the host runs the tool (after its
  // own approval gate) and answers with the tool.respond method.
  // Read tools run immediately. Write tools follow the per-agent
  // approval policy (auto-files / auto-all let them through with a
  // system line, like tryAutoApprove). run_command runs without a
  // card when the session's exec policy is allow or the policy is
  // auto-all; otherwise it becomes an approval card whose decision
  // executes (or denies) the call.
  const HOST_READ_TOOLS = new Set(["read_file", "list_dir", "search_text"]);
  const HOST_PATH_TOOLS = new Set(["read_file", "list_dir", "search_text", "write_file", "edit_file"]);
  const toolLabel = (name: string, args: Record<string, unknown>): string => {
    const a = args as { path?: string; query?: string; command?: string };
    const target = a.path ?? a.query ?? a.command ?? "";
    return `${name}${target ? ` ${String(target).slice(0, 120)}` : ""}`;
  };
  const pushToolActivity = (chatId: string, agentId: string, sessionId: string, text: string, status: string, editedPath?: string) =>
    setUi((prev) => (prev.chats.some((c) => c.id === chatId)
      ? {
          ...prev,
          messages: capMessages([...prev.messages, { id: uid("m"), chatId, kind: "activity" as const, text, toolStatus: status, ts: Date.now(), agentId, sessionId, ...(editedPath ? { changedFiles: [editedPath] } : {}) }]),
        }
      : prev));
  const getSessionInfo = async (sessionId: string): Promise<{ cwd: string; mode: string; exec: string } | null> => {
    const cached = sessionInfoCache.current.get(sessionId);
    if (cached) return cached;
    try {
      const info = await invoke<{ cwd: string; mode: string; exec: string }>("session_info", { sessionId });
      sessionInfoCache.current.set(sessionId, info);
      return info;
    } catch { return null; }
  };
  const execHostTool = async (chatId: string, agentId: string, sessionId: string, callId: string, name: string, args: Record<string, unknown>, allowOutOfScope = false) => {
    const label = toolLabel(name, args);
    pushToolActivity(chatId, agentId, sessionId, label, "requested");
    let res: { ok: boolean; output: string };
    try {
      res = await invoke<{ ok: boolean; output: string }>("host_tool_exec", { sessionId, name, args, allowOutOfScope });
    } catch (e) {
      res = { ok: false, output: String(e) };
    }
    const editedPath = res.ok && (name === "write_file" || name === "edit_file") && typeof args.path === "string" ? args.path : undefined;
    pushToolActivity(chatId, agentId, sessionId, label, res.ok ? "done" : "failed_or_denied", editedPath);
    nlog("tool.executed", { chat: chatId, agent: agentId, session: sessionId, name, ok: res.ok });
    try {
      await invoke("tool_respond", { sessionId, callId, ok: res.ok, output: res.ok ? res.output : null, error: res.ok ? null : res.output });
    } catch { /* the turn already ended (interrupt/stop): the adapter answers not_found and drops it */ }
  };
  const handleHostTool = async (chat: ChatThread, agentId: string, sessionId: string, call: { callId: string; name: string; args: Record<string, unknown> }) => {
    if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
    const policy = stateRef.current.agentPrefs?.[agentId]?.approval ?? "ask";
    const label = toolLabel(call.name, call.args);
    const autoNote = () =>
      setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
        ? {
            ...prev,
            messages: capMessages([...prev.messages, {
              id: uid("m"), chatId: chat.id, kind: "system" as const, ts: Date.now(), agentId, sessionId,
              text: tf("{name} のツール実行（{label}）をポリシー「{v}」で自動許可しました", { name: agentName(agentId), label, v: policy === "auto-all" ? t("すべて自動") : t("ファイル変更は自動") }),
            }]),
          }
        : prev));
    // Out-of-scope paths (spec v1.8): a path tool aimed outside the
    // session's working folder always asks the user first, whatever
    // the approval policy says. Approval executes this one call with
    // the scope lifted; denial answers the call with an error.
    if (HOST_PATH_TOOLS.has(call.name)) {
      let scope: { outside: boolean; path: string } | null = null;
      try { scope = await invoke<{ outside: boolean; path: string }>("host_tool_scope", { sessionId, name: call.name, args: call.args }); } catch { scope = null; }
      if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
      if (scope?.outside) {
        const a = call.args as { path?: string; content?: string; old_text?: string; new_text?: string };
        const extra = call.name === "write_file"
          ? `\n\n${String(a.content ?? "").slice(0, 2000)}`
          : call.name === "edit_file"
            ? `\n- ${String(a.old_text ?? "").slice(0, 500)}\n+ ${String(a.new_text ?? "").slice(0, 500)}`
            : "";
        setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
          ? {
              ...prev,
              messages: capMessages([...prev.messages, {
                id: uid("m"), chatId: chat.id, kind: "approval" as const, text: tf("ツール実行（作業フォルダ外）: {label}", { label }), ts: Date.now(), agentId, sessionId,
                approval: { approvalId: `hosttool-${call.callId}`, kind: "tool", summary: label, detail: tf("作業フォルダの外のパスです:\n{v}{extra}", { v: scope.path, extra }), choices: ["allow", "deny"], hostTool: { callId: call.callId, name: call.name, args: call.args, outOfScope: true } },
              }]),
            }
          : prev));
        return;
      }
    }
    if (HOST_READ_TOOLS.has(call.name)) {
      void execHostTool(chat.id, agentId, sessionId, call.callId, call.name, call.args);
      return;
    }
    if (call.name === "write_file" || call.name === "edit_file") {
      if (policy === "auto-files" || policy === "auto-all") { autoNote(); void execHostTool(chat.id, agentId, sessionId, call.callId, call.name, call.args); return; }
    } else if (call.name === "run_command") {
      const info = await getSessionInfo(sessionId);
      if (!stateRef.current.chats.some((c) => c.id === chat.id)) return;
      // The agent's current execAllow pref counts too, not only the
      // policy frozen at session creation — flipping the Settings
      // toggle must end approval prompts for live sessions as well
      // (the approval policy above is already read live).
      const execPref = stateRef.current.agentPrefs?.[agentId]?.execAllow === true;
      if (info?.mode !== "read-only" && (info?.exec === "allow" || execPref)) { void execHostTool(chat.id, agentId, sessionId, call.callId, call.name, call.args); return; }
      if (policy === "auto-all") { autoNote(); void execHostTool(chat.id, agentId, sessionId, call.callId, call.name, call.args); return; }
    } else {
      // A tool the host does not provide: answer with an error result
      // so the model can adapt instead of hanging.
      void invoke("tool_respond", { sessionId, callId: call.callId, ok: false, output: null, error: `unknown tool: ${call.name}` }).catch(() => undefined);
      return;
    }
    // Approval card: the decision is routed back by respondApproval
    // through the hostTool payload on the approval state.
    const a = call.args as { path?: string; content?: string; old_text?: string; new_text?: string; command?: string };
    const detail = call.name === "run_command"
      ? String(a.command ?? "")
      : call.name === "write_file"
        ? `${a.path ?? ""}\n\n${String(a.content ?? "").slice(0, 2000)}`
        : `${a.path ?? ""}\n- ${String(a.old_text ?? "").slice(0, 500)}\n+ ${String(a.new_text ?? "").slice(0, 500)}`;
    setUi((prev) => (prev.chats.some((c) => c.id === chat.id)
      ? {
          ...prev,
          messages: capMessages([...prev.messages, {
            id: uid("m"), chatId: chat.id, kind: "approval" as const, text: tf("ツール実行: {label}", { label }), ts: Date.now(), agentId, sessionId,
            approval: { approvalId: `hosttool-${call.callId}`, kind: "tool", summary: label, detail, choices: ["allow", "deny"], hostTool: { callId: call.callId, name: call.name, args: call.args } },
          }]),
        }
      : prev));
  };

  const respondApproval = async (m: Msg, decision: string) => {
    if (!m.sessionId || !m.approval) return;
    // Host-tool approvals (spec v1.7) are answered by executing (or
    // denying) the tool call, not by approval.respond — the adapter
    // never requested an approval; it is waiting for tool.respond.
    if (m.approval.hostTool) {
      const ht = m.approval.hostTool;
      setUi((prev) => ({
        ...prev,
        messages: prev.messages.map((x) => (x.id === m.id && x.approval ? { ...x, approval: { ...x.approval, decision } } : x)),
      }));
      if (decision === "allow") {
        if (m.agentId) void execHostTool(m.chatId, m.agentId, m.sessionId, ht.callId, ht.name, ht.args, ht.outOfScope === true);
      } else {
        pushToolActivity(m.chatId, m.agentId ?? "", m.sessionId, toolLabel(ht.name, ht.args), "failed_or_denied");
        void invoke("tool_respond", { sessionId: m.sessionId, callId: ht.callId, ok: false, output: null, error: ht.outOfScope ? "作業フォルダ外へのアクセスがユーザーに拒否されました" : "ユーザーに拒否されました" }).catch(() => undefined);
      }
      return;
    }
    try { await invoke("approval_respond", { sessionId: m.sessionId, approvalId: m.approval.approvalId, decision }); }
    catch (err) { if (activeChat) setUi((prev) => ({ ...prev, messages: [...prev.messages, { id: uid("m"), chatId: activeChat.id, kind: "system", text: tf("承認応答エラー: {error}", { error: String(err) }), ts: Date.now() }] })); }
  };

  // Task 2A: when approval policy or execAllow changes in Settings, /approval,
  // or mobile remote settings, immediately re-evaluate any currently pending
  // approval cards for that agent and auto-resolve those now permitted.
  const reevaluatePendingApprovals = (
    agentId: string,
    nextPrefs: { approval?: string; execAllow?: boolean },
  ) => {
    const pendingMsgs = stateRef.current.messages.filter(
      (m) =>
        m.kind === "approval" &&
        !!m.approval &&
        !m.approval.decision &&
        m.agentId === agentId &&
        !!m.sessionId &&
        !autoResolvedApprovalIdsRef.current.has(m.approval.approvalId),
    );
    if (pendingMsgs.length === 0) return;
    const resolvedIds = new Set<string>();
    const notes: Msg[] = [];
    for (const m of pendingMsgs) {
      const ap = m.approval!;
      const sid = m.sessionId!;
      const res = evaluateApprovalPolicy(
        ap,
        nextPrefs,
        sessionInfoCache.current.get(sid)?.mode,
      );
      if (!res) continue;
      autoResolvedApprovalIdsRef.current.add(ap.approvalId);
      resolvedIds.add(m.id);
      const summary = (ap.summary ?? "").trim();
      const label = ap.hostTool ? tf("ツール実行（{summary}）", { summary }) : tf("承認（{v}）", { v: summary || ap.kind });
      notes.push({
        id: uid("m"),
        chatId: m.chatId,
        kind: "system",
        ts: Date.now(),
        agentId,
        sessionId: sid,
        text: tf("{name} の{label}を{v}で自動許可しました", { name: agentName(agentId), label, v: autoApproveReasonLabel(res.reason) }),
      });
      if (ap.hostTool) {
        const ht = ap.hostTool;
        void execHostTool(m.chatId, agentId, sid, ht.callId, ht.name, ht.args, ht.outOfScope === true);
      } else {
        void invoke("approval_respond", {
          sessionId: sid,
          approvalId: ap.approvalId,
          decision: "allow",
        }).catch((err) => {
          const msg = String(err);
          if (!/not_found|already resolved|expired/i.test(msg)) {
            setUi((prev) => ({
              ...prev,
              messages: capMessages([
                ...prev.messages,
                {
                  id: uid("m"),
                  chatId: m.chatId,
                  kind: "system",
                  text: tf("承認応答エラー: {error}", { error: msg }),
                  ts: Date.now(),
                },
              ]),
            }));
          }
        });
      }
    }
    if (resolvedIds.size === 0) return;
    setUi((prev) => ({
      ...prev,
      messages: capMessages([
        ...prev.messages.map((x) =>
          resolvedIds.has(x.id) && x.approval
            ? { ...x, approval: { ...x.approval, decision: "allow" } }
            : x,
        ),
        ...notes,
      ]),
    }));
  };

  const prevAgentPrefsRef = useRef<UiState["agentPrefs"]>(ui.agentPrefs);
  useEffect(() => {
    const prevAll = prevAgentPrefsRef.current ?? {};
    const nextAll = ui.agentPrefs ?? {};
    prevAgentPrefsRef.current = ui.agentPrefs;
    const ids = new Set([...Object.keys(prevAll), ...Object.keys(nextAll)]);
    for (const agentId of ids) {
      const p = prevAll[agentId];
      const n = nextAll[agentId];
      const approvalChanged = (p?.approval ?? "ask") !== (n?.approval ?? "ask");
      const execChanged = Boolean(p?.execAllow) !== Boolean(n?.execAllow);
      if (approvalChanged || execChanged) {
        reevaluatePendingApprovals(agentId, n ?? {});
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui.agentPrefs]);

  // Both local and remote PR creation update the authoritative card on the host.
  const recordWorktreePr = (sessionId: string, result: { url: string; branch: string }) => {
    setUi((prev) => {
      const card = prev.messages.find((m) => m.changes?.sessionId === sessionId && m.changes.prUrl !== result.url);
      if (!card || !result.url) return prev;
      return {
        ...prev,
        messages: [
          ...prev.messages.map((m) => m.changes?.sessionId === sessionId
            ? { ...m, changes: { ...m.changes, prUrl: result.url } } : m),
          { id: uid("m"), chatId: card.chatId, kind: "system", text: tf("PR を作成しました（{branch}）: {url}", { branch: result.branch, url: result.url }), ts: Date.now() },
        ],
      };
    });
  };
  useEffect(() => {
    const subscription = listen<{ sessionId: string; url: string; branch: string }>(
      "peer-host-worktree-pr-created", ({ payload }) => recordWorktreePr(payload.sessionId, payload),
    );
    void subscription.catch(() => undefined);
    return () => { void subscription.then((off) => off()).catch(() => undefined); };
  }, []);

  const worktreeCardAction = async (
    m: Msg,
    action: "diff" | "testlog" | "pr",
    peerId: string | null,
    prPayload?: { title: string; body: string; draft: boolean },
  ): Promise<string | null> => {
    if (!m.changes) return null;
    const sessionId = m.changes.sessionId;
    if (action === "pr") {
      if (!prPayload?.title.trim()) return t("PR のタイトルを入力してください");
      const cwd = peerId ? ghTargetCwdRef.current : stateRef.current.chats.find((c) => c.id === m.chatId)?.cwd;
      try {
        const result = await invokeOnTarget<{ url: string; branch: string }>(
          peerId, "worktree_create_pr", { sessionId, ...prPayload, title: prPayload.title.trim() }, 180_000,
        );
        if (!peerId) recordWorktreePr(sessionId, result);
        const state = stateRef.current;
        const tab = resolveActiveRightTab(sanitizeRightTabs(state.rightTabs), state.activeRightTab);
        if (cwd && state.rightOpen && tab === "github") void refreshGitHub(cwd, peerId);
        return null;
      } catch (error) {
        return String(error);
      }
    }
    const setGitText = beginGitDetail();
    try {
      const text = action === "testlog"
        ? { status: t("テスト出力（末尾）"), diff: m.changes.test?.tail ?? "", testLog: true }
        : { status: t("worktree の変更（未マージ）"), diff: await invokeOnTarget<string>(peerId, "worktree_diff", { sessionId }), worktreeSessionId: sessionId };
      if (!setGitText(text)) return null;
      const state = stateRef.current;
      const tab = resolveActiveRightTab(sanitizeRightTabs(state.rightTabs), state.activeRightTab);
      if (!state.rightOpen || tab !== "diff") skipNextGitRefreshRef.current = true;
      openRightTab("diff", true);
    } catch (error) {
      if (!setGitText()) return null;
      const text = tf("差分の取得に失敗しました: {error}", { error: String(error) });
      if (peerId) showToast(text, "error");
      else setUi((prev) => ({ ...prev, messages: [...prev.messages, { id: uid("m"), chatId: m.chatId, kind: "system", text, ts: Date.now() }] }));
    }
    return null;
  };
  const respondChanges = async (
    m: Msg,
    action: "merge" | "discard" | "diff" | "testlog" | "pr",
    remote = false,
    prPayload?: { title: string; body: string; draft: boolean },
  ): Promise<string | null> => {
    if (!m.changes) return null;
    const sid = m.changes.sessionId;
    if (action === "diff" || action === "testlog" || action === "pr") {
      return worktreeCardAction(m, action, null, prPayload);
    }
    if (action === "discard" && !remote) {
      const ok = await confirm({
        title: t("変更を破棄"),
        message: t("この変更を破棄しますか？（worktree ごと削除され、元に戻せません）"),
        confirmLabel: t("破棄する"),
        cancelLabel: t("キャンセル"),
        danger: true,
      });
      if (!ok) return null;
      const latest = stateRef.current.messages.find((x) => x.id === m.id);
      if (!latest?.changes || latest.changes.decision) return null;
    }
    try {
      if (action === "merge") {
        let res = await invoke<{
          merged?: boolean;
          blockedByChecks?: boolean;
          failedCheck?: string | null;
          pm?: string;
          tail?: string;
        }>("worktree_merge", { sessionId: sid, force: false });
        if (res?.blockedByChecks && !res.merged) {
          const checkLabel = `${res.pm ?? ""} ${res.failedCheck ?? "test"}`.trim();
          const failTest = {
            state: "fail" as const,
            label: tf("✘ 検証失敗（{check}）", { check: checkLabel }),
            tail: res.tail,
          };
          setUi((prev) => ({
            ...prev,
            messages: prev.messages.map((x) => (x.id === m.id && x.changes ? { ...x, changes: { ...x.changes, test: failTest } } : x)),
          }));
          if (remote) {
            setUi((prev) => ({
              ...prev,
              messages: [...prev.messages, { id: uid("m"), chatId: m.chatId, kind: "system", text: tf("検証（{check}）が失敗したためマージを中止しました。デスクトップから出力を確認してください。", { check: checkLabel }), ts: Date.now() }],
            }));
            return null;
          }
          const forceOk = await confirm({
            title: t("検証が失敗しました"),
            message: tf("マージ前の検証（{check}）が失敗したためマージを止めました。\n変更カードの「出力を見る」で詳細を確認できます。\n\n失敗を承知で強制マージしますか？", { check: checkLabel }),
            confirmLabel: t("失敗を承知でマージ"),
            cancelLabel: t("キャンセル"),
            danger: true,
          });
          if (!forceOk) return null;
          const latest = stateRef.current.messages.find((x) => x.id === m.id);
          if (!latest?.changes || latest.changes.decision) return null;
          res = await invoke("worktree_merge", { sessionId: sid, force: true });
          if (!res?.merged) return null;
        }
      } else {
        await invoke("worktree_discard", { sessionId: sid });
      }
      setUi((prev) => ({
        ...prev,
        messages: prev.messages.map((x) => (x.id === m.id && x.changes ? { ...x, changes: { ...x.changes, decision: action === "merge" ? "merged" as const : "discarded" as const } } : x)),
        // The worktree is gone, so the session that used it cannot
        // continue; drop the mapping and let the next message start a
        // fresh session in a fresh worktree.
        chats: prev.chats.map((c) => {
          if (!Object.values(c.sessions).includes(sid)) return c;
          return { ...c, sessions: Object.fromEntries(Object.entries(c.sessions).filter(([, s]) => s !== sid)) };
        }),
      }));
      if (action === "merge" || action === "discard") {
        const chat = stateRef.current.chats.find((c) => c.id === m.chatId);
        if (chat) void refreshGit(chat.cwd);
        if (action === "merge") onWorktreeMerged?.(m.chatId, m.agentId);
      }
    } catch (err) {
      setUi((prev) => ({ ...prev, messages: [...prev.messages, { id: uid("m"), chatId: m.chatId, kind: "system", text: tf("{v}に失敗しました: {error}", { v: action === "merge" ? t("マージ") : t("破棄"), error: String(err) }), ts: Date.now() }] }));
    }
    return null;
  };



  return {
    tryAutoApprove,
    handleHostTool,
    respondApproval,
    respondChanges,
    worktreeCardAction,
  };
}
