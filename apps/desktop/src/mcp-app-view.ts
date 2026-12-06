import type { AppTabState } from "./types";

const MAX_HTML_BYTES = 512_000;
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function httpsOrigins(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const origins = new Set<string>();
  for (const value of values.slice(0, 32)) {
    if (typeof value !== "string") continue;
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && /^([a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(url.hostname)
          && url.origin === value.replace(/\/$/, "")) origins.add(url.origin);
    } catch { /* Invalid CSP source. */ }
  }
  return [...origins];
}

function appMime(value: unknown): boolean {
  if (typeof value !== "string" || /[\r\n]/.test(value)) return false;
  const type = /^\s*text\/html\s*/i.exec(value);
  if (!type) return false;
  const field = /;\s*([\w!#$%&'*+.^|`~-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([\w!#$%&'*+.^|`~-]+))\s*/gy;
  let offset = type[0].length;
  let profile: string | undefined;
  while (offset < value.length) {
    field.lastIndex = offset;
    const match = field.exec(value);
    if (!match) return false;
    offset = field.lastIndex;
    if (match[1].toLowerCase() === "profile") {
      if (profile !== undefined) return false;
      profile = match[2]?.replace(/\\(.)/g,"$1") ?? match[3];
    }
  }
  return profile?.toLowerCase() === "mcp-app";
}

export function readAppResource(args: Record<string, unknown>): AppTabState {
  const resource = args.resource;
  if (!object(resource)) throw new Error("Missing MCP resource");
  const {uri, mimeType} = resource;
  if (typeof uri !== "string" || !/^ui:\/\/[^\s]+$/.test(uri) || uri.length > 2048 ||
    !appMime(mimeType)) throw new Error("Expected an HTML MCP App resource with a ui:// URI");
  let html = resource.text;
  if (html === undefined && typeof resource.blob === "string" && resource.blob.length <= 4 * Math.ceil(MAX_HTML_BYTES / 3)) {
    const bytes = Uint8Array.from(atob(resource.blob), c => c.charCodeAt(0));
    html = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
  }
  if (typeof html !== "string" || !html.trim() || html.length > MAX_HTML_BYTES ||
    new TextEncoder().encode(html).length > MAX_HTML_BYTES) throw new Error("Empty or oversized MCP HTML resource (limit 512 KB)");
  if (args.toolResult !== undefined && !object(args.toolResult)) throw new Error("toolResult must be a CallToolResult object");
  const meta = resource._meta;
  const csp = object(meta) && object(meta.ui) && object(meta.ui.csp) ? meta.ui.csp : {};
  return {uri, html, title: typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 120) : uri,
    resourceOrigins: httpsOrigins(csp.resourceDomains), connectOrigins: httpsOrigins(csp.connectDomains),
    toolInput: object(args.toolInput) ? args.toolInput : undefined, toolResult: args.toolResult};
}

export function appDocumentUrl(view: AppTabState, channelId: string): string {
  if (!/^[a-f0-9]{32}$/i.test(channelId)) throw new Error("Invalid app document identifier");
  // The data URL and iframe sandbox keep the app off the desktop host origin.
  // Enforce the resource policy before the browser processes any app markup.
  const assets = view.resourceOrigins.join(" ");
  const csp = [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-src 'none'", "object-src 'none'",
    "script-src 'unsafe-inline' " + assets, "style-src 'unsafe-inline' " + assets,
    "font-src data: " + assets, "img-src data: blob: " + assets,
    "connect-src " + (view.connectOrigins.join(" ") || "'none'"),
  ].join("; ");
  const prefix = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + csp + '">';
  // WindowProxy survives a navigation in a sandbox. A port created in this
  // document delivers the result only to this resource, even after a later
  // document occupies the iframe. MCP clients still see normal MessageEvents.
  const bridge = `<script>(() => {
    const {port1, port2} = new MessageChannel();
    port1.onmessage = ({data}) => window.dispatchEvent(new MessageEvent("message", {
      source: window.parent, origin: data.origin, data: data.message
    }));
    window.parent.postMessage({aurqisAppChannel: "${channelId}"}, "*", [port2]);
  })();</script>`;
  return "data:text/html;charset=utf-8," + encodeURIComponent((prefix + bridge + view.html).toWellFormed());
}

export function appHostReceiver(view: AppTabState, locale: () => string, send: (message: object) => void) {
  let state: "new" | "ready" | "delivered" = "new";
  return (message: unknown) => {
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return;
    if (message.method === "ui/notifications/initialized") {
      if (state !== "ready") return;
      state = "delivered";
      if (view.toolInput) send({jsonrpc:"2.0", method:"ui/notifications/tool-input", params:{arguments:view.toolInput}});
      send({jsonrpc:"2.0", method:"ui/notifications/tool-result", params:view.toolResult ?? {content:[]}});
      return;
    }
    if (typeof message.id !== "number" && typeof message.id !== "string") return;
    const reply = {jsonrpc:"2.0", id:message.id};
    if (message.method === "ui/initialize") {
      if (state === "new") state = "ready";
      send({...reply, result:{protocolVersion:"2026-01-26", hostInfo:{name:"AURQIS",version:"1"},
        hostCapabilities:{}, hostContext:{platform:"desktop",displayMode:"inline",locale:locale()}}});
    } else if (message.method === "ping") send({...reply, result:{}});
    else send({...reply, error:{code:-32601,message:"Method not supported by this host"}});
  };
}
