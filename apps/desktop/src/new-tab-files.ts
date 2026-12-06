import { normalizeExternalHttpUrl } from "@aurqis2/ui/chat-links";

type Choice = {kind:"wait" | "keep" | "other"} | {kind:"file"; path:string};

export const projectQueryPath = (text: string) => text.trim().replace(/\\/g, "/").replace(/^\.\//, "");
export const explicitUrl = (text: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(text);

const numericOrLocalHost = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[a-f\d:]+\])(?::\d+)?(?:[/?#]|$)/i;
const domain = /^[\w.-]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i;

export function webDestination(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const url = normalizeExternalHttpUrl(text);
  if (url) return url;
  if (numericOrLocalHost.test(text)) return normalizeExternalHttpUrl("http://" + text);
  if (domain.test(text)) return normalizeExternalHttpUrl("https://" + text);
  if (/^[a-z][\w.+-]*:/i.test(text)) return null;
  return "https://www.google.com/search?q=" + encodeURIComponent(text);
}

export function newTabFileChoice(text: string, canSearch: boolean, files?: string[], failed = false): Choice {
  const path = projectQueryPath(text);
  const exact = path.toLowerCase();
  const match = files?.find(file => file === path)
    ?? files?.find(file => file.toLowerCase() === exact)
    ?? files?.find(file => file.split("/").at(-1)?.toLowerCase() === exact);
  if (match) return {kind:"file", path:match};
  const fileLike = /[\\/]|^\.|^[^\s]+\.[^\s]+$|^(?:README|LICENSE|CHANGELOG|Makefile|Dockerfile)$/i.test(text);
  if (!fileLike || explicitUrl(text)) return {kind:"other"};
  if (failed) return {kind:"keep"};
  // A dotted name can be a file or a bare hostname. Wait for the selected
  // project's lookup before opening it, even when Enter beats the debounce.
  if (canSearch && files === undefined) return {kind:"wait"};
  const first = path.split("/")[0];
  const fileExtension = /\.(?:md|markdown|mdown|tsx?|jsx?|[cm]js|css|html?|json|ya?ml|toml|py|rs|go|java|cpp|c|h|sh|pdf|png|svg|webp|jpe?g|gif|txt)$/i.test(first);
  if (numericOrLocalHost.test(text) || (domain.test(text) && !fileExtension)) return {kind:"other"};
  // A missing project path still offers the explicit web-search action.
  return files?.[0] ? {kind:"file",path:files[0]} : {kind:"keep"};
}
