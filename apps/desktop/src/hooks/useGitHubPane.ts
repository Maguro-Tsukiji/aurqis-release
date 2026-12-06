import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n";
import { invokeOnTarget } from "../remote/rpc";
import type { PeerChat, PeerProject, RemoteChatSeed } from "../remote/types";
import type { ChatThread, GitHubIssue, GitHubOverview, GitHubPr, RightTabKind, UiState } from "../types";

type GitAction = "fetch" | "pull" | "push" | "pr";
type GitNotice = { ok: boolean; text: string; url?: string };
type OverviewResult = { key: string; data: GitHubOverview | null; error?: string };

export interface UseGitHubPaneParams {
  ui: UiState;
  activeWorkspaceProject: UiState["projects"][number] | null;
  activeChat: ChatThread | null;
  activeRightTab: RightTabKind | null;
  activePeerId: string | null;
  activePeerOnline: boolean;
  activeRemoteChat: PeerChat | null;
  activeRemoteWsProject: PeerProject | null;
  createChat: (projectId: string | null, dmAgent?: string | null, participants?: string[], title?: string, cwdOverride?: string) => string;
  createRemoteChat: (peerId: string, projectId: string | null, seed: RemoteChatSeed) => void;
  setLocalChatDraft: (chatId: string, prompt: string) => void;
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
  refreshGit: (cwd: string, peerId?: string | null) => Promise<void>;
}

