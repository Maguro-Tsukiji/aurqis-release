import { useLayoutEffect, useMemo, useRef } from "react";
import { appDocumentUrl, appHostReceiver } from "../mcp-app-view";
import { currentLang } from "../i18n";
import type { AppTabState } from "../types";

export function McpAppPane({view, active}: {view: AppTabState; active: boolean}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const document = useMemo(() => {
    const channelId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2,"0")).join("");
    return {channelId, src:appDocumentUrl(view,channelId)};
  }, [view]);
  useLayoutEffect(() => {
    const frame = ref.current!;
    let port: MessagePort | undefined;
    const handle = appHostReceiver(view,currentLang,message => {
      port?.postMessage({origin:window.location.origin,message});
    });
    function receive(event: MessageEvent) {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      if (event.data?.aurqisAppChannel === document.channelId && event.ports.length === 1) {
        if (!port) port = event.ports[0];
        else event.ports[0].close();
      } else if (port) handle(event.data);
    }
    window.addEventListener("message", receive);
    return () => { window.removeEventListener("message", receive); port?.close(); };
  }, [document,view]);
  return <iframe className="mcp-app-view" ref={ref} title={view.title} sandbox="allow-scripts" hidden={!active}
    referrerPolicy="no-referrer" src={document.src}/>;
}
