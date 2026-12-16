// Read-only themes that ship with the app: a palette plus CSS that changes the
// shapes. Editing one copies it into a saved theme (see copyBundledTheme).
// Class names used here are app markup, so a rename in the UI needs a rename here.
import type { CustomThemeColors } from "./theme";

export interface BundledTheme {
  id: string;
  label: string;
  colors: CustomThemeColors;
  css: string;
}

// Action buttons only: list rows and cards are also <button>s and look broken
// when reshaped together with these.
export const ACTION_BUTTONS =
  ".send, .pill-send, .mini, .new-chat, .ap-actions button, .modal-actions button, .reply-btn, .react-btn, .gh-act-btn";

const PRIMARY_BUTTONS = ".send, .pill-send, .new-chat, .modal-actions .primary";

const POP_CSS = `/* まるくて、しっぽの付いた吹き出し */
.bubble { position: relative; border-radius: 22px; padding: 10px 16px; }
.agent-b { margin-left: 8px; border-bottom-left-radius: 0; }
.user-b { margin-right: 8px; border-bottom-right-radius: 0; }
.agent-b::before, .user-b::after { content: ""; position: absolute; bottom: 0; width: 9px; height: 13px; }
.agent-b::before { left: -8px; background: var(--agent-bubble); clip-path: polygon(100% 0, 100% 100%, 0 100%); }
.user-b::after { right: -8px; background: var(--user-bubble); clip-path: polygon(0 0, 100% 100%, 0 100%); }

/* ピル型のボタン */
${ACTION_BUTTONS} { border-radius: 999px; }
.send, .pill-send, .new-chat { transition: transform .15s ease, filter .15s ease; }
:is(.send, .pill-send, .new-chat):hover:not(:disabled) { transform: scale(1.03); }

.composer-box { border-width: 2px; border-radius: 28px; }
.tab, .thread, .left-search { border-radius: 999px; }
.modal, .approval-card, .changes-card { border-radius: 22px; }`;

const RETRO_CSS = `/* 等幅フォントと角ばった形 */
body { font-family: "Cascadia Mono", Consolas, "MS Gothic", monospace; }
.bubble, ${ACTION_BUTTONS}, .composer-box, .tab, .thread, .left-search, .head-select, .head-pill,
.sys-line, .modal, .approval-card, .changes-card, .md pre, .md code, .ap-detail, input, select, textarea { border-radius: 0; }

.bubble { border: 1px solid var(--line); }
.md pre, .ap-detail { background: var(--term-bg); border: 1px solid var(--line); }
.md pre code { color: var(--accent); }
.agent-b { border-left: 3px solid var(--accent); text-shadow: 0 0 4px color-mix(in srgb, var(--accent) 35%, transparent); }
.user-b { background: transparent; border: 1px dashed var(--accent); color: var(--text); }

${PRIMARY_BUTTONS} { background: var(--accent); color: var(--bg); }
.ap-actions button, .modal-actions button, .reply-btn, .react-btn { border: 1px solid var(--line); }
:is(.send, .pill-send, .new-chat):hover:not(:disabled) { filter: none; box-shadow: 0 0 10px var(--accent); }

.composer-box { border-style: dashed; }
.composer-box:focus-within { border-style: solid; box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 50%, transparent); }
.head-title::before { content: "> "; color: var(--accent); }`;

const BRUTAL_BUTTONS = ".send, .pill-send, .new-chat, .ap-actions button, .modal-actions button, .reply-btn";

const BRUTAL_CSS = `/* 太い枠線とずらした影 */
.bubble { border: 2px solid var(--line); border-radius: 4px; box-shadow: 4px 4px 0 var(--line); margin: 0 4px 4px 0; }

${BRUTAL_BUTTONS} { border: 2px solid var(--line); border-radius: 3px; box-shadow: 3px 3px 0 var(--line); }
:is(${BRUTAL_BUTTONS}):active:not(:disabled) { transform: translate(3px, 3px); box-shadow: none; }
${PRIMARY_BUTTONS} { background: var(--accent); color: #fff; }
.mini, .react-btn, .gh-act-btn { border-radius: 2px; }
.mini:hover { box-shadow: inset 0 0 0 2px var(--line); }

/* コードブロックも太い枠線とずらした影 */
.md pre, .ap-detail { background: var(--panel2); border: 2px solid var(--line); border-radius: 2px; box-shadow: 3px 3px 0 var(--line); }
.md pre { margin: 8px 3px 11px 0; }
.md :not(pre) > code { border: 1px solid var(--line); border-radius: 2px; }
.md pre code { border-radius: 0; }

.composer-box { border-width: 2px; border-radius: 4px; box-shadow: 5px 5px 0 var(--line); }
.composer-box:focus-within { border-color: var(--line); box-shadow: 5px 5px 0 var(--accent); }
.modal, .approval-card, .changes-card { border-width: 2px; border-radius: 4px; box-shadow: 6px 6px 0 var(--line); }
.tab, .thread, .left-search { border-radius: 3px; }
.tab.on, .thread.on { outline: none; box-shadow: inset 0 0 0 2px var(--line); }`;