export function useGitHubPane({
  ui, activeWorkspaceProject, activeChat, activeRightTab, activePeerId, activePeerOnline,
  activeRemoteChat, activeRemoteWsProject, createChat, createRemoteChat, setLocalChatDraft, composerRef, refreshGit,
}: UseGitHubPaneParams) {
  const ghTargetCwd = activePeerId
    ? (activePeerOnline ? activeRemoteChat?.cwd || activeRemoteWsProject?.folder || "" : "")
    : activeChat?.cwd || activeWorkspaceProject?.folder || "";
  const projectId = activePeerId
    ? activeRemoteChat?.projectId ?? activeRemoteWsProject?.id ?? null
    : activeChat?.projectId ?? activeWorkspaceProject?.id ?? ui.projects.find((p) => !p.archived && p.folder === ghTargetCwd)?.id ?? null;
  const target = useMemo(() => ({
    peerId: activePeerId, cwd: ghTargetCwd, key: JSON.stringify([activePeerId, ghTargetCwd]),
  }), [activePeerId, ghTargetCwd]);
  const active = useRef(target);
  const ghTargetCwdRef = useRef(ghTargetCwd);
  const request = useRef(0);
  const [overview, setOverview] = useState<OverviewResult | null>(null);
  const [loadingKey, setLoadingKey] = useState("");
  const [notice, setNotice] = useState<{ key: string; notice: GitNotice } | null>(null);
  const busyRef = useRef<Record<string, GitAction>>({});
  const [busy, setBusy] = useState(busyRef.current);
  const [ghPrOpen, setGhPrOpen] = useState(false);
  const [ghPrTitle, setGhPrTitle] = useState("");
  const [ghPrBody, setGhPrBody] = useState("");
  const [ghPrDraft, setGhPrDraft] = useState(false);

  useLayoutEffect(() => {
    active.current = target;
    ghTargetCwdRef.current = target.cwd;
    request.current++;
    setOverview(null);
    setNotice(null);
    setLoadingKey("");
    setGhPrOpen(false);
    setGhPrTitle("");
    setGhPrBody("");
    setGhPrDraft(false);
  }, [target]);

  // Callers handling local worktree or adapter events omit peerId.
  const refreshGitHub = useCallback(async (cwd: string, peerId: string | null = null) => {
    const current = active.current;
    if (!cwd || current.cwd !== cwd || current.peerId !== peerId) return;
    const seq = ++request.current;
    setLoadingKey(current.key);
    try {
      const data = await invokeOnTarget<GitHubOverview>(peerId, "github_overview", { cwd });
      if (seq === request.current) setOverview({ key: current.key, data });
    } catch (error) {
      if (seq === request.current) setOverview({ key: current.key, data: null, error: String(error) });
    } finally {
      if (seq === request.current) setLoadingKey("");
    }
  }, []);

  useEffect(() => {
    if (ui.rightOpen && activeRightTab === "github" && target.cwd) void refreshGitHub(target.cwd, target.peerId);
  }, [ui.rightOpen, activeRightTab, target, refreshGitHub]);

  const runAction = async (action: GitAction, perform: () => Promise<GitNotice>) => {
    if (!target.cwd || active.current !== target || busyRef.current[target.key]) return;
    busyRef.current = { ...busyRef.current, [target.key]: action };
    setBusy(busyRef.current);
    setNotice(null);
    try {
      const result = await perform();
      if (active.current.key === target.key) {
        setNotice({ key: target.key, notice: result });
        await refreshGitHub(target.cwd, target.peerId);
        if (action !== "pr") void refreshGit(target.cwd, target.peerId);
      }
    } catch (error) {
      if (active.current.key === target.key) setNotice({ key: target.key, notice: { ok: false, text: String(error) } });
    } finally {
      const remaining = { ...busyRef.current };
      delete remaining[target.key];
      busyRef.current = remaining;
      setBusy(remaining);
    }
  };

  const runGitSync = (action: "fetch" | "pull" | "push") => runAction(action, async () => {
    const res = await invokeOnTarget<{ ok: boolean; output: string }>(target.peerId, "git_sync", { cwd: target.cwd, action });
    const firstLine = res.output.trim().split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
    const clipped = firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine;
    const fallback = action === "fetch" ? t("Fetch 完了") : action === "pull" ? t("Pull 完了") : t("Push 完了");
    return { ok: res.ok, text: clipped || fallback };
  });

  const submitGhPr = async () => {
    if (!ghPrTitle.trim()) return;
    await runAction("pr", async () => {
      const res = await invokeOnTarget<{ url: string; branch: string }>(target.peerId, "github_create_pr", {
        cwd: target.cwd, title: ghPrTitle.trim(), body: ghPrBody, draft: ghPrDraft,
      });
      if (active.current === target) {
        setGhPrOpen(false);
        setGhPrTitle("");
        setGhPrBody("");
        setGhPrDraft(false);
      }
      return { ok: true, text: t("PR を作成しました"), url: res.url };
    });
  };

  const prepareThread = (title: string, prompt: string, newLocalThread: boolean) => {
    if (!target.cwd || active.current !== target) return;
    if (target.peerId) {
      createRemoteChat(target.peerId, projectId, { title, prompt, cwd: target.cwd });
      return;
    }
    const chatId = newLocalThread || !activeChat ? createChat(projectId, null, undefined, title, target.cwd) : activeChat.id;
    setLocalChatDraft(chatId, prompt);
    setTimeout(() => composerRef.current?.focus(), 30);
  };

  const requestPrReview = (pr: GitHubPr) => {
    const prompt = `PR #${pr.number}「${pr.title}」(${pr.headRefName} -> ${pr.baseRefName})\n${pr.url}\nこのPRの変更内容を確認してレビューしてください。`;
    prepareThread(`PR #${pr.number} ${pr.title}`.slice(0, 80), prompt, false);
  };

  const createThreadFromIssue = (issue: GitHubIssue) => {
    const body = issue.body.trim();
    const excerpt = body.length > 800 ? `${body.slice(0, 800)}…` : body;
    const prompt = [
      `Issue #${issue.number}「${issue.title}」`, issue.url, ...(excerpt ? ["", excerpt] : []),
      "", "このIssueについて確認し、対応方針と実装を進めてください。",
    ].join("\n");
    prepareThread(`#${issue.number} ${issue.title}`.slice(0, 80), prompt, true);
  };

  const currentOverview = overview?.key === target.key ? overview : null;
  return {
    ghPrOpen, setGhPrOpen, ghPrTitle, setGhPrTitle, ghPrBody, setGhPrBody, ghPrDraft, setGhPrDraft,
    ghTargetCwd, ghTargetCwdRef, ghBusyAction: busy[target.key] ?? null,
    ghLoading: !!target.cwd && (loadingKey === target.key || !currentOverview),
    ghOverviewError: currentOverview?.error,
    currentGhData: currentOverview?.data ?? null,
    currentGhNotice: notice?.key === target.key ? notice.notice : null,
    refreshGitHub, runGitSync, submitGhPr, requestPrReview, createThreadFromIssue,
  };
}
