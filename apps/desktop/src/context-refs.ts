export interface HashContextRange {
  start: number;
  end: number;
  query: string;
}

const HASH_QUERY_RE = /(?:^|[\s（(「『【\[])#([^\s#]*)$/;

/**
 * Detect an active `#file` context reference query at the given cursor offset.
 * Ignores Markdown headings (`# `, `##`), URL fragments (`https://...#id`),
 * and file line anchors (`README.md#L10`).
 */
export function extractHashContextQuery(text: string, cursor: number): HashContextRange | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const match = HASH_QUERY_RE.exec(before);
  if (!match) return null;
  const query = match[1];
  const hashIndex = safeCursor - query.length - 1;
  return { start: hashIndex, end: safeCursor, query };
}

/**
 * Replace the active `#query` range with an inline code reference to `path`,
 * adding a trailing space when appropriate so prose continues naturally.
 */
export function applyHashContextSelection(
  text: string,
  range: HashContextRange,
  path: string,
): { text: string; cursor: number } {
  const before = text.slice(0, range.start);
  const after = text.slice(range.end);
  const token = `\`${path}\``;
  const needsSpace = after.length === 0 || !/^[\s、。.,）」』】\]]/.test(after);
  const inserted = needsSpace ? `${token} ` : token;
  return {
    text: `${before}${inserted}${after}`,
    cursor: before.length + inserted.length,
  };
}
