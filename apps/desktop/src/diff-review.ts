export interface DiffLocation {
  path: string;
  side: "old" | "new";
  line: number;
  hunk: number;
}

export interface DiffLine {
  text: string;
  style: "" | "add" | "del" | "hunk";
  location?: DiffLocation;
  oldContext?: DiffLocation;
}

// Git quotes unusual path bytes using C escapes and octal UTF-8 byte sequences.
function patchPath(header: string, prefix: string): string | null {
  const field = header.slice(4).split("\t")[0];
  if (!field || field === "/dev/null") return null;
  let path = field;
  if (field.startsWith('"') && field.endsWith('"')) {
    const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", '"': '"', "\\": "\\" };
    path = field.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(["\\abtnvfr])/g, (match, escaped?: string) => {
      if (escaped) return escapes[escaped];
      const bytes = match.split("\\").slice(1).map((octal: string) => Number.parseInt(octal, 8));
      return new TextDecoder().decode(Uint8Array.from(bytes));
    });
  }
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function parseReviewDiff(text: string): DiffLine[] {
  const lines: DiffLine[] = text.split(/\r?\n/).map((value) => ({ text: value, style: "" }));
  let oldPath: string | null = null;
  let newPath: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].text;
    if (header.startsWith("diff ")) {
      oldPath = newPath = null;
    } else if (header.startsWith("--- ") && lines[i + 1]?.text.startsWith("+++ ")) {
      oldPath = patchPath(header, "a/");
      newPath = patchPath(lines[++i].text, "b/");
    } else if ((oldPath || newPath) && header.startsWith("@@ ")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/.exec(header);
      if (!match) continue;
      let oldLine = Number(match[1]);
      let newLine = Number(match[3]);
      const oldEnd = oldLine + Number(match[2] ?? 1);
      const newEnd = newLine + Number(match[4] ?? 1);
      const hunk = i;
      let j = i + 1;
      const locations: Array<[DiffLine, DiffLocation]> = [];
      for (; j < lines.length && (oldLine < oldEnd || newLine < newEnd); j++) {
        const row = lines[j];
        if (row.text.startsWith("\\ ")) continue; // Git's missing-final-newline marker.
        const sign = row.text[0];
        if (sign !== "+" && sign !== "-" && sign !== " ") break;
        const deleted = sign === "-";
        const path = deleted ? oldPath : newPath;
        if (!path || (sign !== "+" && oldLine >= oldEnd) || (!deleted && newLine >= newEnd)) break;
        if (sign === " " && oldPath) row.oldContext = { path: oldPath, line: oldLine, side: "old", hunk };
        locations.push([row, { path, line: deleted ? oldLine : newLine, side: deleted ? "old" : "new", hunk }]);
        if (sign !== "+") oldLine++;
        if (!deleted) newLine++;
      }
      if (oldLine === oldEnd && newLine === newEnd) {
        lines[hunk].style = "hunk";
        for (const [row, location] of locations) {
          row.location = location;
          row.style = row.text[0] === "+" ? "add" : row.text[0] === "-" ? "del" : "";
        }
        i = j - 1;
      }
    }
  }
  return lines;
}

export function diffReviewLocation(location: DiffLocation, sideLabel: string): string {
  const path = /[\x00-\x1f\x7f]/.test(location.path) ? JSON.stringify(location.path) : location.path;
  return `${path}:${location.line} (${sideLabel})`;
}

