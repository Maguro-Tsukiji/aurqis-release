export type AppShortcut =
  | { kind: "newThread" | "toggleLeft" | "toggleTerminal" | "settings" | "help" | "nextThread" | "previousThread" }
  | { kind: "thread"; index: number };

type Keys = Pick<KeyboardEvent, "key" | "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "isComposing" | "keyCode">;

// App-wide shortcuts. The right pane keeps its own set in right-shortcuts.ts.
export function appShortcut(event: Keys, mac: boolean): AppShortcut | null {
  if (event.isComposing || event.keyCode === 229 || event.altKey) return null;
  if (event.ctrlKey && !event.metaKey && !event.shiftKey) {
    if (event.key === "PageDown") return { kind: "nextThread" };
    if (event.key === "PageUp") return { kind: "previousThread" };
  }
  if (mac ? (!event.metaKey || event.ctrlKey) : (!event.ctrlKey || event.metaKey)) return null;
  // "?" needs Shift on some layouts, so the slash key is accepted with or without it.
  if (event.key === "/" || event.key === "?") return { kind: "help" };
  // Plain Ctrl+J is a newline in shells, so the Shift form also works while the terminal has focus.
  if (event.key.toLowerCase() === "j") return { kind: "toggleTerminal" };
  if (event.shiftKey) return null;
  if (/^[1-9]$/.test(event.key)) return { kind: "thread", index: Number(event.key) };
  switch (event.key.toLowerCase()) {
    case "n": return { kind: "newThread" };
    case "b": return { kind: "toggleLeft" };
    case ",": return { kind: "settings" };
    default: return null;
  }
}

// Picks the thread tab a shortcut lands on. 9 is always the last tab, as in browsers.
export function threadTabFor(action: AppShortcut, tabs: readonly string[], active: string | null): string | null {
  if (tabs.length === 0) return null;
  if (action.kind === "thread") return (action.index === 9 ? tabs.at(-1) : tabs[action.index - 1]) ?? null;
  if (action.kind !== "nextThread" && action.kind !== "previousThread") return null;
  const at = active === null ? -1 : tabs.indexOf(active);
  if (at < 0) return action.kind === "nextThread" ? tabs[0] : tabs[tabs.length - 1];
  return tabs[(at + (action.kind === "nextThread" ? 1 : -1) + tabs.length) % tabs.length];
}

// Shown in Settings. Labels are i18n keys.
export function shortcutList(mac: boolean): { title: string; items: { keys: string; label: string }[] }[] {
  const mod = mac ? "⌘" : "Ctrl+";
  const shift = mac ? "⇧⌘" : "Ctrl+Shift+";
  const ctrl = mac ? "⌃" : "Ctrl+";
  return [
    { title: "全体", items: [
      { keys: `${mod}K`, label: "検索とコマンド" },
      { keys: `${mod}N`, label: "新しいスレッドを作成" },
      { keys: `${mod},`, label: "設定を開く" },
      { keys: `${mod}/`, label: "ショートカット一覧を表示" },
      { keys: `${mod}B`, label: "左ペインの表示切り替え" },
      { keys: mac ? `${mod}J` : "Ctrl+J / Ctrl+Shift+J", label: "ターミナルの表示切り替え" },
    ] },
    { title: "スレッドのタブ", items: [
      { keys: `${mod}1 – ${mod}8`, label: "左から順にタブへ移動" },
      { keys: `${mod}9`, label: "最後のタブへ移動" },
      { keys: `${ctrl}PageDown`, label: "次のタブ" },
      { keys: `${ctrl}PageUp`, label: "前のタブ" },
    ] },
    { title: "右ペイン", items: [
      { keys: `${shift}B`, label: "右ペインの表示切り替え" },
      { keys: `${mod}T`, label: "新しいタブを開く" },
      { keys: `${mod}W`, label: "タブを閉じる" },
      { keys: `${shift}T`, label: "閉じたタブを開き直す" },
      { keys: `${mod}P`, label: "プロジェクトのファイルを開く" },
      { keys: `${ctrl}Tab`, label: "次のタブ" },
      { keys: mac ? "⌃⇧Tab" : "Ctrl+Shift+Tab", label: "前のタブ" },
      { keys: `${shift}M`, label: "右ペインを広げる・戻す" },
    ] },
    { title: "その他", items: [
      { keys: "Esc", label: "ダイアログを閉じる" },
      { keys: mac ? "⌥⇧⌘U" : "Ctrl+Alt+Shift+U", label: "カスタム CSS の有効・無効" },
    ] },
  ];
}
