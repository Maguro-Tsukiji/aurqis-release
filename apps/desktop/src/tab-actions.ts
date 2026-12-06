/**
 * Pure helpers for workspace tab closing and right-pane text summaries.
 */

export function closeOtherTabIds(tabs: string[], keepId: string): string[] {
  return tabs.includes(keepId) ? [keepId] : tabs;
}

export function closeRightTabIds(tabs: string[], pivotId: string): string[] {
  const idx = tabs.indexOf(pivotId);
  return idx >= 0 ? tabs.slice(0, idx + 1) : tabs;
}

export function resolveActiveTabAfterBulkClose(
  prevTabs: string[],
  nextTabs: string[],
  currentActive: string | null,
): string | null {
  if (currentActive && nextTabs.includes(currentActive)) return currentActive;
  if (nextTabs.length === 0) return null;
  if (currentActive) {
    const oldIdx = prevTabs.indexOf(currentActive);
    if (oldIdx >= 0) {
      return nextTabs[Math.min(oldIdx, nextTabs.length - 1)] ?? nextTabs[nextTabs.length - 1];
    }
  }
  return nextTabs[nextTabs.length - 1];
}

export function insertSnippetIntoDraft(current: string, snippet: string, separator = "\n"): string {
  const cleanSnippet = snippet.trim();
  if (!cleanSnippet) return current;
  if (!current.trim()) return cleanSnippet;
  return `${current.replace(/\s+$/, "")}${separator}${cleanSnippet}`;
}

export function insertMentionTokenIntoDraft(current: string, agentId: string): string {
  const token = `@${agentId}`;
  if (!current) return `${token} `;
  if (/\s$/.test(current)) return `${current}${token} `;
  return `${current} ${token} `;
}

export function parsePorcelainFilePath(statusLine: string): string {
  const raw = statusLine.length > 3 ? statusLine.slice(3).trim() : statusLine.trim();
  const target = raw.includes(" -> ") ? (raw.split(" -> ").pop() ?? raw).trim() : raw;
  if (target.length >= 2 && target.startsWith("\"") && target.endsWith("\"")) {
    return target.slice(1, -1);
  }
  return target;
}