export function formatDiffComment(lines: DiffLine[], index: number, label: string, comment: string, last = index): string {
  const start = Math.min(index, last);
  const end = Math.max(index, last);
  const hunk = lines[start].location!.hunk;
  const context = lines.slice(Math.max(hunk + 1, start - 2), end + 3)
    .filter((row) => row.location?.hunk === hunk)
    .map((row) => row.text);
  const excerpt = [label, lines[hunk].text, ...context].join("\n");
  const ticks = excerpt.match(/`+/g) ?? [];
  const fence = "`".repeat(ticks.reduce((length, run) => Math.max(length, run.length + 1), 3));
  return [comment.trim(), "", fence + "diff", excerpt, fence].join("\n");
}

export type SplitDiffRow = { left?: number; right?: number; header?: number };

export function splitDiffRows(lines: DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  for (let i = 0; i < lines.length;) {
    const start = i;
    if (!lines[i].location) { rows.push({ header: i++ }); continue; }
    if (!lines[i].style) { rows.push({ left: i, right: i }); i++; continue; }
    while (lines[i]?.style === "del") i++;
    const middle = i;
    while (lines[i]?.style === "add") i++;
    for (let j = 0; j < Math.max(middle - start, i - middle); j++) {
      rows.push({ left: start + j < middle ? start + j : undefined, right: middle + j < i ? middle + j : undefined });
    }
  }
  return rows;
}

export function formatDiffQuote(lines: DiffLine[], first: number, last: number): string | null {
  const start = Math.min(first, last), end = Math.max(first, last);
  let a = lines[start]?.location, b = lines[end]?.location;
  if (!a || !b || a.hunk !== b.hunk) return null;
  if (a.side === "old" || b.side === "old") {
    a = lines[start].oldContext ?? a;
    b = lines[end].oldContext ?? b;
  }
  if (a.side !== b.side || a.path !== b.path) return null;
  const text = lines.slice(start, end + 1).filter(row =>
    row.location?.side === a.side || (a.side === "old" && row.oldContext)
  ).map(row => row.text.slice(1));
  const label = /[\x00-\x1f\x7f]/.test(a.path) ? JSON.stringify(a.path) : a.path;
  const excerpt = [`${label} #L${a.line}${b.line === a.line ? "" : "-" + b.line}`, ...text].join("\n");
  const longest = (excerpt.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = "`".repeat(longest + 1);
  return [fence + "diff", excerpt, fence].join("\n");
}

export interface AgentEditTurn {
  id: string;
  label: string;
  sources: { sessionId: string | null; paths: string[]; isolated: boolean }[];
}

export function agentEditTurns(messages: readonly {
  id: string; kind: string; text: string; turnId?: string; sessionId?: string; changedFiles?: string[]; toolStatus?: string;
  changes?: { files: string[]; fileChanges?: { path: string }[]; sessionId: string; decision?: string };
}[]): AgentEditTurn[] {
  const worktrees = new Map(messages.flatMap(m => m.changes ? [[m.changes.sessionId, m.changes] as const] : []));
  const turns = new Map<string, AgentEditTurn>();
  const toolPaths = new Map<string, Set<string>>();
  let user: { id: string; text: string } | undefined;
  for (const m of messages) {
    if (m.kind === "user") user = m;
    const sourceSession = m.changes?.sessionId ?? m.sessionId;
    const tree = sourceSession ? worktrees.get(sourceSession) : undefined;
    if (tree?.decision === "discarded") continue;
    const isolated = Boolean(tree && !tree.decision);
    const sessionId = isolated ? tree!.sessionId : tree ? null : m.sessionId ?? null;
    // Older host tool summaries used an exact tool label but truncated long paths.
    const legacy = m.kind === "activity" && m.toolStatus === "done" && /^(?:write_file|edit_file) (.{1,119})$/.exec(m.text)?.[1];
    let paths = m.changes?.fileChanges?.map(f => f.path) ?? m.changes?.files ?? m.changedFiles ?? (legacy ? [legacy] : []);
    if (sourceSession && paths.length) {
      const reported = toolPaths.get(sourceSession) ?? new Set<string>();
      if (m.changes) paths = paths.filter(path => !reported.has(path));
      else paths.forEach(path => reported.add(path));
      toolPaths.set(sourceSession, reported);
    }
    if (!paths.length) continue;
    const id = m.turnId ? JSON.stringify([m.sessionId, m.turnId]) : user?.id ?? m.id;
    let turn = turns.get(id);
    if (!turn) {
      turn = { id, label: user?.text.split("\n")[0].slice(0, 70) || m.turnId || String(turns.size + 1), sources: [] };
      turns.set(id, turn);
    }
    let source = turn.sources.find(s => s.sessionId === sessionId);
    if (!source) {
      source = { sessionId, paths: [], isolated };
      turn.sources.push(source);
    }
    for (const path of paths) if (!source.paths.includes(path)) source.paths.push(path);
  }
  return [...turns.values()];
}
