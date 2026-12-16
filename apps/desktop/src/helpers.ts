import { pullRef } from "./forge";
import type React from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  type ChatLinkTarget,
  classifyChatLink,
  normalizeExternalHttpUrl,
} from "@aurqis2/ui/chat-links";
import { t, currentLang } from "./i18n";
import { mentionTokens } from "./mentions";
import { showToast } from "./toast";
import { copyImageToClipboard, copyTextToClipboard } from "./clipboard";
import { type ContextMenuItem } from "./context-menu";
import { countPendingForChat } from "./chat-cleanup";
import { browserTabIdOf, supportsBrowserPane } from "./right-tabs";
import type {
  AdapterInfo,
  AgentInstance,
  AvatarFrame,
  BrowserTabState,
  ChatThread,
  DecisionCredState,
  DecisionManifest,
  Msg,
  RightTabKind,
  UiState,
  UpdaterSnapshot,
} from "./types";

export function formatUpdaterBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
export function formatUpdaterReleaseDate(raw: string): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString(currentLang() === "en" ? "en-US" : "ja-JP");
}
export function updaterStatusLabel(s: UpdaterSnapshot): string {
  switch (s.status) {
    case "idle": return t("待機中");
    case "checking": return t("確認中…");
    case "up-to-date": return t("最新です");
    case "available": return s.availableVersion ? `${t("更新あり")}: v${s.availableVersion}` : t("更新あり");
    case "downloading": return t("ダウンロード中…");
    case "installing": return t("インストール中…");
    case "unconfigured": return t("未設定");
    case "error": return t("エラー");
  }
}

export function normalizeDescribe<T extends { models?: unknown; capabilities?: Record<string, unknown> }>(d: T): T {
  const caps = (d.capabilities ?? {}) as Record<string, unknown>;
  if (!d.models && Array.isArray(caps.models)) {
    const { models: _drop, ...restCaps } = caps;
    return { ...d, models: caps.models, capabilities: restCaps } as T;
  }
  return d;
}

export function adapterIdOf(ui: { agents?: AgentInstance[] }, id: string): string {
  return ui.agents?.find((a) => a.id === id)?.adapterId ?? id;
}
export function instanceNameOf(ui: { agents?: AgentInstance[]; agentNames?: Record<string, string> }, id: string): string | undefined {
  return ui.agents?.find((a) => a.id === id)?.name ?? ui.agentNames?.[id];
}
// The effective agent list shown everywhere agents are picked or
// listed: each adapter's default instance, then its added ones.
export function effectiveAgents(ui: { agents?: AgentInstance[]; agentNames?: Record<string, string>; agentRemoved?: string[] }, adapters: AdapterInfo[]): AdapterInfo[] {
  const out: AdapterInfo[] = [];
  for (const a of adapters) {
    if (!ui.agentRemoved?.includes(a.id)) {
      out.push({ id: a.id, name: ui.agentNames?.[a.id] ?? a.name });
    }
    for (const inst of ui.agents ?? []) {
      if (inst.adapterId === a.id) out.push({ id: inst.id, name: inst.name ?? a.name });
    }
  }
  return out;
}

export function openExternalUrl(url: string) {
  const normalized = normalizeExternalHttpUrl(url);
  if (!normalized) {
    showToast(t("この URL は開けません"), "error");
    return;
  }
  void invoke("open_url", { url: normalized }).catch((err) => {
    showToast(`${t("リンクを開けませんでした：")}${String(err)}`, "error");
  });
}

interface ChatLinkOptions {
  baseDir?: string;
  remoteMode?: boolean;
  openBrowserUrl?: (url: string) => void;
}

export function openChatLinkTarget(target: ChatLinkTarget, opts?: ChatLinkOptions) {
  switch (target.kind) {
    case "empty":
    case "anchor":
      return;
    case "external":
      (opts?.openBrowserUrl ?? openExternalUrl)(target.url);
      return;
    case "mailto":
      void invoke("open_mailto", { url: target.url }).catch((err) => {
        showToast(`${t("メールリンクを開けませんでした：")}${String(err)}`, "error");
      });
      return;
    case "local":
      if (opts?.remoteMode) {
        showToast(t("リモートスレッド内のローカルファイルリンクはこの端末では開けません"), "error");
        return;
      }
      openLocalPathWithToast(target.path, opts?.baseDir);
      return;
    case "unsupported":
      showToast(t("この形式のリンクには対応していません"), "error");
      return;
  }
}

