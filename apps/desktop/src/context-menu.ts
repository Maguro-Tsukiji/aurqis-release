export type ContextMenuItem =
  | { type: "separator" }
  | {
      type?: "action";
      id?: string;
      label: string;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void | Promise<void>;
    };

export interface ContextMenuState {
  id: number;
  x: number;
  y: number;
  items: ContextMenuItem[];
}

export interface ContextMenuController {
  subscribe: (listener: () => void) => () => void;
  getCurrent: () => ContextMenuState | null;
  open: (x: number, y: number, items: ContextMenuItem[]) => number | null;
  close: (expectedId?: number) => void;
}

const TEXT_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "url",
  "email",
  "password",
  "tel",
  "number",
]);

/**
 * Normalize menu items by dropping leading, trailing, and consecutive
 * separators; returns empty if no actionable item exists.
 */
export function normalizeContextMenuItems(items: ContextMenuItem[]): ContextMenuItem[] {
  const out: ContextMenuItem[] = [];
  let sawAction = false;
  for (const item of items) {
    if (item.type === "separator") {
      if (out.length === 0 || out[out.length - 1]?.type === "separator") continue;
      out.push(item);
    } else {
      sawAction = true;
      out.push(item);
    }
  }
  while (out.length > 0 && out[out.length - 1]?.type === "separator") {
    out.pop();
  }
  return sawAction ? out : [];
}

/**
 * Clamp a popup menu's coordinates within the viewport, flipping above/left of
 * the cursor when overflowing the bottom or right edge.
 */
export function clampMenuPosition(
  x: number,
  y: number,
  menuW: number,
  menuH: number,
  viewW: number,
  viewH: number,
  margin = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewW - menuW - margin);
  const maxTop = Math.max(margin, viewH - menuH - margin);
  const left =
    x + menuW + margin <= viewW
      ? Math.max(margin, Math.min(maxLeft, x))
      : Math.max(margin, Math.min(maxLeft, x - menuW));
  const top =
    y + menuH + margin <= viewH
      ? Math.max(margin, Math.min(maxTop, y))
      : Math.max(margin, Math.min(maxTop, y - menuH));
  return { left: Math.round(left), top: Math.round(top) };
}

/**
 * Detect whether a DOM event target is a native text input where the OS/WebView
 * edit context menu (cut/copy/paste/IME reconvert) should remain available.
 * Excludes xterm.js's hidden input textarea.
 */
export function isEditableTextTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    type?: string;
    classList?: { contains?: (cls: string) => boolean };
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  if (el.classList?.contains?.("xterm-helper-textarea")) return false;
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const t = (el.type ?? "text").toLowerCase();
    return TEXT_INPUT_TYPES.has(t);
  }
  if (el.isContentEditable) return true;
  if (typeof el.closest === "function" && el.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
}

export function createContextMenuController(): ContextMenuController {
  let current: ContextMenuState | null = null;
  let nextId = 1;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const close = (expectedId?: number) => {
    if (!current) return;
    if (expectedId !== undefined && current.id !== expectedId) return;
    current = null;
    emit();
  };

  const open = (x: number, y: number, items: ContextMenuItem[]): number | null => {
    const normalized = normalizeContextMenuItems(items);
    if (normalized.length === 0) {
      close();
      return null;
    }
    const id = nextId++;
    current = { id, x, y, items: normalized };
    emit();
    return id;
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getCurrent: () => current,
    open,
    close,
  };
}

export const contextMenuController = createContextMenuController();

export function openContextMenu(x: number, y: number, items: ContextMenuItem[]): number | null {
  return contextMenuController.open(x, y, items);
}

export function closeContextMenu(): void {
  contextMenuController.close();
}
