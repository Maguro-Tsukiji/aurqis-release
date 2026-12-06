import { splitTextWithHttpUrls } from "@aurqis2/ui/chat-links";
import type { FileChange, Msg } from "./types";

export interface WorktreeSnapshot { hasWorktree?: boolean; path?: string; fileChanges?: FileChange[] }
export interface OverviewFile extends FileChange { root: string; unavailable: boolean; liveRevision?: string }

// Tool activities can use an absolute host path while change cards use a project-relative path.
function relativeFile(raw: string, root: string): string | null {
  const windows = /^[A-Za-z]:|^\\\\/.test(root);
  let path = windows ? raw.replace(/\\/g, "/") : raw;
  const folder = (windows ? root.replace(/\\/g, "/") : root).replace(/\/+$/, "");
  if (/^(?:\/|[A-Za-z]:)/.test(path)) {
    if (!(windows ? path.toLowerCase().startsWith(folder.toLowerCase() + "/") : path.startsWith(folder + "/"))) return null;
    path = path.slice(folder.length + 1);
  }
  path = path.replace(/^\.\//, "");
  return path && !path.includes("\\") && path.split("/").every(piece => piece && piece !== "." && piece !== ".." && piece.toLowerCase() !== ".git") ? path : null;
}

export function conversationOverview(chatId: string, root: string, messages: Msg[], snapshots: Record<string, WorktreeSnapshot> = {}) {
  const files = new Map<string, OverviewFile>();
  const urls = new Set<string>();
  const cards = new Map(messages.filter(m => m.chatId === chatId && m.changes).map(m => [m.changes!.sessionId, m.changes!]));
  const snapshotFileMaps = new Map<string, Map<string, FileChange>>();
  const add = (path: string, base: string, unavailable: boolean, stats?: FileChange, liveRevision?: string, sourceRoot?: string) => {
    const relative = relativeFile(path, sourceRoot || base) ?? relativeFile(path, base);
    if (!relative) return;
    const key = JSON.stringify([base, relative]);
    const prior = files.get(key);
    files.set(key, {root:base, path:relative, added:stats ? stats.added : prior?.added ?? null, deleted:stats ? stats.deleted : prior?.deleted ?? null,
      removed:stats?.removed ?? prior?.removed ?? false, unavailable, liveRevision});
  };
  for (const message of messages) {
    if (message.chatId !== chatId) continue;
    if ((message.kind === "user" || message.kind === "agent") && message.text.includes("://")) {
      for (const link of splitTextWithHttpUrls(message.text)) if (link.type === "link") urls.add(link.url);
    }
    const sid = message.changes?.sessionId || message.sessionId;
    const card = sid ? cards.get(sid) : undefined;
    const snapshot = sid ? snapshots[sid] : undefined;
    const base = card?.decision ? root : card?.worktreePath || snapshot?.path || root;
    const unavailable = card?.decision === "discarded";
    const sourceRoot = card?.worktreePath || snapshot?.path;
    const liveRevision = !card && (!sid || snapshot?.hasWorktree === false) ? message.id : undefined;
    for (const path of message.changedFiles ?? []) add(path, base, unavailable, undefined, liveRevision, sourceRoot);
    if (message.changes) {
      const details = message.changes.fileChanges ?? snapshot?.fileChanges ?? [];
      if (!details.length) for (const path of message.changes.files) add(path, base, unavailable);
      for (const entry of details) add(entry.path, base, unavailable, entry);
      if (message.changes.prUrl && message.changes.prUrl.includes("://")) {
        for (const link of splitTextWithHttpUrls(message.changes.prUrl)) if (link.type === "link") urls.add(link.url);
      }
    } else if (message.changedFiles?.length && snapshot?.fileChanges && sid) {
      let byPath = snapshotFileMaps.get(sid);
      if (!byPath) {
        byPath = new Map(snapshot.fileChanges.map(f => [f.path, f]));
        snapshotFileMaps.set(sid, byPath);
      }
      // Include only files attributed to this thread, not the entire live worktree.
      for (const path of message.changedFiles) {
        const relative = relativeFile(path, base);
        const entry = relative ? byPath.get(relative) : undefined;
        if (entry) add(entry.path, base, unavailable, entry);
      }
    }
  }
  return {files:[...files.values()], urls:[...urls]};
}