export function openFolderWithToast(path: string) {
  void invoke("open_folder", { path }).catch((err) => {
    showToast(`${t("フォルダを開けませんでした：")}${String(err)}`, "error");
  });
}

export function openLocalPathWithToast(path: string, baseDir?: string, reveal = false) {
  void invoke<{ path: string; mode: string }>("open_local_path", {
    path,
    baseDir: baseDir ?? null,
    ...(reveal ? { reveal: true } : {}),
  })
    .then((res) => {
      if (!reveal && res?.mode === "revealed") {
        showToast(t("安全のため実行可能ファイルはフォルダ内で表示しました"), "info");
      }
    })
    .catch((err) => {
      showToast(`${t("ファイルを開けませんでした：")}${String(err)}`, "error");
    });
}

export function copyTextWithToast(text: string, successLabel?: string) {
  void copyTextToClipboard(text).then((res) => {
    if (res === "copied") showToast(successLabel ?? t("コピーしました"), "info", 1800);
    else if (res === "unavailable") showToast(t("クリップボードを利用できません"), "error");
    else if (res === "failed") showToast(t("コピーできませんでした"), "error");
  });
}

export function copyImageWithToast(src: string) {
  void copyImageToClipboard(src).then((res) => {
    if (res === "copied") showToast(t("画像をコピーしました"), "info", 1800);
    else if (res === "unavailable") showToast(t("クリップボードへの画像コピーを利用できません"), "error");
    else if (res === "failed") showToast(t("画像をコピーできませんでした"), "error");
  });
}

export function buildLinkContextMenuItems(
  rawHref: string,
  opts?: ChatLinkOptions,
): ContextMenuItem[] {
  const target = classifyChatLink(rawHref);
  switch (target.kind) {
    case "external":
      return [
        ...(supportsBrowserPane && opts?.openBrowserUrl ? [{
          id: "link-open-internal", label: t("内蔵ブラウザで開く（新しいタブ）"),
          onSelect: () => opts.openBrowserUrl!(target.url),
        }] : []),
        {
          id: "link-open-browser",
          label: t("既定ブラウザで開く"),
          onSelect: () => openExternalUrl(target.url),
        },
        {
          id: "link-copy-url",
          label: t("URL をコピー"),
          onSelect: () => copyTextWithToast(target.url, t("URL をコピーしました")),
        },
      ];
    case "mailto":
      return [
        {
          id: "link-open-mail",
          label: t("メールアプリで開く"),
          onSelect: () => openChatLinkTarget(target, opts),
        },
        {
          id: "link-copy-mail",
          label: t("メールアドレスをコピー"),
          onSelect: () =>
            copyTextWithToast(target.url.replace(/^mailto:/i, ""), t("メールアドレスをコピーしました")),
        },
      ];
    case "local":
      return [
        ...(!opts?.remoteMode
          ? [
              {
                id: "link-open-file",
                label: t("ファイルを開く"),
                onSelect: () => openChatLinkTarget(target, opts),
              },
              {
                id: "link-reveal-file",
                label: t("フォルダ内で表示"),
                onSelect: () => openLocalPathWithToast(target.path, opts?.baseDir, true),
              },
            ]
          : []),
        {
          id: "link-copy-path",
          label: t("パスをコピー"),
          onSelect: () => copyTextWithToast(target.path, t("パスをコピーしました")),
        },
      ];
    case "anchor":
    case "unsupported": {
      const trimmed = rawHref.trim();
      return trimmed
        ? [
            {
              id: "link-copy-raw",
              label: t("リンクをコピー"),
              onSelect: () => copyTextWithToast(trimmed, t("リンクをコピーしました")),
            },
          ]
        : [];
    }
    case "empty":
      return [];
  }
}
export function inferRepoFolderName(raw: string): string {
  const s = raw.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!s) return "";
  const part = s.split(/[/:]/).filter(Boolean).pop() ?? "";
  return part.replace(/[^A-Za-z0-9._-]/g, "");
}
export function prNumberFromUrl(url: string): string {
  const m = url.match(/\/(pull|merge_requests)\/(\d+)/);
  return m ? pullRef(Number(m[2]), m[1] !== "pull") : "";
}

