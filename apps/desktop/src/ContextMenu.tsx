import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  clampMenuPosition,
  contextMenuController,
  type ContextMenuController,
} from "./context-menu";

/**
 * Global custom context menu rendered above workspace panes/modals so native
 * browser navigation items (Back/Reload/View Source) stay suppressed while
 * context-appropriate actions are shown everywhere.
 */
export function ContextMenu({ controller = contextMenuController }: { controller?: ContextMenuController }) {
  const active = useSyncExternalStore(
    controller.subscribe,
    controller.getCurrent,
    controller.getCurrent,
  );
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!active) {
      setPos(null);
      return;
    }
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos(
      clampMenuPosition(
        active.x,
        active.y,
        rect.width,
        rect.height,
        window.innerWidth,
        window.innerHeight,
      ),
    );
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const activeId = active.id;

    // Focus the menu container so arrow keys / Escape work immediately.
    menuRef.current?.focus({ preventScroll: true });

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      controller.close(activeId);
    };

    // A queued scroll event from focusing or revealing a tab can arrive after
    // its menu opens. Close only when scrolling actually moves the anchor.
    const anchor = document.elementsFromPoint(active.x, active.y).find(el => !menuRef.current?.contains(el));
    const anchorBox = anchor?.getBoundingClientRect();
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      // A single-line input may reset its text scroll when the menu takes focus.
      // The input's position and the menu anchor stay put.
      if (target instanceof HTMLInputElement) return;
      if (target && menuRef.current?.contains(target)) return;
      if (anchor?.isConnected && anchorBox) {
        const box = anchor.getBoundingClientRect();
        if (box.top === anchorBox.top && box.left === anchorBox.left) return;
      }
      controller.close(activeId);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        controller.close(activeId);
        return;
      }
      if (!menuRef.current) return;
      const buttons = [...menuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')];
      if (buttons.length === 0) return;
      const curIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = curIdx < 0 ? 0 : (curIdx + 1) % buttons.length;
        buttons[next]?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prev = curIdx <= 0 ? buttons.length - 1 : curIdx - 1;
        buttons[prev]?.focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        buttons[0]?.focus();
      } else if (e.key === "End") {
        e.preventDefault();
        buttons[buttons.length - 1]?.focus();
      }
    };

    const onWindowBlurOrResize = () => controller.close(activeId);

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlurOrResize);
    window.addEventListener("resize", onWindowBlurOrResize);

    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlurOrResize);
      window.removeEventListener("resize", onWindowBlurOrResize);
    };
  }, [active, controller]);

  if (!active) return null;

  return (
    <div
      ref={menuRef}
      className="ctx-menu"
      role="menu"
      tabIndex={-1}
      style={{
        left: pos ? pos.left : active.x,
        top: pos ? pos.top : active.y,
        visibility: pos ? "visible" : "hidden",
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {active.items.map((item, idx) => {
        if (item.type === "separator") {
          return <div key={`sep-${idx}`} className="ctx-sep" role="separator" />;
        }
        return (
          <button
            key={item.id ?? `item-${idx}`}
            type="button"
            role="menuitem"
            className={`ctx-item${item.danger ? " danger" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              controller.close(active.id);
              void item.onSelect();
            }}
          >
            <span className="ctx-label">{item.label}</span>
            {item.shortcut && <span className="ctx-shortcut">{item.shortcut}</span>}
          </button>
        );
      })}
    </div>
  );
}
