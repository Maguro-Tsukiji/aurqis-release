import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { invokeOnTarget } from "../remote/rpc";
import type { RightTabKind } from "../types";

export type GitText = { status: string; diff: string; testLog?: boolean; worktreeSessionId?: string; loading?: boolean };

export function useGitDiff(cwd: string, peerId: string | null, chatId: string | undefined, rightOpen: boolean, tab: RightTabKind | null) {
  const key = JSON.stringify([peerId, cwd, chatId]);
  const visible = rightOpen && tab === "diff";
  const target = useRef({ key, cwd, peerId, visible });
  const request = useRef(0);
  const showingDetail = useRef(false);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; text: GitText } | null>(null);
  const skipNextGitRefreshRef = useRef(false);

  useLayoutEffect(() => {
    if (target.current.key !== key) {
      request.current++;
      showingDetail.current = false;
      setResult(null);
    }
    target.current = { key, cwd, peerId, visible };
  }, [key, cwd, peerId, visible]);

  // Only an older host that does not implement structured file reviews needs the whole patch.
  const loadLegacyGit = useCallback(async () => {
    const current = target.current;
    if (!current.cwd || !current.visible || showingDetail.current) return;
    const id = ++request.current;
    let text: GitText;
    try {
      const [status, diff] = await Promise.all([
        invokeOnTarget<string>(current.peerId, "git_status", { cwd: current.cwd }),
        invokeOnTarget<string>(current.peerId, "git_diff", { cwd: current.cwd }),
      ]);
      text = { status, diff };
    } catch (error) {
      text = { status: String(error), diff: "" };
    }
    if (target.current.key === current.key && id === request.current) setResult({ key: current.key, text });
  }, []);

  const refreshGit = useCallback(async (requestedCwd: string, requestedPeerId: string | null = null, selectWorkingTree = false) => {
    const current = target.current;
    if (!requestedCwd || current.cwd !== requestedCwd || current.peerId !== requestedPeerId) return;
    if (showingDetail.current && !selectWorkingTree) return;
    ++request.current;
    if (showingDetail.current) {
      showingDetail.current = false;
      setResult(null);
    }
    setRevision(value => value + 1);
  }, []);

  const previous = useRef({ key, visible });
  useEffect(() => {
    const opened = visible && !previous.current.visible && previous.current.key === key;
    previous.current = { key, visible };
    const preserve = skipNextGitRefreshRef.current;
    skipNextGitRefreshRef.current = false;
    if (opened && showingDetail.current && !preserve) void refreshGit(cwd, peerId, true);
  }, [key, visible, cwd, peerId, refreshGit]);

  const beginGitDetail = () => {
    const id = ++request.current;
    showingDetail.current = true;
    return (text?: GitText) => {
      if (key !== target.current.key || id !== request.current) return false;
      if (text) setResult({ key, text });
      else showingDetail.current = false;
      return true;
    };
  };
  const gitText = result?.key === key ? result.text : { status: cwd ? t("読み込み中…") : "", diff: "", loading: !!cwd };
  return { gitText, gitReviewRevision: revision, loadLegacyGit, refreshGit, beginGitDetail, skipNextGitRefreshRef };
}
