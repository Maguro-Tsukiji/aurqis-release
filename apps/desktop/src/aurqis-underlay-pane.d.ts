interface Window {
  __AURQIS_WINDOWS_UNDERLAY__?: boolean;
  __underlayDocument?: string;
  webkit?: { messageHandlers?: {
    probe?: { postMessage(message: unknown): void };
    aurqisBrowserScreenshot?: { postMessage(message: unknown): Promise<string> };
  } };
}

declare module "aurqis-underlay-pane" {
  export interface PaneState {
    version?: 1;
    type: "pane.ready" | "pane.error" | "pane.closed";
    session: number;
    message?: string;
  }

  export interface PaneHandle {
    session: number;
    navigate(url: string): void;
    resize(): void;
    close(): void;
  }

  export interface HostMessage {
    version: 1;
    session: number;
    type: string;
    [field: string]: unknown;
  }

  export function openPane(surface: HTMLTextAreaElement, options?: {
    session?: number;
    url?: string;
    send?: (message: HostMessage) => void;
    onPress?: () => void;
    onFocus?: (focused: boolean) => void;
  }): PaneHandle;
  export function observePaneState(session: number, listener: (state: PaneState) => void, host?: Window): () => void;
  export function postToHost(message: HostMessage, host?: Window): void;
  export function bindPane(surface: HTMLTextAreaElement, session: number, send?: (message: HostMessage) => void, onFocus?: (focused: boolean) => void): () => void;
}