export {
  DEFAULT_RIGHT_TABS, ALL_RIGHT_TABS, DEFAULT_BROWSER_URL, supportsBrowserPane, isBrowserRightTab, browserTabIdOf,
  makeBrowserRightTab, normalizeRightTab, sanitizeRightTabs, resolveActiveRightTab,
} from "./right-tabs";

export function rightTabLabel(kind: RightTabKind, browserTabs?: Record<string, BrowserTabState>, ui?: Pick<UiState, "fileTabs" | "appTabs">): string {
  const id = browserTabIdOf(kind);
  if (id !== null) {
    const tab = browserTabs?.[id];
    if (tab?.title) return tab.title;
    const url = tab?.url;
    if (url) {
      try { return new URL(url).host || t("ブラウザ"); } catch { /* Fall back for invalid stored addresses. */ }
    }
    return t("ブラウザ");
  }
  if (kind === "newtab" || kind.startsWith("newtab:")) return t("新しいタブ");
  if (kind.startsWith("file:")) return ui?.fileTabs?.[kind.slice(5)]?.path.split("/").pop() || t("ファイル");
  if (kind.startsWith("app:")) return ui?.appTabs?.[kind.slice(4)]?.title || "MCP App";
  if (kind === "project-files") return t("ファイル");
  if (kind === "artifacts") return t("成果物");
  if (kind === "info") return t("会話の概要");
  if (kind === "tasks") return t("タスク");
  if (kind === "diff") return t("差分");
  if (kind === "usage") return t("使用量");
  if (kind === "github") return "GitHub";
  if (kind === "issues") return t("課題（Linear / Jira）");
  if (kind === "activity") return t("アクティビティ");
  return t("情報");
}


export const IDENTITY_FRAME: AvatarFrame = { scale: 1, x: 0, y: 0 };
export const frameTransform = (f?: AvatarFrame): string | undefined =>
  f && (f.scale !== 1 || f.x !== 0 || f.y !== 0) ? `translate(${f.x}%, ${f.y}%) scale(${f.scale})` : undefined;

// Avatar framing geometry (whole-image model): the stored image
// is never cropped; it keeps its natural aspect and is scaled so
// it covers the square box at frame.scale = 1. frame.x/y pan the
// image across its WHOLE area — percentages of the rendered
// image's own size — so any part of a non-square image (a face
// near the top of a portrait, say) can be brought into the icon
// from the adjustment editor. frameDims returns the rendered
// size as percentages of the box.
export function frameDims(f: AvatarFrame, natW: number, natH: number): { w: number; h: number } {
  const aspect = natW / natH;
  return aspect >= 1
    ? { w: 100 * f.scale * aspect, h: 100 * f.scale }
    : { w: 100 * f.scale, h: (100 * f.scale) / aspect };
}
export function frameImgStyle(f: AvatarFrame | undefined, natW: number, natH: number): React.CSSProperties {
  const dims = frameDims(f ?? IDENTITY_FRAME, natW, natH);
  return {
    position: "absolute", left: "50%", top: "50%",
    width: `${dims.w}%`, height: `${dims.h}%`, maxWidth: "none",
    transform: `translate(-50%, -50%) translate(${f?.x ?? 0}%, ${f?.y ?? 0}%)`,
  };
}
// How far an image may be panned (percent of its own size) before
// an edge of the box would show through.
export function framePanLimit(f: AvatarFrame, natW: number, natH: number): { mx: number; my: number } {
  const dims = frameDims(f, natW, natH);
  return {
    mx: Math.max(0, (dims.w - 100) / (2 * dims.w)) * 100,
    my: Math.max(0, (dims.h - 100) / (2 * dims.h)) * 100,
  };
}

