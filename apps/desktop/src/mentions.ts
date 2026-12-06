export function filterMentionCandidates<T extends { id: string }>(
  pool: readonly T[],
  participantIds: readonly string[],
  query: string,
  aliases: Readonly<Record<string, string>> = {},
): T[] {
  const allowed = new Set(participantIds);
  const q = query.toLowerCase();
  const aliasTarget = aliases[q];
  return pool.filter(
    (a) =>
      allowed.has(a.id) &&
      (a.id.toLowerCase().startsWith(q) || aliasTarget === a.id),
  );
}

// Diff excerpts include author-written code and paths. Only the reviewer's prose
// should select recipients, even when the source itself contains an agent name.
export function mentionTokens(text: string): string[] {
  let fence = "";
  const tokens: string[] = [];
  for (const line of text.split("\n")) {
    if (fence) {
      const marker = line.trimEnd();
      if (marker.length >= fence.length && [...marker].every((char) => char === fence[0])) fence = "";
      continue;
    }
    const opening = /^(`{3,}|~{3,})diff\s*$/i.exec(line);
    if (opening) {
      fence = opening[1];
    } else {
      for (const match of line.matchAll(/@([A-Za-z0-9_-]+)/g)) tokens.push(match[1].toLowerCase());
    }
  }
  return tokens;
}