const NEON_CSS = `/* グラデーションの枠と発光 */
body {
  background:
    radial-gradient(circle at 15% 0%, rgba(217, 70, 239, .18), transparent 45%),
    radial-gradient(circle at 90% 100%, rgba(34, 211, 238, .16), transparent 45%),
    var(--bg);
}
.bubble { border: 1px solid transparent; border-radius: 18px; }
.agent-b {
  border-bottom-left-radius: 4px;
  background:
    linear-gradient(var(--agent-bubble), var(--agent-bubble)) padding-box,
    linear-gradient(135deg, var(--accent), var(--accent2)) border-box;
  box-shadow: 0 0 14px color-mix(in srgb, var(--accent) 24%, transparent);
}
.user-b {
  border-bottom-right-radius: 4px;
  background: linear-gradient(135deg, #6d28d9, #be185d);
  color: #fff;
  box-shadow: 0 0 18px color-mix(in srgb, var(--accent2) 45%, transparent);
}

${ACTION_BUTTONS} { border-radius: 999px; }
${PRIMARY_BUTTONS} {
  background: linear-gradient(135deg, #0e7490, #a21caf);
  color: #fff;
  box-shadow: 0 0 12px color-mix(in srgb, var(--accent2) 60%, transparent);
}

.composer-box, .composer-box:focus-within {
  border-color: transparent;
  background:
    linear-gradient(var(--panel2), var(--panel2)) padding-box,
    linear-gradient(90deg, var(--accent), var(--accent2)) border-box;
}
.composer-box:focus-within { box-shadow: 0 0 20px color-mix(in srgb, var(--accent) 35%, transparent); }
.modal { box-shadow: 0 0 40px color-mix(in srgb, var(--accent2) 35%, transparent); }
.tab.on { box-shadow: inset 0 -2px 0 var(--accent); }`;

const NOTE_CSS = `/* 返答は吹き出しを外して、明朝体の文書のように表示 */
.bubble { border-radius: 3px; line-height: 1.85; }
.agent-b {
  background: transparent;
  border-radius: 0;
  border-left: 2px solid var(--accent);
  padding: 2px 0 2px 14px;
  font-family: "Yu Mincho", "Hiragino Mincho ProN", Georgia, serif;
  font-size: 1.04em;
}
.agent-b :is(code, pre) { font-family: Consolas, "Cascadia Mono", monospace; }
.user-b { border: 1px solid var(--line); }
.head-title { font-family: "Yu Mincho", "Hiragino Mincho ProN", Georgia, serif; }

${ACTION_BUTTONS} { border-radius: 4px; }
${PRIMARY_BUTTONS} { background: var(--accent); color: #fff; }
.composer-box, .modal, .approval-card, .changes-card, .tab, .thread, .left-search { border-radius: 4px; }`;

export const BUNDLED_THEMES: BundledTheme[] = [
  {
    id: "pop",
    label: "ポップ",
    colors: {
      bg: "#fff7fb", panel: "#ffffff", panel2: "#ffeef6", line: "#ffd3e6",
      text: "#3a2340", dim: "#8f6f97", accent: "#e83e85", accent2: "#8b5cf6",
      userBubble: "#e83e85", agentBubble: "#ffe6f2", danger: "#d92d3a", ok: "#1f8f60",
      termBg: "#fff5fa", termFg: "#3a2340",
    },
    css: POP_CSS,
  },
  {
    id: "retro",
    label: "レトロ端末",
    colors: {
      bg: "#050b05", panel: "#08110a", panel2: "#0c1a0f", line: "#1f5a2e",
      text: "#b6ffb0", dim: "#5fae68", accent: "#33ff66", accent2: "#22cc88",
      userBubble: "#0f3d1c", agentBubble: "#08110a", danger: "#ff5f56", ok: "#33ff66",
      termBg: "#020602", termFg: "#b6ffb0",
    },
    css: RETRO_CSS,
  },
  {
    id: "brutal",
    label: "ブルータル",
    colors: {
      bg: "#fdf6e3", panel: "#fffdf7", panel2: "#fff1c2", line: "#111111",
      text: "#111111", dim: "#4a4a4a", accent: "#2348d9", accent2: "#2348d9",
      userBubble: "#ffd60a", agentBubble: "#ffffff", danger: "#c81e36", ok: "#0b7a41",
      termBg: "#fffdf7", termFg: "#111111",
    },
    css: BRUTAL_CSS,
  },
  {
    id: "neon",
    label: "ネオン",
    colors: {
      bg: "#0a0618", panel: "#120c26", panel2: "#1a1236", line: "#34265e",
      text: "#efeaff", dim: "#a497d1", accent: "#22d3ee", accent2: "#d946ef",
      userBubble: "#6d28d9", agentBubble: "#17102f", danger: "#fb7185", ok: "#34d399",
      termBg: "#070411", termFg: "#efeaff",
    },
    css: NEON_CSS,
  },
  {
    id: "note",
    label: "ノート",
    colors: {
      bg: "#faf7f0", panel: "#f3eee2", panel2: "#ece5d4", line: "#d8cfb8",
      text: "#2b2a26", dim: "#716b57", accent: "#1f6f8b", accent2: "#1f6f8b",
      userBubble: "#e2ecf0", agentBubble: "#faf7f0", danger: "#b23b32", ok: "#35703f",
      termBg: "#f5f1e6", termFg: "#2b2a26",
    },
    css: NOTE_CSS,
  },
];