export function pendingLabel(m: Msg): string {
  const isEn = currentLang() === "en";
  if (m.kind === "approval") return isEn ? `Approval: ${m.text}` : `承認：${m.text}`;
  if (m.kind === "changes") {
    const n = m.changes?.files.length ?? 0;
    return isEn ? `Review changes (${n} ${n === 1 ? "file" : "files"})` : `変更の確認（${n}ファイル）`;
  }
  return t("方針の承認");
}
export function pendingCount(ui: UiState, chatId: string): number {
  return countPendingForChat(ui.chats, ui.messages, chatId);
}
export const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

export function isDecisionUsable(manifest: DecisionManifest | null, credState: DecisionCredState | null): boolean {
  if (!manifest || !credState) return false;
  const setKeys = new Set(credState.adapters[manifest.id]?.setKeys ?? []);
  const required = new Set<string>(["apiKey"]);
  for (const m of manifest.transport.url.matchAll(/\{([^}]+)\}/g)) {
    if (m[1]) required.add(m[1]);
  }
  for (const k of required) {
    if (!setKeys.has(k)) return false;
  }
  return true;
}

export const DEFAULT_MOBILE_WEB_URL = "https://remote.aurqis.dev";
export const MOBILE_WEB_URL =
  (import.meta.env.VITE_MOBILE_WEB_URL as string | undefined)?.trim() ||
  DEFAULT_MOBILE_WEB_URL;

export const STORE_KEY = "aurqis2-ui-v3";
export const LEGACY_KEY = "aurqis2-ui-v2";

export const HOME_WS = "home";
export const DASHBOARD_TAB = "__dashboard__";
export const IS_WINDOWS = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
export const wsOfChat = (c: ChatThread): string => c.projectId ?? HOME_WS;

export const USER_AVATAR_ID = "user-account";
export const AGENT_COLORS: Record<string, string> = { "claude-code": "#d97757", codex: "#10a37f", muse: "#6c6ce5" };
export const AGENT_FALLBACK_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", muse: "muse" };
export const ALIASES: Record<string, string> = { claude: "claude-code", "claude-code": "claude-code", codex: "codex", muse: "muse", dot: "chatgpt-dot", "chatgpt-dot": "chatgpt-dot" };
export function parseMentions(text: string, adapters: AdapterInfo[]): string[] {
  const found = new Set<string>();
  for (const token of mentionTokens(text)) {
    // An adapter's own ID always resolves; the alias table only adds
    // shorthand names on top.
    const direct = adapters.find((a) => a.id.toLowerCase() === token);
    if (direct) { found.add(direct.id); continue; }
    const id = ALIASES[token];
    if (id && adapters.some((a) => a.id === id)) found.add(id);
  }
  return [...found];
}
export const busyKey = (chatId: string, agentId: string) => `${chatId}:${agentId}`;

export function uid(prefix: string): string { return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }
export function nowTime(ts: number): string { const d = new Date(ts); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }

const systemLang = (): "ja" | "en" =>
  typeof navigator !== "undefined" && !navigator.language?.toLowerCase().startsWith("ja") ? "en" : "ja";

export function defaultState(): UiState {
  return {
    projects: [],
    chats: [], messages: [], activeChatId: null, theme: "dark",
    leftOpen: true, rightOpen: true, termOpen: true, leftW: 264, rightW: 340, termH: 170,
    activeWorkspace: HOME_WS, openTabs: {}, activeTabByWs: {},
    // A new install follows the OS; a saved state without `lang` keeps the original Japanese default.
    lang: systemLang(),
  };
}

// Item 106: per-chat message retention. The old global
// slice(-800) let two busy threads evict every other chat's
// history from the app (the item 18 leftover). Keep the newest
// messages PER CHAT; activity rows (which can otherwise dominate
// a busy thread's retained messages) get their own smaller

export const userDisplayName = (u: { userName?: string }): string => (u.userName ?? "").trim() || t("ユーザー");
// Stable sender marker for the app user in everything sent to agents or
// recorded (transcripts, digests, guidance). The display name is UI-only,
// so renaming never changes how the user's posts are attributed.
export const USER_MARKER = "[[user]]";

export const attachmentUrlCache = new Map<string, string>();
export const phoneUrlCache = new Map<string, string>();

export const CAP_LABELS: Record<string, string> = {
  canEdit: "編集", canPlan: "計画", canInterrupt: "割込", canResume: "再開", canStream: "ストリーム", soul: "人格",
};
