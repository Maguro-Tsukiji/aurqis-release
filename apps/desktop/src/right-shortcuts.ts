export type RightShortcut = "new" | "close" | "reopen" | "next" | "previous" | "expand" | "toggle" | "files";

export function rightShortcut(event: Pick<KeyboardEvent, "key" | "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "isComposing" | "keyCode">, mac: boolean): RightShortcut | null {
  if (event.isComposing || event.keyCode === 229 || event.altKey) return null;
  if (event.key === "Tab" && event.ctrlKey && !event.metaKey) return event.shiftKey ? "previous" : "next";
  if (mac ? (!event.metaKey || event.ctrlKey) : (!event.ctrlKey || event.metaKey)) return null;
  switch (event.key.toLowerCase()) {
    case "t": return event.shiftKey ? "reopen" : "new";
    case "w": return event.shiftKey ? null : "close";
    case "p": return event.shiftKey ? null : "files";
    case "m": return event.shiftKey ? "expand" : null;
    case "b": return event.shiftKey ? "toggle" : null;
    default: return null;
  }
}
