import { useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  buildQuickOpenEntries, quickOpenShortcut, quickOpenText, searchMessages, searchQuickOpen,
  type QuickOpenSource, type QuickOpenTarget,
} from "./QuickOpenData";
import type { Msg } from "../types";
import "./QuickOpen.css";

interface QuickOpenProps extends QuickOpenSource {
  open: boolean;
  blocked?: boolean;
  messages: Msg[];
  onOpenChange: (open: boolean) => void;
  onSelect: (target: QuickOpenTarget) => void;
}

export function QuickOpen({ open, blocked, onOpenChange, ...props }: QuickOpenProps) {
  useEffect(() => {
    if (blocked && open) onOpenChange(false);
    const shortcut = (event: KeyboardEvent) => {
      if (blocked || !quickOpenShortcut(event)) return;
      if (!open && document.querySelector('dialog[open], [role="alertdialog"], [aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) onOpenChange(!open);
    };
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [blocked, open, onOpenChange]);
  return open && !blocked ? <QuickOpenDialog {...props} onClose={() => onOpenChange(false)} /> : null;
}

function QuickOpenDialog({ lang, chats, messages, projects, localAgentName, peers, remoteStates, canNewThread, onSelect, onClose }:
  QuickOpenSource & { messages: Msg[]; onSelect: QuickOpenProps["onSelect"]; onClose: () => void }) {
  const words = quickOpenText[lang];
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const entries = useMemo(
    () => buildQuickOpenEntries({ lang, chats, projects, localAgentName, peers, remoteStates, canNewThread }),
    [lang, chats, projects, localAgentName, peers, remoteStates, canNewThread],
  );
  const named = useMemo(() => searchQuickOpen(entries, query), [entries, query]);
  const messageQuery = useDeferredValue(query);
  const posts = useMemo(
    () => searchMessages(messages, chats, messageQuery, lang, localAgentName),
    [messages, chats, messageQuery, lang, localAgentName],
  );
  const matches = useMemo(() => [...named, ...posts], [named, posts]);
  const activeIndex = selectedKey === null ? 0 : Math.max(0, matches.findIndex((entry) => entry.key === selectedKey));
  const active = matches[activeIndex];
  const activeId = active ? `${id}-result-${activeIndex}` : undefined;

  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    input.current?.focus();
    return () => { node.close(); };
  }, []);
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, active?.key]);

  function choose(target: QuickOpenTarget) {
    // Restore the previous focus before the command opens its own modal.
    dialog.current?.close();
    onClose();
    onSelect(target);
  }

  return (
    <dialog className="quick-open" ref={dialog} aria-modal="true" aria-labelledby={`${id}-title`}
      onCancel={(event) => { event.preventDefault(); if (!composing.current) onClose(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose();
      }}>
      <header className="quick-open-header">
        <h2 id={`${id}-title`}>{words.title}</h2>
        <button type="button" aria-label={words.close} onClick={onClose}>Esc</button>
      </header>
      <input ref={input} className="quick-open-input" type="text" role="combobox" autoComplete="off" spellCheck={false}
        aria-label={words.search} placeholder={words.search} aria-autocomplete="list" aria-expanded="true"
        aria-controls={`${id}-results`} aria-activedescendant={activeId} value={query}
        onChange={(event) => { setQuery(event.target.value); setSelectedKey(null); }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={(event) => {
          if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
            event.stopPropagation();
            return;
          }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (matches.length) {
              const delta = event.key === "ArrowDown" ? 1 : -1;
              setSelectedKey(matches[(activeIndex + delta + matches.length) % matches.length].key);
            }
          } else if (event.key === "Enter") {
            event.preventDefault();
            if (active && !event.repeat) choose(active.target);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }} />
      <ul id={`${id}-results`} className="quick-open-results" role="listbox" aria-label={words.results}>
        {matches.map((entry, index) => (
          <li key={entry.key} id={`${id}-result-${index}`} role="option" aria-selected={index === activeIndex}
            onMouseDown={(event) => event.preventDefault()} onClick={() => choose(entry.target)}>
            <div className="quick-open-item">
              <span className="quick-open-name">{entry.title}</span>
              {entry.detail && <span className="quick-open-detail">{entry.detail}</span>}
            </div>
            <span className="quick-open-category">{entry.category}</span>
          </li>
        ))}
      </ul>
      {!matches.length && <div className="quick-open-empty" role="status">{words.empty}</div>}
      <footer className="quick-open-footer" aria-hidden="true">
        <span><kbd>↑</kbd> <kbd>↓</kbd> {words.move}</span><span><kbd>Enter</kbd> {words.open}</span>
      </footer>
    </dialog>
  );
}
