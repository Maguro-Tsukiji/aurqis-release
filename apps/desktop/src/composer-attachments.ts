export type FileBadgeTone = "md" | "code" | "data" | "doc" | "media" | "dir" | "file";

export interface ComposerFileBadge {
  code: string;
  tone: FileBadgeTone;
}

export type ComposerAttachment =
  | {
      key: string;
      kind: "image";
      id: string;
      name: string;
      mime: string;
      path: string;
      dataUrl: string;
    }
  | {
      key: string;
      kind: "file";
      name: string;
      path: string;
      ext: string;
      isDir: boolean;
    };

export interface ComposerSubmission {
  displayText: string;
  agentText: string;
  imageAttachments: { id: string; name: string; mime: string; path: string }[];
  fileAttachments: { name: string; path: string; isDir?: boolean }[];
}

const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "pyw", "go",
  "java", "kt", "kts", "swift", "c", "cc", "cpp", "h", "hpp", "cs",
  "css", "scss", "less", "html", "htm", "vue", "svelte", "astro",
  "sh", "zsh", "bash", "fish", "ps1", "sql", "rb", "php", "lua", "r",
]);

const DATA_EXTS = new Set([
  "json", "jsonc", "yaml", "yml", "toml", "xml", "csv", "tsv", "env", "ini", "lock",
]);

const DOC_EXTS = new Set([
  "pdf", "txt", "rtf", "doc", "docx", "pages", "odt", "log",
]);

const MEDIA_EXTS = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "svg", "ico", "bmp", "tiff", "heic",
  "mp4", "mov", "webm", "mp3", "wav", "m4a",
]);

export function fileExtensionOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  return m ? m[1].toLowerCase() : "";
}

export function fileBadgeOf(name: string, isDir?: boolean): ComposerFileBadge {
  if (isDir) return { code: "DIR", tone: "dir" };
  const ext = fileExtensionOf(name);
  if (!ext) return { code: "FILE", tone: "file" };
  if (ext === "md" || ext === "mdx" || ext === "markdown") {
    return { code: "MD", tone: "md" };
  }
  const code = ext.toUpperCase().slice(0, 4);
  if (CODE_EXTS.has(ext)) return { code, tone: "code" };
  if (DATA_EXTS.has(ext)) return { code, tone: "data" };
  if (DOC_EXTS.has(ext)) return { code, tone: "doc" };
  if (MEDIA_EXTS.has(ext)) return { code, tone: "media" };
  return { code, tone: "file" };
}

function unwrapOuterDelimiters(raw: string): string {
  let s = raw.trim();
  if (
    (s.startsWith("\"") && s.endsWith("\"")) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith("<") && s.endsWith(">"))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function unwrapMarkdownFileLink(raw: string): string | null {
  const m = /^\[([^\]]*)\]\(([^)\n]+)\)$/.exec(raw);
  if (!m) return null;
  let target = m[2].trim();
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  return target || null;
}

function isSingleFileCandidate(rawLine: string): string | null {
  const unwrapped = unwrapOuterDelimiters(rawLine);
  if (!unwrapped) return null;

  const mdTarget = unwrapMarkdownFileLink(unwrapped);
  const candidate = mdTarget ? unwrapOuterDelimiters(mdTarget) : unwrapped;
  if (!candidate) return null;

  if (/^#/.test(candidate) || /[。、！？]$/.test(candidate)) return null;
  if (/^(?:https?|mailto|data|javascript|vbscript|about|blob):/i.test(candidate)) return null;

  if (/^file:\/\//i.test(candidate)) return candidate;
  if (/^[A-Za-z]:[\\/]/.test(candidate)) return candidate;
  if (/^\\\\[^\\]+[\\/]/.test(candidate)) return candidate;
  if (/^~[\\/].+/.test(candidate)) return candidate;

  // Unix absolute path: allow spaces in existing path, require >=2 segments or a file extension.
  if (candidate.startsWith("/") && !candidate.startsWith("//")) {
    if (candidate.indexOf("/", 1) > 0 || /\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?(?:#.*)?$/.test(candidate)) {
      return candidate;
    }
    return null;
  }

  // Relative path or filename with extension (whitespace disallowed to avoid capturing prose).
  if (/\s/.test(candidate)) return null;
  if (/^\d+(?:\.\d+)+$/.test(candidate)) return null;
  if (/^[^<>:"|?*]+\/[^<>:"|?*]+(?::\d+(?::\d+)?)?(?:#.*)?$/.test(candidate)) return candidate;
  if (/^[^<>:"|?*\/]+\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?(?:#.*)?$/.test(candidate)) return candidate;

  return null;
}

/**
 * Extract local path / file:// URI candidates from pasted clipboard text
 * when the pasted payload consists solely of file links or paths.
 * Returns null for regular prose, web URLs, commands, or mixed snippets.
 */
export function extractPastedFileCandidates(
  plainText: string,
  uriListText?: string,
): string[] | null {
  if (uriListText) {
    const uriLines = uriListText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    if (uriLines.length > 0 && uriLines.every((l) => /^file:\/\//i.test(l))) {
      return uriLines;
    }
  }

  const trimmed = plainText.trim();
  if (!trimmed) return null;

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 20) return null;

  const out: string[] = [];
  for (const line of lines) {
    if (/^[-*+]\s/.test(line)) return null;
    const cand = isSingleFileCandidate(line);
    if (!cand) return null;
    out.push(cand);
  }
  return out;
}

export function buildComposerSubmission(
  rawText: string,
  attachments: ComposerAttachment[],
): ComposerSubmission {
  const displayText = rawText.trim();
  const imageAttachments = attachments
    .filter((a): a is Extract<ComposerAttachment, { kind: "image" }> => a.kind === "image")
    .map((a) => ({ id: a.id, name: a.name, mime: a.mime, path: a.path }));
  const fileAttachments = attachments
    .filter((a): a is Extract<ComposerAttachment, { kind: "file" }> => a.kind === "file")
    .map((a) => ({ name: a.name, path: a.path, ...(a.isDir ? { isDir: true } : {}) }));

  if (attachments.length === 0) {
    return {
      displayText,
      agentText: displayText,
      imageAttachments,
      fileAttachments,
    };
  }

  const lines = attachments.map((a) =>
    a.kind === "image"
      ? `- [画像] ${a.name}: ${a.path}`
      : `- [${a.isDir ? "フォルダ" : "ファイル"}] ${a.name}: ${a.path}`,
  );
  const block = `【添付ファイル】\n${lines.join("\n")}`;
  return {
    displayText,
    agentText: displayText ? `${displayText}\n\n${block}` : block,
    imageAttachments,
    fileAttachments,
  };
}
