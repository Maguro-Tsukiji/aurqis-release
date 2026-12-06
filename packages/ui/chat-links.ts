/**
 * Shared chat link parsing, sanitization, and classification utilities used
 * by both the desktop (Tauri) and mobile (PWA) frontends.
 */

export const ALLOWED_CHAT_URI_REGEXP =
  /^(?:(?:https?|mailto|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

export type ChatLinkTarget =
  | { kind: "empty" }
  | { kind: "anchor"; hash: string }
  | { kind: "external"; url: string }
  | { kind: "mailto"; url: string }
  | { kind: "local"; path: string }
  | { kind: "unsupported"; raw: string };

export type TextUrlSegment =
  | { type: "text"; value: string }
  | { type: "link"; value: string; url: string };

const FULLWIDTH_DELIMITER_RE =
  /[。、．，・！？：；〜～「」『』【】〈〉《》〔〕［］｛｝（]/;

const FULLWIDTH_CLOSING_MAP: Record<string, string> = {
  "）": "（",
  "」": "「",
  "』": "『",
  "】": "【",
  "〉": "〈",
  "》": "《",
  "〕": "〔",
  "］": "［",
  "｝": "｛",
};

const ASCII_TRAILING_PUNCT = new Set([".", ",", "!", "?", ":", ";", "'", '"', ">"]);

function countChar(s: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === ch) n += 1;
  }
  return n;
}

/**
 * Strip Japanese sentence punctuation / brackets and unbalanced ASCII
 * trailing characters from an auto-detected URL.
 */
export function trimDetectedUrl(raw: string, includeAsciiPunct = true): string {
  let s = raw;

  // Cut at the first fullwidth punctuation / opening bracket, or an
  // unbalanced fullwidth closing bracket (e.g. `（https://example.com/a）と`).
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (FULLWIDTH_DELIMITER_RE.test(ch)) {
      s = s.slice(0, i);
      break;
    }
    const open = FULLWIDTH_CLOSING_MAP[ch];
    if (open && countChar(s.slice(0, i), open) <= countChar(s.slice(0, i), ch)) {
      s = s.slice(0, i);
      break;
    }
  }

  while (s.length > 0) {
    const last = s[s.length - 1];
    if (includeAsciiPunct && ASCII_TRAILING_PUNCT.has(last)) {
      s = s.slice(0, -1);
      continue;
    }
    if (includeAsciiPunct && last === ")" && countChar(s, "(") < countChar(s, ")")) {
      s = s.slice(0, -1);
      continue;
    }
    if (includeAsciiPunct && last === "]" && countChar(s, "[") < countChar(s, "]")) {
      s = s.slice(0, -1);
      continue;
    }
    const fwOpen = FULLWIDTH_CLOSING_MAP[last];
    if (fwOpen && countChar(s, fwOpen) < countChar(s, last)) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }

  return s;
}

/**
 * Marked's cleanUrl percent-encodes IPv6 brackets (`[` -> `%5B`, `]` -> `%5D`).
 * Restore literal brackets on IPv6 authority hosts so browsers and OS openers accept them.
 */
