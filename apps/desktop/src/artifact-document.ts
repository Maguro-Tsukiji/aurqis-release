import { marked, Renderer } from "marked";

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[ch]!);
}

export function artifactBlocks(source: string) {
  const text = source.replace(/\r\n?/g, "\n");
  const tokens = marked.lexer(text);
  const renderer = new Renderer();
  renderer.image = ({ href, text: alt }) => {
    const label = escapeHtml(alt || href);
    // Image paths must be read from the owning project, including paired hosts.
    if (/^https?:\/\//i.test(href)) return '<a href="' + escapeHtml(href) + '">' + label + '</a>';
    return '<span data-project-image="' + escapeHtml(href) + '">' + label + '</span>';
  };
  let offset = 0;
  let line = 1;
  return tokens.flatMap(token => {
    const start = text.indexOf(token.raw, offset);
    if (start !== -1) {
      // Marked omits reference definitions from its render tokens.
      line += text.slice(offset, start).split("\n").length - 1;
      offset = start;
    }
    const first = line;
    line += token.raw.split("\n").length - 1;
    offset += token.raw.length;
    const excerpt = token.raw.trimEnd();
    const last = first + excerpt.split("\n").length - 1;
    return token.type === "space" || token.type === "def" ? [] : [{
      first, last, type: token.type, excerpt: excerpt.slice(0, 360),
      html: marked.parser(Object.assign([token], { links: tokens.links }), { renderer }),
    }];
  });
}

export function resolveProjectLink(documentPath: string, href: string): string | null {
  if (!href || href.startsWith("#") || href.startsWith("?")) return null;
  try {
    const relative = decodeURIComponent(href.split(/[?#]/)[0]);
    if (!relative || relative.startsWith("/") || relative.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(relative)) return null;
    const parts = documentPath.split("/").slice(0, -1);
    for (const piece of relative.split("/")) {
      if (piece === "..") { if (!parts.length) return null; parts.pop(); }
      else if (piece && piece !== ".") {
        if (piece.toLowerCase() === ".git" || piece.includes("\0")) return null;
        parts.push(piece);
      }
    }
    return parts.length ? parts.join("/") : null;
  } catch { return null; }
}

export function artifactComment(path: string, block: {first: number; last: number; excerpt: string}, comment: string) {
  const range = block.first === block.last ? String(block.first) : block.first + "-" + block.last;
  return path + " #L" + range + "\n> " + block.excerpt.replace(/\n/g, "\n> ") + "\n" + comment.trim();
}