export function fixIpv6PercentEncodedHost(url: string): string {
  return url.replace(
    /^(https?:\/\/)%5B([0-9a-fA-F:.]+(?:%25[0-9A-Za-z._-]+)?)%5D((?::\d+)?(?:[/?#].*)?)$/i,
    "$1[$2]$3",
  );
}

/**
 * Validate and normalize an external `http://` or `https://` URL so characters
 * disallowed by the Rust command validator (`"`, `<`, `>`, `|`, `^`, `` ` ``)
 * in query/fragment parts are safely percent-encoded.
 */
export function normalizeExternalHttpUrl(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^\/\/[A-Za-z0-9.-]+(?::\d+)?(?:[/?#]|$)/.test(candidate)) {
    candidate = `https:${candidate}`;
  }
  candidate = fixIpv6PercentEncodedHost(candidate);
  if (!/^https?:\/\//i.test(candidate)) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return null;
  }
  if (/[\x00-\x1f\x7f\s"<>|^`]/.test(parsed.hostname)) {
    return null;
  }

  const serialized = parsed.href
    .replace(/"/g, "%22")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/\|/g, "%7C")
    .replace(/\^/g, "%5E")
    .replace(/`/g, "%60");
  if (/[\x00-\x1f\x7f\s]/.test(serialized)) return null;
  return serialized;
}

export function isValidMailtoUrl(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!/^mailto:/i.test(trimmed)) return false;
  if (/^[-]|[\x00-\x1f\x7f\s"<>|^`]/.test(trimmed)) return false;
  const recipient = trimmed.slice(7).split("?")[0] ?? "";
  const at = recipient.indexOf("@");
  return at > 0 && at < recipient.length - 1;
}

function isWindowsDrivePath(s: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(s);
}

function hasOtherUriScheme(s: string): boolean {
  if (isWindowsDrivePath(s)) return false;
  if (s.includes("://")) return true;
  const colon = s.indexOf(":");
  if (colon <= 0) return false;
  const scheme = s.slice(0, colon);
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) return false;
  const rest = s.slice(colon + 1);
  // Treat `file:123` / `file:123:4` / `file:123#L4` as line-number suffixes, not schemes.
  if (/^\d+(?::\d+)?(?:[?#].*)?$/.test(rest)) return false;
  return true;
}

/**
 * Classify a raw `href` attribute (NEVER the browser-resolved `a.href`, which
 * turns relative paths like `src/main.tsx` into `http://127.0.0.1:1420/...` in dev).
 */
export function classifyChatLink(rawHref: string | null | undefined): ChatLinkTarget {
  const raw = (rawHref ?? "").trim();
  if (!raw) return { kind: "empty" };
  if (raw.startsWith("#")) return { kind: "anchor", hash: raw };

  if (
    /^https?:\/\//i.test(raw) ||
    /^\/\/[A-Za-z0-9.-]+(?::\d+)?(?:[/?#]|$)/.test(raw)
  ) {
    const url = normalizeExternalHttpUrl(raw);
    return url ? { kind: "external", url } : { kind: "unsupported", raw };
  }

  if (/^mailto:/i.test(raw)) {
    return isValidMailtoUrl(raw) ? { kind: "mailto", url: raw } : { kind: "unsupported", raw };
  }

  if (/^file:\/\//i.test(raw)) {
    return { kind: "local", path: raw };
  }

  if (isWindowsDrivePath(raw)) {
    return { kind: "local", path: raw };
  }

  if (hasOtherUriScheme(raw)) {
    return { kind: "unsupported", raw };
  }

  return { kind: "local", path: raw };
}

/**
 * Split plain text (e.g. user bubbles, quote excerpts, streaming fallback) into
 * text and clickable `http(s)` URL segments while keeping whitespace/newlines intact.
 */
export function splitTextWithHttpUrls(text: string): TextUrlSegment[] {
  if (!text) return [];
  const re = /https?:\/\/[^\s<>"'`]+/gi;
  const out: TextUrlSegment[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") prev.value += chunk;
    else out.push({ type: "text", value: chunk });
  };

  while ((m = re.exec(text)) !== null) {
    if (m.index > cursor) {
      pushText(text.slice(cursor, m.index));
    }
    const rawMatch = m[0];
    const clean = trimDetectedUrl(rawMatch, true);
    const tail = rawMatch.slice(clean.length);
    const normalized = clean ? normalizeExternalHttpUrl(clean) : null;
    if (normalized) {
      out.push({ type: "link", value: clean, url: normalized });
      if (tail) pushText(tail);
    } else {
      pushText(rawMatch);
    }
    cursor = m.index + rawMatch.length;
  }

  if (cursor < text.length) {
    pushText(text.slice(cursor));
  }
  return out;
}

/**
 * Replace local/unsupported markdown image references (`![alt](local/path)`)
 * with a clean text chip before parsing markdown.
 */
export function sanitizeMarkdownImageSyntax(text: string): string {
  return text.replace(
    /!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g,
    (whole, alt: string, url: string) => (/^(https?:|data:)/i.test(url) ? whole : `🖼 ${alt || "画像"}`),
  );
}

export interface MarkedLinkTokenLike {
  type: "link";
  raw: string;
  href: string;
  title?: string | null;
  text: string;
  tokens: unknown[];
  autolink?: boolean;
}

/**
 * Build a `marked.use(...)` extension object that:
 * - trims Japanese punctuation/brackets off GFM autolink URLs
 * - restores IPv6 brackets in rendered `href` attributes
 * - optionally adds `target="_blank" rel="noopener noreferrer"` for external links
 */
export function createChatMarkedExtension<TToken extends MarkedLinkTokenLike>(
  baseUrlTokenizer: (src: string) => TToken | undefined,
  baseLinkRenderer: (token: TToken) => string,
  options?: { externalTargetBlank?: boolean },
) {
  return {
    tokenizer: {
      url(this: unknown, src: string): TToken | undefined {
        const tok = baseUrlTokenizer.call(this, src);
        if (!tok) return tok;
        // Keep mailto:/xmpp: autolinks untouched; trim Japanese delimiters on http(s)/www URLs.
        if (!/^(?:https?:\/\/|www\.)/i.test(tok.raw)) return tok;
        const trimmed = trimDetectedUrl(tok.raw, true);
        if (trimmed === tok.raw) return tok;
        const href = /^www\./i.test(trimmed) ? `http://${trimmed}` : trimmed;
        if (!trimmed || !normalizeExternalHttpUrl(href)) return undefined;
        return {
          ...tok,
          raw: trimmed,
          text: trimmed,
          href,
          tokens: [{ type: "text", raw: trimmed, text: trimmed }],
        } as TToken;
      },
    },
    renderer: {
      link(this: unknown, token: TToken): string {
        let html = baseLinkRenderer.call(this, token);
        html = html.replace(
          /^<a href="([^"]*)"/,
          (_m, rawHref: string) => `<a href="${fixIpv6PercentEncodedHost(rawHref)}"`,
        );
        if (options?.externalTargetBlank) {
          const decodedHref = token.href ? fixIpv6PercentEncodedHost(token.href) : "";
          if (classifyChatLink(decodedHref).kind === "external") {
            html = html.replace(
              /^<a /,
              '<a target="_blank" rel="noopener noreferrer" ',
            );
          }
        }
        return html;
      },
    },
  };
}
