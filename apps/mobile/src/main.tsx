import { tr, trf, dateLocale, currentLang, readLangPref, saveLangPref, type LangPref } from "./i18n";
import {
  Fragment,
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createRoot } from "react-dom/client";
import { Marked, Renderer, Tokenizer } from "marked";
import DOMPurify from "dompurify";
import {
  ALLOWED_CHAT_URI_REGEXP,
  classifyChatLink,
  createChatMarkedExtension,
  sanitizeMarkdownImageSyntax,
  splitTextWithHttpUrls,
} from "@aurqis2/ui/chat-links";
import "./style.css";

const QrScannerModal = lazy(() => import("./QrScanner").then((m) => ({ default: m.QrScannerModal })));
import {
  MultiHostManager,
  dismissLegacyRelayNotice,
  extractHashPairPrefill,
  formatOsLabel,
  hasLegacyRelayCreds,
  hostStatusLabel,
  mixedContentWarningMessage,
  parsePairInput,
  type HashPairPrefill,
  type HostConnStatus,
  type HostRuntime,
  type HostSelection,
  type PeerAgent,
  type PeerAvatarFrame,
  type PeerChat,
  type PeerMsg,
  type PeerProject,
  type PeerThreadRun,
  type SavedHost,
} from "./hosts";
import { disablePush, enablePush, pushBlocker, readPushPrefs, rotatePush, startPushSync, takeOpenRequest, updatePush, type OpenRequest } from "./push";

/* ================= status & helpers ================= */

const STATUS_LABELS: Record<string, string> = {
  busy: "進行中",
  pending: "承認待ち",
  error: "エラー",
  done: "完了",
  new: "未開始",
};

function statusOf(c: PeerChat): { k: string; label: string } | null {
  const k = c.status?.k ?? (c.pending > 0 ? "pending" : c.busyAgents?.length ? "busy" : undefined);
  if (!k || !STATUS_LABELS[k]) return null;
  return { k, label: tr(STATUS_LABELS[k]) };
}

function StatusChip({ chat, list }: { chat: PeerChat; list?: boolean }) {
  const st = statusOf(chat);
  if (!st) return null;
  if (list && (st.k === "done" || st.k === "new")) return null;
  return <span className={`st-chip st-${st.k}`}>{st.label}</span>;
}

function hostDotClass(status: HostConnStatus): string {
  if (status === "online") return "on";
  if (status === "connecting") return "connecting";
  if (status === "kicked" || status === "auth-error") return "err";
  return "off";
}

function defaultDeviceName(): string {
  if (typeof navigator === "undefined") return tr("スマホ");
  if (/iPhone/i.test(navigator.userAgent)) return "iPhone";
  if (/iPad/i.test(navigator.userAgent)) return "iPad";
  if (/Android/i.test(navigator.userAgent)) return "Android";
  return tr("スマホ");
}

function hostSummaryLine(rt?: HostRuntime): string {
  if (!rt?.summary) return "";
  const chCount = rt.summary.chats.filter((c) => !c.archived && !c.dmAgent).length;
  const agCount = rt.summary.agents.filter((a) => !a.off).length;
  return trf("エージェント {n} ・ スレッド {n2}", { n: agCount, n2: chCount });
}

function chatLastPreview(
  chat: PeerChat,
  rt: HostRuntime | undefined,
  agentName: (id: string) => string,
): { text: string; ts: number } {
  const loaded = (rt?.messagesByChat[chat.id] ?? []).filter((m) => m.kind !== "activity");
  if (loaded.length > 0) {
    const last = loaded[loaded.length - 1];
    const prefix = last.agentId ? `${agentName(last.agentId)}: ` : "";
    const body = last.text.trim() || (last.attachments?.length ? tr("🖼 画像を添付") : "");
    return { text: `${prefix}${body}`.slice(0, 80), ts: last.ts };
  }
  if (chat.lastMessage) {
    const prefix = chat.lastMessage.agentId ? `${agentName(chat.lastMessage.agentId)}: ` : "";
    return { text: `${prefix}${chat.lastMessage.text}`.slice(0, 80), ts: chat.lastMessage.ts };
  }
  return { text: "", ts: chat.createdAt ?? 0 };
}

/* ================= agent display ================= */

const AGENT_STYLE: Record<string, { short: string; color: string }> = {
  muse: { short: "M", color: "#6c6ce5" },
  "claude-code": { short: "C", color: "#c96f4a" },
  codex: { short: "X", color: "#4a7dc9" },
  "chatgpt-dot": { short: "D", color: "#57b8a2" },
  dot: { short: "D", color: "#57b8a2" },
};
const FALLBACK_COLORS = ["#8a6ce5", "#4ac9a7", "#c94a7d", "#7dc94a", "#c9a44a"];

function agentStyle(id: string): { short: string; color: string } {
  const known = AGENT_STYLE[id];
  if (known) return known;
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return { short: (id[0] ?? "?").toUpperCase(), color: FALLBACK_COLORS[Math.abs(h) % FALLBACK_COLORS.length] };
}

/* Agent icons: a per-agent override picked on this device wins and is
   kept in localStorage (downscaled), followed by avatars synced per host,
   falling back to colored initials. Overrides stay on this device. */
const BUNDLED_AVATARS: Record<string, string> = {};
const AVATAR_KEY = "aurqis2-mobile-avatars";
let avatarOverrides: Record<string, string> = (() => {
  try { return JSON.parse(localStorage.getItem(AVATAR_KEY) ?? "{}") as Record<string, string>; }
  catch { return {}; }
})();
const avatarListeners = new Set<() => void>();

function setAvatarOverride(id: string, url: string | null) {
  const next = { ...avatarOverrides };
  if (url) next[id] = url;
  else delete next[id];
  avatarOverrides = next;
  try { localStorage.setItem(AVATAR_KEY, JSON.stringify(next)); } catch { /* storage full */ }
  avatarListeners.forEach((f) => f());
}

function useAvatarOverrides(): Record<string, string> {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    avatarListeners.add(force);
    return () => { avatarListeners.delete(force); };
  }, []);
  return avatarOverrides;
}

async function applyAvatarFile(id: string, file: File) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const scale = Math.min(1, 256 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext("2d")?.drawImage(img, 0, 0, canvas.width, canvas.height);
    setAvatarOverride(id, canvas.toDataURL("image/jpeg", 0.85));
  } catch { /* unreadable image */ }
  finally { URL.revokeObjectURL(url); }
}

/* Agent icon size on this device（小/標準/大）. */
const ICON_SIZE_KEY = "aurqis2-mobile-icon-size";
const ICON_SIZES = { s: 28, m: 34, l: 42 } as const;
type IconSizeName = keyof typeof ICON_SIZES;
let iconSizeName: IconSizeName = (() => {
  const v = localStorage.getItem(ICON_SIZE_KEY);
  return v === "s" || v === "l" ? v : "m";
})();
const iconSizeListeners = new Set<() => void>();

function setIconSizeName(n: IconSizeName) {
  iconSizeName = n;
  try { localStorage.setItem(ICON_SIZE_KEY, n); } catch { /* keep in-memory */ }
  iconSizeListeners.forEach((f) => f());
}

function useIconSize(): { name: IconSizeName; px: number } {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    iconSizeListeners.add(force);
    return () => { iconSizeListeners.delete(force); };
  }, []);
  return { name: iconSizeName, px: ICON_SIZES[iconSizeName] };
}

/* Framed icons use the desktop's whole-image geometry: the image
   keeps its natural aspect, is sized to cover the square box at
   frame.scale = 1, and frame.x/y pan by percentages of the rendered image. */
function frameDimsMobile(f: PeerAvatarFrame, natW: number, natH: number): { w: number; h: number } {
  const aspect = natW / natH;
  return aspect >= 1
    ? { w: 100 * f.scale * aspect, h: 100 * f.scale }
    : { w: 100 * f.scale, h: (100 * f.scale) / aspect };
}

function FramedAvatar({ src, frame, sz }: { src: string; frame: PeerAvatarFrame; sz: number }) {
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const dims = nat ? frameDimsMobile(frame, nat.w, nat.h) : null;
  return (
    <span className="avatar avatar-clip" style={{ width: sz, height: sz, position: "relative" }}>
      <img
        src={src}
        alt=""
        onLoad={(e) => setNat({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
        style={dims ? {
          position: "absolute",
          left: "50%",
          top: "50%",
          width: `${dims.w}%`,
          height: `${dims.h}%`,
          maxWidth: "none",
          transform: `translate(-50%, -50%) translate(${frame.x}%, ${frame.y}%)`,
        } : { transform: `translate(${frame.x}%, ${frame.y}%) scale(${frame.scale})` }}
      />
    </span>
  );
}

function resolveMobileSyncedAvatar(
  avatars: Record<string, string> | undefined,
  agentId: string,
  agents?: readonly PeerAgent[],
): { src?: string; keyId: string } {
  const direct = avatars?.[agentId]?.trim();
  if (direct) return { src: direct, keyId: agentId };
  const ag = agents?.find((a) => a.id === agentId);
  const adapterKey = ag?.adapterId?.trim();
  if (adapterKey) {
    const fallback = avatars?.[adapterKey]?.trim();
    if (fallback) return { src: fallback, keyId: adapterKey };
  }
  if (avatars) {
    let bestKey: string | undefined;
    for (const [k, v] of Object.entries(avatars)) {
      if (!v?.trim()) continue;
      if ((agentId === k || agentId.startsWith(`${k}-`)) && (!bestKey || k.length > bestKey.length)) {
        bestKey = k;
      }
    }
    if (bestKey) return { src: avatars[bestKey].trim(), keyId: bestKey };
  }
  return { src: undefined, keyId: agentId };
}

function Avatar({
  agentId,
  name,
  avatars,
  frames,
  agents,
  size,
}: {
  agentId: string;
  name: string;
  avatars?: Record<string, string>;
  frames?: Record<string, PeerAvatarFrame>;
  agents?: readonly PeerAgent[];
  size?: number;
}) {
  const overrides = useAvatarOverrides();
  const { px } = useIconSize();
  const sz = size ?? px;
  const override = overrides[agentId]?.trim();
  const synced = resolveMobileSyncedAvatar(avatars, agentId, agents);
  const src = override || synced.src || BUNDLED_AVATARS[agentId];
  if (src) {
    const f = !override && synced.src ? frames?.[synced.keyId] : undefined;
    if (f && (f.scale !== 1 || f.x !== 0 || f.y !== 0)) {
      return <FramedAvatar key={src} src={src} frame={f} sz={sz} />;
    }
    return <img className="avatar avatar-img" src={src} alt="" style={{ width: sz, height: sz }} />;
  }
  const st = agentStyle(agentId);
  return (
    <span className="avatar" style={{ background: st.color, width: sz, height: sz, fontSize: sz * 0.42 }}>
      {st.short || name[0] || "?"}
    </span>
  );
}

/* ================= icons & shared UI ================= */

function Ico({ kind, size = 23, sw = 2 }: { kind: "home" | "chat" | "gear"; size?: number; sw?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: sw,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (kind === "home") {
    return (
      <svg {...common}>
        <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        <polyline points="9 22 9 12 15 12 15 22" />
      </svg>
    );
  }
  if (kind === "chat") {
    return (
      <svg {...common}>
        <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function TabBar({ active, onSelect }: { active: "home" | "chat" | "settings"; onSelect: (t: "home" | "chat" | "settings") => void }) {
  return (
    <nav className="tabbar">
      <button className={active === "home" ? "on" : ""} onClick={() => onSelect("home")}>
        <span className="tab-ico"><Ico kind="home" sw={active === "home" ? 2.3 : 2} /></span>{tr("ホーム")}
      </button>
      <button className={active === "chat" ? "on" : ""} onClick={() => onSelect("chat")}>
        <span className="tab-ico"><Ico kind="chat" sw={active === "chat" ? 2.3 : 2} /></span>{tr("チャット")}
      </button>
      <button className={active === "settings" ? "on" : ""} onClick={() => onSelect("settings")}>
        <span className="tab-ico"><Ico kind="gear" sw={active === "settings" ? 2.3 : 2} /></span>{tr("設定")}
      </button>
    </nav>
  );
}

const fmtTime = (ts: number) =>
  new Date(ts).toLocaleTimeString(dateLocale(), { hour: "numeric", minute: "2-digit", hour12: false });

const mobileChatMarked = new Marked();
mobileChatMarked.use(
  createChatMarkedExtension(
    Tokenizer.prototype.url,
    Renderer.prototype.link,
  ),
);

function LinkifiedText({ text }: { text: string }) {
  const segments = useMemo(() => splitTextWithHttpUrls(text), [text]);
  return (
    <>
      {segments.map((seg, idx) =>
        seg.type === "link" ? (
          <a
            key={idx}
            href={seg.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-url"
            onClick={(e) => {
              if (window.getSelection()?.toString()) e.preventDefault();
            }}
          >
            {seg.value}
          </a>
        ) : (
          <Fragment key={idx}>{seg.value}</Fragment>
        ),
      )}
    </>
  );
}

const Markdown = memo(function Markdown({ text, streaming, onNotice }: { text: string; streaming?: boolean; onNotice?: (msg: string) => void }) {
  const [renderedText, setRenderedText] = useState(text);
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const throttleTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (!streaming) {
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      setRenderedText(text);
      return;
    }
    if (throttleTimerRef.current === null) {
      throttleTimerRef.current = window.setTimeout(() => {
        throttleTimerRef.current = null;
        setRenderedText(latestTextRef.current);
      }, 40);
    }
  }, [text, streaming]);
  useEffect(() => () => {
    if (throttleTimerRef.current !== null) window.clearTimeout(throttleTimerRef.current);
  }, []);
  const safeText = useMemo(() => sanitizeMarkdownImageSyntax(renderedText), [renderedText]);
  const html = useMemo(() => {
    const rawHtml = mobileChatMarked.parse(safeText, { async: false }) as string;
    const frag = DOMPurify.sanitize(rawHtml, {
      ALLOWED_URI_REGEXP: ALLOWED_CHAT_URI_REGEXP,
      RETURN_DOM_FRAGMENT: true,
    });
    const container = document.createElement("div");
    container.appendChild(frag);
    for (const a of container.querySelectorAll("a[href]")) {
      const target = classifyChatLink(a.getAttribute("href"));
      if (target.kind === "external") {
        a.setAttribute("href", target.url);
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener noreferrer");
      }
    }
    return container.innerHTML;
  }, [safeText]);
  const onClick = (e: ReactMouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    const target = classifyChatLink(a.getAttribute("href"));
    if (target.kind === "external") {
      if (window.getSelection()?.toString()) {
        e.preventDefault();
        return;
      }
      if (a.getAttribute("target") !== "_blank" || a.href !== target.url) {
        e.preventDefault();
        window.open(target.url, "_blank", "noopener,noreferrer");
      }
      return;
    }
    if (target.kind === "mailto") {
      if (window.getSelection()?.toString()) e.preventDefault();
      return;
    }
    e.preventDefault();
    if (target.kind === "local") {
      onNotice?.(tr("PC上のローカルファイルリンクはモバイル版からは開けません"));
    } else if (target.kind === "unsupported") {
      onNotice?.(tr("この形式のリンクには対応していません"));
    }
  };
  return <div className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

function groupByProject(chats: PeerChat[], projects: PeerProject[]): { project: PeerProject | null; chats: PeerChat[] }[] {
  const activeProjects = projects.filter((p) => !p.archived);
  const groups: { project: PeerProject | null; chats: PeerChat[] }[] = [];
  for (const p of activeProjects) {
    const cs = chats.filter((c) => c.projectId === p.id);
    if (cs.length) groups.push({ project: p, chats: cs });
  }
  const known = new Set(activeProjects.map((p) => p.id));
  const rest = chats.filter((c) => !c.projectId || !known.has(c.projectId));
  if (rest.length) groups.push({ project: null, chats: rest });
  return groups;
}

const THEMES = [
  { id: "dark", name: "ダーク" },
  { id: "light", name: "ライト" },
  { id: "midnight", name: "ミッドナイト" },
  { id: "sepia", name: "セピア" },
  { id: "forest", name: "フォレスト" },
  { id: "rose", name: "ローズ" },
];

/* ================= message cards ================= */

function ApprovalCard({
  chatId,
  m,
  agentName,
  hostOnline,
  send,
}: {
  chatId: string;
  m: PeerMsg;
  agentName: string;
  hostOnline: boolean;
  send: (f: Record<string, unknown>) => boolean;
}) {
  const [showDetail, setShowDetail] = useState(false);
  const a = m.approval!;
  return (
    <div className="card approval-card">
      <div className="approval-head">{trf("⚠ 承認リクエスト（{name}）", { name: agentName })}</div>
      <p className="approval-summary">{a.summary || a.kind}</p>
      {a.detail && (
        <>
          <button className="mini-btn" onClick={() => setShowDetail((v) => !v)}>
            {showDetail ? tr("詳細を閉じる") : tr("詳細を見る")}
          </button>
          {showDetail && <pre className="term approval-detail">{a.detail}</pre>}
        </>
      )}
      {a.decision ? (
        <p className="approval-decided">{a.decision === "allow" ? tr("✓ 承認しました") : a.decision === "deny" ? tr("↩ 差し戻しました") : `→ ${a.decision}`}</p>
      ) : (
        <div className="approval-btns">
          <button
            className="btn-allow"
            disabled={!hostOnline}
            onClick={() => send({ type: "approval", chatId, approvalId: a.approvalId, decision: "allow" })}
          >
            {tr("承認する")}
          </button>
          <button
            className="btn-deny"
            disabled={!hostOnline}
            onClick={() => send({ type: "approval", chatId, approvalId: a.approvalId, decision: "deny" })}
          >
            {tr("差し戻す")}
          </button>
        </div>
      )}
    </div>
  );
}

function ChangesCard({
  chatId,
  m,
  agentName,
  hostOnline,
  send,
}: {
  chatId: string;
  m: PeerMsg;
  agentName: string;
  hostOnline: boolean;
  send: (f: Record<string, unknown>) => boolean;
}) {
  const c = m.changes!;
  return (
    <div className="card approval-card">
      <div className="approval-head">{trf("📦 変更の確認（{name}）", { name: agentName })}</div>
      <p className="approval-summary">
        {trf("{n} ファイルの変更があります{n2}", { n: c.files.length, n2: c.ahead > 0 ? trf("（先行 {n} コミット）", { n: c.ahead }) : "" })}
      </p>
      <p className="approval-files">
        {c.files.slice(0, 6).join(tr("、"))}
        {c.files.length > 6 ? trf(" ほか{n}件", { n: c.files.length - 6 }) : ""}
      </p>
      {(c.shortStat || c.stat) && <p className="approval-files">{c.shortStat || c.stat}</p>}
      {c.prUrl && (
        <p className="approval-files">
          <a href={c.prUrl} target="_blank" rel="noopener noreferrer" className="pr-link">{tr("PR を開く ↗")}</a>
        </p>
      )}
      {c.decision ? (
        <p className="approval-decided">{c.decision === "merged" ? tr("✓ マージしました") : tr("🗑 破棄しました")}</p>
      ) : (
        <div className="approval-btns">
          <button
            className="btn-allow"
            disabled={!hostOnline}
            onClick={() => send({ type: "changes", chatId, msgId: m.id, action: "merge" })}
          >
            {tr("マージする")}
          </button>
          <button
            className="btn-deny"
            disabled={!hostOnline}
            onClick={() => {
              if (window.confirm(tr("この変更を破棄しますか？（元に戻せません）"))) {
                send({ type: "changes", chatId, msgId: m.id, action: "discard" });
              }
            }}
          >
            {tr("破棄する")}
          </button>
        </div>
      )}
    </div>
  );
}

function PolicyCard({
  chatId,
  m,
  agentName,
  run,
  hostOnline,
  send,
  onNotice,
}: {
  chatId: string;
  m: PeerMsg;
  agentName: (id: string) => string;
  run?: PeerThreadRun;
  hostOnline: boolean;
  send: (f: Record<string, unknown>) => boolean;
  onNotice?: (msg: string) => void;
}) {
  const p = m.policy!;
  const matchedRun = run && run.id === p.runId ? run : undefined;
  const senderLabel = m.agentId ? agentName(m.agentId) : "";
  const taskBadge = (idx: number) => {
    const st = matchedRun?.tasks?.[idx]?.status;
    if (!st) return null;
    if (st === "done") return <span className="pol-status done">{tr("✔ 完了")}</span>;
    if (st === "failed") return <span className="pol-status fail">{tr("✘ 失敗")}</span>;
    if (st === "running") return <span className="pol-status running">{tr("実行中…")}</span>;
    return <span className="pol-status queued">{tr("待ち")}</span>;
  };

  return (
    <div className="card policy-card">
      <div className="policy-head">{trf("📋 方針（合議の結果）{name}", { name: senderLabel ? ` — ${senderLabel}` : "" })}</div>
      {p.approach && (
        <div className="policy-approach">
          <Markdown text={p.approach} onNotice={onNotice} />
        </div>
      )}
      {p.tasks.length > 0 && (
        <div className="policy-tasks">
          {p.tasks.map((t, i) => (
            <div key={i} className="policy-task">
              <span className="pol-idx">{i + 1}</span>
              <div className="pol-body">
                <div className="pol-title">{t.title}</div>
                <div className="pol-meta">
                  <span>{trf("担当: {name}", { name: agentName(t.agentId) })}</span>
                  {t.dependsOn.length > 0 && <span>{trf("依存: {v}", { v: t.dependsOn.map((d) => d + 1).join("・") })}</span>}
                </div>
              </div>
              {p.state === "running" && taskBadge(i)}
            </div>
          ))}
        </div>
      )}
      {p.state === "pending" && (
        <div className="approval-btns">
          <button
            className="btn-allow"
            disabled={!hostOnline}
            onClick={() => send({ type: "policy", chatId, msgId: m.id, action: "run" })}
          >
            {tr("方針を実行")}
          </button>
          <button
            className="btn-deny"
            disabled={!hostOnline}
            onClick={() => send({ type: "policy", chatId, msgId: m.id, action: "cancel" })}
          >
            {tr("キャンセル")}
          </button>
        </div>
      )}
      {p.state === "running" && <p className="approval-decided">{tr("▶ 方針を実行中です…")}</p>}
      {p.state === "done" && <p className="approval-decided">{tr("✓ 方針の実行が完了しました")}</p>}
      {p.state === "cancelled" && <p className="approval-decided">{tr("↩ 方針をキャンセルしました")}</p>}
    </div>
  );
}

/* ================= pairing / add host ================= */

function LegacyMigrationNotice({
  onDismiss,
  onAddHost,
}: {
  onDismiss: () => void;
  onAddHost?: () => void;
}) {
  return (
    <section className="card migration-card">
      <strong>{tr("Cloudflare リレー連携は廃止しました")}</strong>
      <p className="pair-note">
        {tr("以前の phone-relay の接続情報は使えません。現在は Tailnet 直結（マルチデスクトップ対応）で接続します。デスクトップの「設定 → 共有とリモート」からペアリングし直してください。")}
      </p>
      <div className="row-actions">
        {onAddHost && (
          <button className="mini-btn accent" onClick={onAddHost}>{tr("＋ デスクトップを追加")}</button>
        )}
        <button className="mini-btn" onClick={onDismiss}>{tr("了解（非表示）")}</button>
      </div>
    </section>
  );
}

function PairHostForm({
  initialPrefill,
  manager,
  onSuccess,
  onCancel,
}: {
  initialPrefill?: HashPairPrefill | null;
  manager: MultiHostManager;
  onSuccess: (host: SavedHost) => void;
  onCancel?: () => void;
}) {
  const [rawUrl, setRawUrl] = useState(initialPrefill?.wsUrl ?? "");
  const [code, setCode] = useState(initialPrefill?.code ?? "");
  const [customName, setCustomName] = useState(initialPrefill?.name ?? "");
  const [deviceName, setDeviceName] = useState(defaultDeviceName);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [scannerOpen, setScannerOpen] = useState(false);

  useEffect(() => {
    if (!initialPrefill) return;
    if (initialPrefill.wsUrl) setRawUrl(initialPrefill.wsUrl);
    if (initialPrefill.code) setCode(initialPrefill.code);
    if (initialPrefill.name) setCustomName(initialPrefill.name);
  }, [initialPrefill]);

  const parsed = useMemo(() => parsePairInput(rawUrl), [rawUrl]);

  const handleUrlInput = (val: string) => {
    const p = parsePairInput(val);
    if (p.code || p.name) {
      if (p.wsUrl) setRawUrl(p.wsUrl);
      else setRawUrl(val);
      if (p.code) setCode(p.code);
      if (p.name) setCustomName(p.name);
    } else {
      setRawUrl(val);
    }
    setErr("");
  };

  const runPair = async (targetUrl: string, targetCode: string, targetCustomName: string) => {
    const p = parsePairInput(targetUrl);
    if (p.error) {
      setErr(p.error);
      return;
    }
    if (!p.wsUrl) {
      setErr(tr("接続先 URL（例: wss://mac-mini.tail123.ts.net/ws）を入力してください"));
      return;
    }
    if (p.mixedContent) {
      setErr(mixedContentWarningMessage());
      return;
    }
    const pin = targetCode.replace(/\D/g, "");
    if (!/^\d{6}$/.test(pin)) {
      setErr(tr("6桁のペアリングコードを入力してください"));
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const saved = await manager.pairHost({
        rawUrl: p.wsUrl,
        code: pin,
        deviceName,
        customName: targetCustomName,
      });
      onSuccess(saved);
    } catch (e) {
      setErr(e instanceof Error ? e.message : tr("ペアリングに失敗しました"));
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    await runPair(rawUrl, code, customName);
  };

  const handleQrScan = (scanned: string) => {
    setScannerOpen(false);
    const p = parsePairInput(scanned);
    const nextUrl = p.wsUrl || scanned.trim();
    const nextName = p.name ?? customName;
    setRawUrl(nextUrl);
    if (p.code) setCode(p.code);
    if (p.name) setCustomName(p.name);
    setErr(p.error ?? "");
    if (!p.error && p.wsUrl && !p.mixedContent && p.code && /^\d{6}$/.test(p.code)) {
      void runPair(p.wsUrl, p.code, nextName);
    }
  };

  return (
    <div className="pair-form">
      <button
        type="button"
        className="qr-scan-btn"
        disabled={busy}
        onClick={() => setScannerOpen(true)}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <path d="M14 14h3v3h-3zM20 14v3h-3M14 20h6v-3" />
        </svg>
        <span>{tr("QR コードをスキャンしてペアリング")}</span>
      </button>

      <p className="pair-note">
        {tr("デスクトップ版 AURQIS の「設定 → 共有とリモート」で発行した QR コードを読み取るか、接続 URL と 6 桁コードを入力してください。")}
      </p>

      <label className="pair-label">
        {tr("接続先 URL またはペアリング文字列")}
        <input
          className="pair-input"
          value={rawUrl}
          onChange={(e) => handleUrlInput(e.target.value)}
          placeholder={tr("wss://mac-mini.tail123.ts.net/ws または aurqiss://...")}
          autoCapitalize="none"
          autoCorrect="off"
          inputMode="url"
        />
      </label>

      {parsed.wsUrl && rawUrl.trim() !== parsed.wsUrl && (
        <p className="pair-hint">{trf("接続先：{v}", { v: parsed.wsUrl })}</p>
      )}

      {parsed.mixedContent && (
        <div className="warn-box">{mixedContentWarningMessage()}</div>
      )}

      <label className="pair-label">
        {tr("ペアリングコード（6桁）")}
        <input
          className="pair-input"
          value={code}
          onChange={(e) => { setCode(e.target.value.replace(/\D/g, "").slice(0, 6)); setErr(""); }}
          placeholder="123456"
          inputMode="numeric"
        />
      </label>

      <label className="pair-label">
        {tr("デスクトップ表示名（任意）")}
        <input
          className="pair-input"
          value={customName}
          onChange={(e) => setCustomName(e.target.value)}
          placeholder={tr("例: Mac mini / Windows PC")}
        />
      </label>

      <label className="pair-label">
        {tr("この端末の名前")}
        <input
          className="pair-input"
          value={deviceName}
          onChange={(e) => setDeviceName(e.target.value)}
          placeholder="iPhone"
        />
      </label>

      {err && <p className="pair-error">{err}</p>}

      <div className={onCancel ? "sheet-actions" : "pair-actions"}>
        {onCancel && (
          <button className="btn-deny" disabled={busy} onClick={onCancel}>{tr("キャンセル")}</button>
        )}
        <button className="btn-allow pair-btn" disabled={busy} onClick={() => void submit()}>
          {busy ? tr("接続中…") : tr("ペアリングする")}
        </button>
      </div>

      {scannerOpen && (
        <Suspense fallback={null}>
          <QrScannerModal
            onScan={handleQrScan}
            onClose={() => setScannerOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}

/* ================= home view ================= */

function Home({
  hosts,
  runtimes,
  legacyVisible,
  onDismissLegacy,
  onAddHost,
  onRepairHost,
  onReconnectHost,
  onEnableHost,
  goThread,
  onOpenDm,
}: {
  hosts: SavedHost[];
  runtimes: Record<string, HostRuntime>;
  legacyVisible: boolean;
  onDismissLegacy: () => void;
  onAddHost: () => void;
  onRepairHost: (h: SavedHost) => void;
  onReconnectHost: (hostId: string) => void;
  onEnableHost: (hostId: string) => void;
  goThread: (hostId: string, chatId: string) => void;
  onOpenDm: (hostId: string, agentId: string) => void;
}) {
  const [hostFilter, setHostFilter] = useState<string>("all");
  const effectiveFilter = hostFilter !== "all" && !hosts.some((h) => h.id === hostFilter) ? "all" : hostFilter;
  const visibleHosts = useMemo(
    () => (effectiveFilter === "all" ? hosts : hosts.filter((h) => h.id === effectiveFilter)),
    [hosts, effectiveFilter],
  );

  const onlineCount = hosts.filter((h) => runtimes[h.id]?.status === "online").length;

  const pendingItems = useMemo(() => {
    const items: { host: SavedHost; chat: PeerChat; detail: string }[] = [];
    for (const h of visibleHosts) {
      const rt = runtimes[h.id];
      const chats = rt?.summary?.chats ?? [];
      for (const c of chats) {
        if (c.archived || c.pending <= 0) continue;
        const loaded = rt?.messagesByChat[c.id] ?? [];
        const pendingCard = [...loaded].reverse().find(
          (m) => (m.approval && !m.approval.decision) || (m.changes && !m.changes.decision) || m.policy?.state === "pending",
        );
        const detail = pendingCard?.approval
          ? trf("承認: {summary}", { summary: pendingCard.approval.summary || pendingCard.approval.kind })
          : pendingCard?.changes
            ? trf("変更: {n} ファイル", { n: pendingCard.changes.files.length })
            : pendingCard?.policy
              ? tr("方針の確認待ち")
              : c.status?.d || trf("{n}件の対応待ち", { n: c.pending });
        items.push({ host: h, chat: c, detail });
      }
    }
    return items;
  }, [visibleHosts, runtimes]);

  const agentCards = useMemo(() => {
    const list: { host: SavedHost; rt: HostRuntime; agent: PeerAgent; busy: boolean }[] = [];
    for (const h of visibleHosts) {
      const rt = runtimes[h.id];
      const summary = rt?.summary;
      if (!summary) continue;
      const busySet = new Set(summary.chats.flatMap((c) => c.busyAgents ?? []));
      for (const a of summary.agents) {
        if (a.off) continue;
        list.push({ host: h, rt, agent: a, busy: busySet.has(a.id) });
      }
    }
    return list;
  }, [visibleHosts, runtimes]);

  const recentThreads = useMemo(() => {
    const rows: {
      host: SavedHost;
      chat: PeerChat;
      preview: string;
      ts: number;
    }[] = [];
    for (const h of visibleHosts) {
      const rt = runtimes[h.id];
      const summary = rt?.summary;
      if (!summary) continue;
      const map = new Map(summary.agents.map((a) => [a.id, a.name]));
      const aName = (id: string) => map.get(id) ?? id;
      for (const c of summary.chats) {
        if (c.archived) continue;
        const prev = chatLastPreview(c, rt, aName);
        rows.push({
          host: h,
          chat: c,
          preview: prev.text,
          ts: prev.ts,
        });
      }
    }
    return rows.sort((a, b) => b.ts - a.ts).slice(0, 12);
  }, [visibleHosts, runtimes]);

  return (
    <main className="scroll">
      {legacyVisible && (
        <LegacyMigrationNotice onDismiss={onDismissLegacy} onAddHost={onAddHost} />
      )}

      <section>
        <div className="sec-head">
          <h2 className="sec-title">{trf("デスクトップ（{online}/{n} 台オンライン）", { online: onlineCount, n: hosts.length })}</h2>
          <button className="mini-btn accent" onClick={onAddHost}>{tr("＋ デスクトップを追加")}</button>
        </div>
        <div className="host-list">
          {hosts.map((h) => {
            const rt = runtimes[h.id];
            const status = rt?.status ?? (h.enabled ? "offline" : "disabled");
            const osLabel = formatOsLabel(rt?.hostInfo?.os ?? h.os);
            return (
              <div key={h.id} className="card host-card">
                <div className="host-card-top">
                  <span className={`dot ${hostDotClass(status)}`} />
                  <div className="host-card-main">
                    <div className="host-card-title">
                      <strong>{h.name}</strong>
                      {osLabel && <span className="os-badge">{osLabel}</span>}
                    </div>
                    <small>
                      {hostStatusLabel(status)}
                      {hostSummaryLine(rt) ? ` ・ ${hostSummaryLine(rt)}` : ""}
                    </small>
                  </div>
                  {status === "offline" || status === "kicked" ? (
                    <button className="mini-btn" onClick={() => onReconnectHost(h.id)}>{tr("再接続")}</button>
                  ) : status === "auth-error" ? (
                    <button className="mini-btn danger" onClick={() => onRepairHost(h)}>{tr("再ペアリング")}</button>
                  ) : status === "disabled" ? (
                    <button className="mini-btn" onClick={() => onEnableHost(h.id)}>{tr("有効化")}</button>
                  ) : null}
                </div>
                {rt?.error && status !== "online" && (
                  <p className="host-card-err">{rt.error}</p>
                )}
              </div>
            );
          })}
        </div>
        {hosts.length > 0 && onlineCount === 0 && (
          <p className="foot-note">{tr("接続中のデスクトップはありません。各デスクトップで AURQIS が起動すると自動で再接続されます（保持している内容はオフラインでも閲覧できます）。")}</p>
        )}
      </section>

      {hosts.length > 0 && (
        <div className="filter-chips" role="tablist" aria-label={tr("デスクトップで絞り込み")}>
          <button
            className={`chip-btn ${effectiveFilter === "all" ? "on" : ""}`}
            onClick={() => setHostFilter("all")}
          >
            {tr("すべて")}
          </button>
          {hosts.map((h) => {
            const st = runtimes[h.id]?.status ?? "offline";
            return (
              <button
                key={h.id}
                className={`chip-btn ${effectiveFilter === h.id ? "on" : ""}`}
                onClick={() => setHostFilter(h.id)}
              >
                <span className={`dot ${hostDotClass(st)}`} />
                {h.name}
              </button>
            );
          })}
        </div>
      )}

      {pendingItems.length > 0 && (
        <section>
          <h2 className="sec-title">{trf("要対応（{n} 件）", { n: pendingItems.length })}</h2>
          <div className="card list-card attention-card">
            {pendingItems.map(({ host, chat, detail }) => (
              <button
                key={`${host.id}:${chat.id}`}
                className="row as-btn"
                onClick={() => goThread(host.id, chat.id)}
              >
                <div className="row-main">
                  <div className="row-title-line">
                    <span className="host-badge">{host.name}</span>
                    <strong>{chat.title}</strong>
                  </div>
                  <small>{detail}</small>
                </div>
                <span className="row-side">
                  <span className="unread">{chat.pending}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <section>
        <h2 className="sec-title">{tr("エージェント")}</h2>
        <div className="agent-grid">
          {agentCards.map(({ host, rt, agent, busy }) => (
            <button
              key={`${host.id}:${agent.id}`}
              className="card agent-card as-card"
              onClick={() => onOpenDm(host.id, agent.id)}
            >
              <div className="agent-card-top">
                <Avatar agentId={agent.id} name={agent.name} avatars={rt.avatars} frames={rt.avatarFrames} agents={rt.summary?.agents} />
                <span className={`dot ${busy ? "on" : "off"}`} />
              </div>
              <strong>{agent.name}</strong>
              <span className="host-badge subtle">{host.name}</span>
              <small className="agent-now">{busy ? tr("応答中…") : tr("待機中")}</small>
              {agent.rateLimits?.windows?.[0] && (
                <small
                  className={`agent-quota ${
                    agent.rateLimits.windows[0].remaining < 0.2
                      ? "low"
                      : agent.rateLimits.windows[0].remaining < 0.4
                        ? "mid"
                        : ""
                  }`}
                >
                  {trf("残り {n}%", { n: Math.round(agent.rateLimits.windows[0].remaining * 100) })}
                </small>
              )}
            </button>
          ))}
          {agentCards.length === 0 && (
            <p className="foot-note">
              {onlineCount > 0 ? tr("有効なエージェントはありません") : tr("デスクトップからの情報を待っています…")}
            </p>
          )}
        </div>
      </section>

      <section>
        <h2 className="sec-title">{tr("最近のスレッド")}</h2>
        <div className="card list-card">
          {recentThreads.map(({ host, chat, preview, ts }) => (
            <button
              key={`${host.id}:${chat.id}`}
              className="row as-btn"
              onClick={() => goThread(host.id, chat.id)}
            >
              <div className="row-main">
                <div className="row-title-line">
                  <span className="host-badge">{host.name}</span>
                  <strong>{chat.title}</strong>
                </div>
                <small>{preview}</small>
              </div>
              <span className="row-side">
                <StatusChip chat={chat} list />
                {ts > 0 ? fmtTime(ts) : ""}
                {chat.pending > 0 ? <span className="unread">{chat.pending}</span> : null}
              </span>
            </button>
          ))}
          {recentThreads.length === 0 && (
            <div className="row">
              <div className="row-main"><small>{tr("スレッドはまだありません")}</small></div>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}

/* ================= chat tab (hierarchical multi-host) ================= */

function ThreadList({
  hosts,
  runtimes,
  goThread,
  onNewThread,
  onChatMenu,
  onReconnectHost,
}: {
  hosts: SavedHost[];
  runtimes: Record<string, HostRuntime>;
  goThread: (hostId: string, chatId: string) => void;
  onNewThread: (preferredHostId?: string) => void;
  onChatMenu: (hostId: string, c: PeerChat) => void;
  onReconnectHost: (hostId: string) => void;
}) {
  const [closedHosts, setClosedHosts] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem("aurqis2-m-closed-hosts") ?? "[]") as string[]; }
    catch { return []; }
  });
  const toggleHost = (id: string) => {
    setClosedHosts((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      try { localStorage.setItem("aurqis2-m-closed-hosts", JSON.stringify(next)); } catch { /* noop */ }
      return next;
    });
  };

  return (
    <main className="scroll">
      <button className="new-chat" onClick={() => onNewThread()}>{tr("＋ 新規スレッド")}</button>
      {hosts.map((h) => {
        const rt = runtimes[h.id];
        const status = rt?.status ?? (h.enabled ? "offline" : "disabled");
        const isOpen = !closedHosts.includes(h.id);
        const summary = rt?.summary;
        const shared = (summary?.chats ?? []).filter((c) => !c.dmAgent && !c.archived);
        const groups = groupByProject(shared, summary?.projects ?? []);
        const agentMap = new Map((summary?.agents ?? []).map((a) => [a.id, a.name]));
        const aName = (id: string) => agentMap.get(id) ?? id;

        return (
          <section key={h.id} className="host-group">
            <div className="host-group-head">
              <button className="host-group-toggle" onClick={() => toggleHost(h.id)}>
                <span className={`dot ${hostDotClass(status)}`} />
                <strong>🖥 {h.name}</strong>
                <span className="host-status-pill">{hostStatusLabel(status)}</span>
                <span className="chev">{isOpen ? "▾" : "▸"}</span>
              </button>
              {status === "online" ? (
                <button className="mini-btn" onClick={() => onNewThread(h.id)}>＋</button>
              ) : status === "offline" || status === "kicked" ? (
                <button className="mini-btn" onClick={() => onReconnectHost(h.id)}>{tr("再接続")}</button>
              ) : null}
            </div>

            {isOpen && (
              <div className="host-group-body">
                {groups.map((g) => (
                  <div key={g.project?.id ?? "none"} className="proj-section">
                    <h3 className="sec-title">{g.project ? `📁 ${g.project.name}` : tr("プロジェクトなし")}</h3>
                    <div className="card list-card">
                      {g.chats.map((c) => {
                        const prev = chatLastPreview(c, rt, aName);
                        return (
                          <div key={c.id} className="row tappable" onClick={() => goThread(h.id, c.id)}>
                            <div className="row-main">
                              <strong>{c.title}</strong>
                              <small>{prev.text}</small>
                            </div>
                            <span className="row-side">
                              <StatusChip chat={c} list />
                              {c.pending > 0 ? <span className="unread">{c.pending}</span> : null}
                            </span>
                            <button
                              className="row-dots"
                              aria-label={tr("スレッドの操作")}
                              onClick={(e) => { e.stopPropagation(); onChatMenu(h.id, c); }}
                            >
                              …
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {shared.length === 0 && (
                  <div className="card list-card">
                    <div className="row">
                      <div className="row-main">
                        <small>{summary ? tr("共有スレッドはありません") : status === "online" ? tr("スレッドを読み込み中…") : tr("オフラインのためスレッドは未取得です")}</small>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        );
      })}
    </main>
  );
}

/* ================= new thread sheet ================= */

function NewThreadSheet({
  hosts,
  runtimes,
  initialHostId,
  onPick,
  onClose,
}: {
  hosts: SavedHost[];
  runtimes: Record<string, HostRuntime>;
  initialHostId?: string | null;
  onPick: (hostId: string, projectId: string | null) => void;
  onClose: () => void;
}) {
  const onlineHosts = hosts.filter((h) => runtimes[h.id]?.status === "online");
  const [selectedHostId, setSelectedHostId] = useState<string>(() => {
    if (initialHostId && runtimes[initialHostId]?.status === "online") return initialHostId;
    return onlineHosts[0]?.id ?? hosts[0]?.id ?? "";
  });

  const targetHost = hosts.find((h) => h.id === selectedHostId) ?? onlineHosts[0] ?? null;
  const targetOnline = targetHost ? runtimes[targetHost.id]?.status === "online" : false;
  const projects = (targetHost ? runtimes[targetHost.id]?.summary?.projects ?? [] : []).filter((p) => !p.archived);

  return (
    <div className="sheet-bg" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <h3 className="sheet-title">{tr("新規スレッドを作成")}</h3>
        <p className="pair-note">{tr("作成先のデスクトップとプロジェクトを選んでください。参加者は既定でそのデスクトップの全エージェントになります。")}</p>

        <div className="sheet-sec-label">{tr("1. デスクトップ")}</div>
        <div className="host-pills">
          {hosts.map((h) => {
            const st = runtimes[h.id]?.status ?? "offline";
            const on = st === "online";
            return (
              <button
                key={h.id}
                className={`host-pill ${selectedHostId === h.id ? "on" : ""}`}
                disabled={!on}
                onClick={() => setSelectedHostId(h.id)}
              >
                <span className={`dot ${hostDotClass(st)}`} />
                <span>{h.name}</span>
                {!on && <small>({hostStatusLabel(st)})</small>}
              </button>
            );
          })}
        </div>

        {targetHost && targetOnline ? (
          <>
            <div className="sheet-sec-label">{trf("2. プロジェクト（{name}）", { name: targetHost.name })}</div>
            <div className="sheet-list">
              {projects.map((p) => (
                <button key={p.id} className="sheet-item" onClick={() => onPick(targetHost.id, p.id)}>
                  <strong>📁 {p.name}</strong>
                  <small>{p.folder}</small>
                </button>
              ))}
              <button className="sheet-item" onClick={() => onPick(targetHost.id, null)}>
                <strong>{tr("プロジェクトなし")}</strong>
                <small>{tr("既定のフォルダで作成します")}</small>
              </button>
            </div>
          </>
        ) : (
          <p className="pair-error">{tr("接続中のデスクトップがないため新規スレッドを作成できません。")}</p>
        )}

        <button className="btn-deny sheet-cancel" onClick={onClose}>{tr("キャンセル")}</button>
      </div>
    </div>
  );
}

/* ================= thread view ================= */

function ThreadView({
  host,
  rt,
  chat,
  back,
  send,
  agentName,
  toast,
  onReconnect,
  onRepair,
}: {
  host: SavedHost;
  rt: HostRuntime;
  chat: PeerChat;
  back: () => void;
  send: (f: Record<string, unknown>) => boolean;
  agentName: (id: string) => string;
  toast: (s: string) => void;
  onReconnect: () => void;
  onRepair: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [replyDraft, setReplyDraft] = useState<PeerMsg | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [zoom, setZoom] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const stickRef = useRef(true);
  const [showParts, setShowParts] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [decisionDraft, setDecisionDraft] = useState("");
  const [editingDecisionIdx, setEditingDecisionIdx] = useState<number | null>(null);
  const [editingDecisionText, setEditingDecisionText] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setReplyDraft(null);
    setShowInfo(false);
    setDecisionDraft("");
    setEditingDecisionIdx(null);
    setEditingDecisionText("");
  }, [host.id, chat.id]);
  // IME composition tracking: on macOS browsers (Safari especially)
  // the Enter that confirms a conversion can arrive with
  // isComposing already false, so the send guard consults
  // composition events themselves and keyCode 229.
  const composingRef = useRef(false);
  const lastComposeEndRef = useRef(0);

  const hostOnline = rt.status === "online";
  const rawMsgs = rt.messagesByChat[chat.id] ?? [];
  const msgs = useMemo(() => rawMsgs.filter((m) => m.kind !== "activity"), [rawMsgs]);
  const agents = rt.summary?.agents ?? [];
  const busyAgents = chat.busyAgents ?? [];
  const chatRun = rt.summary?.runs?.[chat.id];

  const mentionQuery = useMemo(() => {
    const m = draft.match(/@([^\s@]*)$/);
    return m ? m[1].toLowerCase() : null;
  }, [draft]);

  const mentionList =
    mentionQuery === null || chat.dmAgent
      ? []
      : agents.filter(
          (a) =>
            !a.off &&
            chat.participants.includes(a.id) &&
            (a.id.toLowerCase().includes(mentionQuery) || a.name.toLowerCase().includes(mentionQuery)),
        );

  const recipients = useMemo(() => {
    if (chat.dmAgent) return agentName(chat.dmAgent);
    const activePartIds = agents
      .filter((a) => !a.off && chat.participants.includes(a.id))
      .map((a) => a.id);
    const mentionedIds = activePartIds.filter((id) => draft.includes(`@${id}`));
    const replyAgentId = replyDraft?.agentId && activePartIds.includes(replyDraft.agentId) ? replyDraft.agentId : null;
    if (replyAgentId) {
      const targetIds = [replyAgentId, ...mentionedIds.filter((id) => id !== replyAgentId)];
      return targetIds.map((id) => agentName(id)).join(tr("、"));
    }
    return mentionedIds.length > 0 ? mentionedIds.map((id) => agentName(id)).join(tr("、")) : tr("全員");
  }, [draft, replyDraft, chat.dmAgent, chat.participants, agents, agentName]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTo({ top: el.scrollHeight });
  }, [chat.id, msgs.length, msgs[msgs.length - 1]?.text.length]);

  const onScrollMsgs = () => {
    const el = scrollRef.current;
    if (!el) return;
    const at = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    stickRef.current = at;
    setAtBottom(at);
  };

  const jumpLatest = () => {
    const el = scrollRef.current;
    stickRef.current = true;
    setAtBottom(true);
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const togglePart = (id: string) => {
    const agent = agents.find((a) => a.id === id);
    if (!agent || agent.off) return;
    setPicked((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (agent.solo) return [id];
      return [...prev.filter((x) => !agents.find((a) => a.id === x)?.solo), id];
    });
  };

  const insertMention = (a: PeerAgent) => setDraft((d) => d.replace(/@([^\s@]*)$/, `@${a.id} `));

  const refocusComposer = () => {
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* noop */ }
    });
  };

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  }, [draft]);

  const post = () => {
    const text = draft.trim();
    if (!text) return;
    if (!hostOnline) {
      toast(trf("「{name}」がオフラインのため送信できません", { name: host.name }));
      return;
    }
    const replyTo = replyDraft
      ? {
          msgId: replyDraft.id,
          ...(replyDraft.agentId ? { agentId: replyDraft.agentId } : {}),
          name: replyDraft.agentId ? agentName(replyDraft.agentId) : tr("自分"),
          excerpt: replyDraft.text.slice(0, 80),
        }
      : undefined;
    if (send({ type: "post", chatId: chat.id, text, ...(replyTo ? { replyTo } : {}) })) {
      setDraft("");
      setReplyDraft(null);
    } else {
      toast(tr("送信できませんでした（接続を確認してください）"));
    }
  };

  return (
    <>
      <header className="topbar thread-topbar">
        <button className="back" onClick={back} aria-label={tr("戻る")}>‹</button>
        <div className="topbar-title">
          <strong>{chat.title}</strong>
          <div className="topbar-title-row">
            <span className="host-badge">
              <span className={`dot ${hostDotClass(rt.status)}`} />
              {host.name}
            </span>
            <small>{chat.dmAgent ? tr("ダイレクト") : trf("参加者 {n} 人", { n: chat.participants.length })}</small>
          </div>
        </div>
        <StatusChip chat={chat} />
        {busyAgents.length > 0 && (
          <button
            className="head-btn warn"
            disabled={!hostOnline}
            onClick={() => {
              if (send({ type: "interrupt", chatId: chat.id })) toast(tr("割り込みを送りました"));
            }}
          >
            {tr("割り込み")}
          </button>
        )}
        {!chat.dmAgent && (
          <button
            className="head-btn"
            onClick={() => { setPicked(chat.participants); setShowParts(true); }}
          >
            {tr("参加者")}
          </button>
        )}
        <button
          className="head-btn"
          onClick={() => setShowInfo(true)}
        >
          {tr("情報")}
        </button>
        {chat.pending > 0 && <span className="unread">{chat.pending}</span>}
      </header>

      {!hostOnline && (
        <div className="offline-banner">
          <span>
            {rt.status === "auth-error"
              ? trf("「{name}」の認証が無効です。再ペアリングしてください。", { name: host.name })
              : rt.status === "kicked"
                ? trf("「{name}」から切断されました。表示は最後に受信した内容です。", { name: host.name })
                : rt.status === "connecting"
                  ? trf("「{name}」に接続中… 表示は最後に受信した内容です。", { name: host.name })
                  : trf("「{name}」はオフラインです。表示は最後に受信した内容です。", { name: host.name })}
          </span>
          {(rt.status === "offline" || rt.status === "kicked") && (
            <button className="banner-btn" onClick={onReconnect}>{tr("再接続")}</button>
          )}
          {rt.status === "auth-error" && (
            <button className="banner-btn" onClick={onRepair}>{tr("再ペアリング")}</button>
          )}
        </div>
      )}

      <main className="scroll messages" ref={scrollRef} onScroll={onScrollMsgs}>
        {msgs.map((m) => {
          if (m.kind === "user") {
            return (
              <div key={m.id} className="msg user">
                <div className="bubble user-bubble">
                  {m.replyTo && (
                    <div className="reply-quote">{m.replyTo.name}：<LinkifiedText text={m.replyTo.excerpt} /></div>
                  )}
                  <LinkifiedText text={m.text} />
                </div>
                <div className="msg-meta user-meta">
                  <button
                    className="reply-mini-btn"
                    onClick={() => { setReplyDraft(m); refocusComposer(); }}
                  >
                    {tr("↩ 返信")}
                  </button>
                  <small className="ts">{fmtTime(m.ts)}</small>
                </div>
              </div>
            );
          }
          if (m.kind === "system") return <p key={m.id} className="sys-note"><LinkifiedText text={m.text} /></p>;

          const name = m.agentId ? agentName(m.agentId) : "";
          return (
            <div key={m.id} className="msg agent">
              {m.agentId && (
                <Avatar
                  agentId={m.agentId}
                  name={name}
                  avatars={rt.avatars}
                  frames={rt.avatarFrames}
                  agents={rt.summary?.agents}
                />
              )}
              <div className="msg-body">
                {name && <span className="msg-name">{name}{m.kind === "policy" ? tr("（方針）") : ""}</span>}
                {m.kind === "approval" && m.approval ? (
                  <ApprovalCard chatId={chat.id} m={m} agentName={name} hostOnline={hostOnline} send={send} />
                ) : m.kind === "changes" && m.changes ? (
                  <ChangesCard chatId={chat.id} m={m} agentName={name} hostOnline={hostOnline} send={send} />
                ) : m.kind === "policy" && m.policy ? (
                  <PolicyCard chatId={chat.id} m={m} agentName={agentName} run={chatRun} hostOnline={hostOnline} send={send} onNotice={toast} />
                ) : m.streaming ? (
                  <div className="bubble"><LinkifiedText text={m.text} /> ▍</div>
                ) : m.text.trim() || !m.attachments?.length ? (
                  <div className="bubble">
                    {m.replyTo && (
                      <div className="reply-quote">{m.replyTo.name}：<LinkifiedText text={m.replyTo.excerpt} /></div>
                    )}
                    <Markdown text={m.text} streaming={m.streaming} onNotice={toast} />
                  </div>
                ) : null}

                {m.attachments && m.attachments.length > 0 && (
                  <div className="att-row">
                    {m.attachments.map((a, i) =>
                      a.dataUrl ? (
                        <img
                          key={a.id ?? i}
                          className="att-img"
                          src={a.dataUrl}
                          alt={a.name}
                          onClick={() => setZoom(a.dataUrl!)}
                        />
                      ) : (
                        <span key={a.id ?? i} className="att-chip">🖼 {a.name}</span>
                      ),
                    )}
                  </div>
                )}
                <div className="msg-meta">
                  <small className="ts">{fmtTime(m.ts)}</small>
                  {m.kind === "agent" && !m.streaming && (
                    <button
                      className="reply-mini-btn"
                      onClick={() => { setReplyDraft(m); refocusComposer(); }}
                    >
                      {tr("↩ 返信")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {busyAgents.length > 0 && (
          <p className="sys-note">{trf("{name} が応答中…", { name: busyAgents.map((id) => agentName(id)).join(tr("、")) })}</p>
        )}
        {msgs.length === 0 && (
          <p className="foot-note">
            {hostOnline && !(chat.id in rt.messagesByChat)
              ? tr("メッセージを読み込んでいます…")
              : tr("メッセージはまだありません")}
          </p>
        )}
      </main>

      <div className="composer-wrap">
        {!atBottom && <button className="jump-latest" onClick={jumpLatest}>{tr("↓ 最新へ")}</button>}
        {chat.awaitingDecision && (
          <div className="decision-banner" role="status">
            <div className="decision-banner-main">
              <span className="decision-banner-badge">{tr("要決定")}</span>
              <span className="decision-banner-text">
                {trf("オーナーの判断待ち（{name}）：{summary}", { name: agentName(chat.awaitingDecision.byAgentId), summary: chat.awaitingDecision.summary })}
              </span>
            </div>
            {hostOnline && (
              <button
                className="banner-btn"
                onClick={() => {
                  send({ type: "decision-log", chatId: chat.id, action: "dismiss-awaiting" });
                }}
              >
                ✕
              </button>
            )}
          </div>
        )}
        {replyDraft && (
          <div className="reply-bar">
            <span className="reply-bar-text">
              {trf("↩ {name} への返信：{v}", { name: replyDraft.agentId ? agentName(replyDraft.agentId) : tr("自分"), v: replyDraft.text.slice(0, 60) })}
            </span>
            <button className="banner-btn" onClick={() => setReplyDraft(null)}>✕</button>
          </div>
        )}
        {mentionList.length > 0 && (
          <div className="mention-popup">
            {mentionList.map((a, i) => (
              <button
                key={a.id}
                className={i === mentionIdx ? "sel" : ""}
                onPointerDown={(e) => { e.preventDefault(); insertMention(a); refocusComposer(); }}
                onClick={(e) => e.preventDefault()}
              >
                <Avatar agentId={a.id} name={a.name} avatars={rt.avatars} frames={rt.avatarFrames} agents={rt.summary?.agents} size={22} /> @{a.id}{" "}
                <small>{a.name}</small>
              </button>
            ))}
          </div>
        )}
        <div className="recipients">{trf("送信先（{name}）：{recipients}", { name: host.name, recipients })}</div>
        <div className="composer pill">
          <textarea
            ref={taRef}
            value={draft}
            rows={1}
            placeholder={hostOnline ? tr("メッセージを入力（@で宛先指定）") : tr("オフラインのため読み取り専用")}
            onChange={(e) => { setDraft(e.target.value); setMentionIdx(0); }}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; lastComposeEndRef.current = Date.now(); }}
            onKeyDown={(e) => {
              const ne = e.nativeEvent as { isComposing?: boolean; keyCode?: number };
              const composing =
                !!ne.isComposing ||
                ne.keyCode === 229 ||
                composingRef.current ||
                Date.now() - lastComposeEndRef.current < 50;
              if (e.key === "Enter" && !e.shiftKey && !composing) {
                e.preventDefault();
                post();
              }
            }}
          />
          <button className="pill-send" disabled={!draft.trim() || !hostOnline} onClick={post}>↑</button>
        </div>
      </div>

      {showParts && (
        <div className="sheet-bg" onClick={() => setShowParts(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h3 className="sheet-title">{trf("スレッドの参加者（{name}）", { name: host.name })}</h3>
            <p className="pair-note">{tr("このスレッドの新着通知は、参加しているエージェントにだけ届きます。")}</p>
            <div className="sheet-list">
              {agents.map((a) => (
                <button
                  key={a.id}
                  className="sheet-item part-item"
                  disabled={!!a.off}
                  onClick={() => togglePart(a.id)}
                >
                  <span className="part-check">{picked.includes(a.id) ? "☑" : "☐"}</span>
                  <Avatar agentId={a.id} name={a.name} avatars={rt.avatars} frames={rt.avatarFrames} agents={rt.summary?.agents} />
                  <span className="part-name">
                    <strong>{a.name}</strong>
                    {a.solo ? (
                      <small>{tr("単独利用のみ（単独でだけ参加できます）")}</small>
                    ) : a.off ? (
                      <small>{tr("設定で OFF 中")}</small>
                    ) : null}
                  </span>
                </button>
              ))}
            </div>
            <div className="sheet-actions">
              <button className="btn-deny" onClick={() => setShowParts(false)}>{tr("キャンセル")}</button>
              <button
                className="btn-allow"
                disabled={picked.length === 0 || !hostOnline}
                onClick={() => {
                  if (send({ type: "set-participants", chatId: chat.id, participants: picked })) {
                    setShowParts(false);
                    toast(tr("参加者を変更しました"));
                  } else {
                    toast(tr("送信できませんでした（接続を確認してください）"));
                  }
                }}
              >
                {tr("保存")}
              </button>
            </div>
          </div>
        </div>
      )}

      {showInfo && (() => {
        const eff = rt.summary?.contextEfficiency?.[chat.id];
        const totalDel = eff ? eff.deltaDeliveries + eff.fullDeliveries : 0;
        const deltaPct = totalDel > 0 ? `${Math.round((eff!.deltaDeliveries / totalDel) * 1000) / 10}%` : tr("未計測");
        const savedPct = eff && eff.estimatedFullChars > 0
          ? `${Math.round((eff.savedChars / eff.estimatedFullChars) * 1000) / 10}%`
          : tr("未計測");
        const memberIds = chat.dmAgent ? [chat.dmAgent] : chat.participants;
        const sessionSet = new Set(chat.sessionAgents ?? []);
        const canResetAll =
          hostOnline &&
          !chat.dmAgent &&
          memberIds.some((id) => sessionSet.has(id) && !busyAgents.includes(id));
        return (
          <div className="sheet-bg" onClick={() => setShowInfo(false)}>
            <div className="sheet info-sheet" onClick={(e) => e.stopPropagation()}>
              <h3 className="sheet-title">{trf("スレッド情報（{name}）", { name: host.name })}</h3>

              {!chat.dmAgent && (
                <div className="info-sheet-sec">
                  <div className="info-sheet-head">{tr("コンテキスト効率化")}</div>
                  {totalDel > 0 && eff ? (
                    <div className="eff-card">
                      <div className="eff-row">
                        <span>{tr("デルタ配信率")}</span>
                        <strong>{deltaPct}（{eff.deltaDeliveries} / {totalDel}）</strong>
                      </div>
                      <div className="eff-row">
                        <span>{tr("推定削減量")}</span>
                        <strong>{trf("{n} 文字（{savedPct}）", { n: eff.savedChars.toLocaleString(), savedPct })}</strong>
                      </div>
                      <div className="eff-sub">
                        {trf("定型ロール省略 {n} 回 / フル配信 {n2} 回", { n: eff.compactRoleOmissions, n2: eff.fullDeliveries })}
                      </div>
                    </div>
                  ) : (
                    <p className="pair-note">{tr("2 ターン目以降の未読差分配信が行われると計測されます。")}</p>
                  )}
                </div>
              )}

              {!chat.dmAgent && (
                <div className="info-sheet-sec">
                  <div className="info-sheet-head">{tr("確定事項（Decision Log）")}</div>
                  {(chat.decisionLog ?? []).length === 0 ? (
                    <p className="pair-note">{tr("[[decision]] への回答や [[pin:...]] で自動記録されます。")}</p>
                  ) : (
                    <ol className="m-decision-list">
                      {(chat.decisionLog ?? []).map((item, idx) => (
                        <li key={`${idx}:${item.slice(0, 16)}`} className="m-decision-item">
                          {editingDecisionIdx === idx ? (
                            <div className="m-decision-edit">
                              <input
                                value={editingDecisionText}
                                onChange={(e) => setEditingDecisionText(e.target.value)}
                              />
                              <button
                                className="banner-btn"
                                disabled={!hostOnline || !editingDecisionText.trim()}
                                onClick={() => {
                                  if (send({ type: "decision-log", chatId: chat.id, action: "edit", index: idx, text: editingDecisionText })) {
                                    setEditingDecisionIdx(null);
                                  }
                                }}
                              >
                                {tr("保存")}
                              </button>
                              <button className="banner-btn" onClick={() => setEditingDecisionIdx(null)}>✕</button>
                            </div>
                          ) : (
                            <div className="m-decision-row">
                              <span>{item}</span>
                              {hostOnline && (
                                <span className="m-decision-actions">
                                  <button
                                    className="banner-btn"
                                    onClick={() => { setEditingDecisionIdx(idx); setEditingDecisionText(item); }}
                                  >
                                    {tr("編集")}
                                  </button>
                                  <button
                                    className="banner-btn"
                                    onClick={() => {
                                      if (editingDecisionIdx === idx) setEditingDecisionIdx(null);
                                      send({ type: "decision-log", chatId: chat.id, action: "remove", index: idx });
                                    }}
                                  >
                                    {tr("削除")}
                                  </button>
                                </span>
                              )}
                            </div>
                          )}
                        </li>
                      ))}
                    </ol>
                  )}
                  {hostOnline && (
                    <div className="m-decision-add">
                      <input
                        value={decisionDraft}
                        placeholder={tr("確定事項を手動追加…")}
                        onChange={(e) => setDecisionDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && decisionDraft.trim()) {
                            if (send({ type: "decision-log", chatId: chat.id, action: "add", text: decisionDraft })) {
                              setDecisionDraft("");
                            }
                          }
                        }}
                      />
                      <button
                        className="banner-btn"
                        disabled={!decisionDraft.trim()}
                        onClick={() => {
                          if (!decisionDraft.trim()) return;
                          if (send({ type: "decision-log", chatId: chat.id, action: "add", text: decisionDraft })) {
                            setDecisionDraft("");
                          }
                        }}
                      >
                        {tr("追加")}
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div className="info-sheet-sec">
                <div className="info-sheet-head info-sheet-head-row">
                  <span>{tr("セッション管理")}</span>
                  {canResetAll && (
                    <button
                      className="banner-btn"
                      onClick={() => {
                        if (send({ type: "reset-sessions", chatId: chat.id, agentIds: memberIds })) {
                          toast(tr("待機中のセッションをリセットしました"));
                        }
                      }}
                    >
                      {tr("待機中を全員リセット")}
                    </button>
                  )}
                </div>
                <div className="m-session-list">
                  {memberIds.map((id) => {
                    const isBusy = busyAgents.includes(id);
                    const hasSession = sessionSet.has(id);
                    return (
                      <div key={id} className="m-session-row">
                        <span className="m-session-name">
                          <strong>{agentName(id)}</strong>
                          <small>{isBusy ? tr("応答中") : hasSession ? tr("セッションあり") : tr("未開始")}</small>
                        </span>
                        {hasSession && (
                          <button
                            className="banner-btn"
                            disabled={!hostOnline || isBusy}
                            onClick={() => {
                              if (send({ type: "reset-sessions", chatId: chat.id, agentIds: [id] })) {
                                toast(trf("{name} のセッションをリセットしました", { name: agentName(id) }));
                              }
                            }}
                          >
                            {tr("リセット")}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="sheet-actions">
                <button className="btn-deny" onClick={() => setShowInfo(false)}>{tr("閉じる")}</button>
              </div>
            </div>
          </div>
        );
      })()}

      {zoom && (
        <div className="zoom-bg" onClick={() => setZoom(null)}>
          <img className="zoom-img" src={zoom} alt="" />
        </div>
      )}
    </>
  );
}

/* ================= settings ================= */

function IconSizePicker() {
  const { name } = useIconSize();
  const opts: { id: IconSizeName; label: string }[] = [
    { id: "s", label: tr("小") },
    { id: "m", label: tr("標準") },
    { id: "l", label: tr("大") },
  ];
  return (
    <div className="seg">
      {opts.map((o) => (
        <button key={o.id} className={name === o.id ? "on" : ""} onClick={() => setIconSizeName(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

const PUSH_KINDS = [["waiting", "承認や確認が必要になったとき"], ["finished", "スレッドの応答が終わったとき"]] as const;

function PushSettings({ manager, toast }: { manager: MultiHostManager; toast: (s: string) => void }) {
  const [prefs, setPrefs] = useState(readPushPrefs);
  const [working, setWorking] = useState(false);
  const blocker = pushBlocker();

  useEffect(() => manager.onPushResult((ev) => {
    if (!ev.ok) toast(ev.error ?? tr("通知を登録できませんでした"));
  }), [manager, toast]);

  const run = (job: () => Promise<unknown>) => {
    setWorking(true);
    void job()
      .catch((e: unknown) => toast(e instanceof Error && e.message ? e.message : tr("通知を登録できませんでした")))
      .finally(() => { setPrefs(readPushPrefs()); setWorking(false); });
  };

  return (
    <section>
      <h2 className="sec-title">{tr("プッシュ通知")}</h2>
      <div className="card list-card">
        <label className="row">
          <div className="row-main">
            <strong>{tr("この端末に通知する")}</strong>
            <small>{blocker ?? tr("アプリを閉じていても届きます。デスクトップの AURQIS が前面にあるあいだは送りません。")}</small>
          </div>
          <span className="switch-wrap">
            <input
              type="checkbox"
              checked={!!prefs}
              disabled={working || (!prefs && !!blocker)}
              onChange={(e) => run(e.target.checked
                ? async () => {
                  if (await enablePush(manager) === 0) toast(tr("次にデスクトップへつながったときに登録します"));
                }
                : () => disablePush(manager))}
            />
          </span>
        </label>
        {prefs && PUSH_KINDS.map(([kind, label]) => (
          <label className="row" key={kind}>
            <div className="row-main"><strong>{tr(label)}</strong></div>
            <span className="switch-wrap">
              <input type="checkbox" checked={prefs[kind]} disabled={working} onChange={(e) => run(() => updatePush(manager, { [kind]: e.target.checked }))} />
            </span>
          </label>
        ))}
      </div>
      <p className="pair-note">
        {tr("通知はブラウザ提供元の配信サービスを通りますが、内容は暗号化され、この端末でしか読めません。")}
      </p>
    </section>
  );
}

function Settings({
  theme,
  setTheme,
  hosts,
  runtimes,
  manager,
  onAddHost,
  onRepairHost,
  toast,
}: {
  theme: string;
  setTheme: (t: string) => void;
  hosts: SavedHost[];
  runtimes: Record<string, HostRuntime>;
  manager: MultiHostManager;
  onAddHost: () => void;
  onRepairHost: (h: SavedHost) => void;
  toast: (s: string) => void;
}) {
  const overrides = useAvatarOverrides();
  const [selectedHostId, setSelectedHostId] = useState<string>(() => {
    const firstOnline = hosts.find((h) => runtimes[h.id]?.status === "online");
    return firstOnline?.id ?? hosts[0]?.id ?? "";
  });
  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});
  const [credDrafts, setCredDrafts] = useState<Record<string, string>>({});
  const [renamingHost, setRenamingHost] = useState<{ id: string; draft: string } | null>(null);

  const activeHost = hosts.find((h) => h.id === selectedHostId) ?? hosts[0] ?? null;
  const activeRt = activeHost ? runtimes[activeHost.id] : undefined;
  const activeOnline = activeRt?.status === "online";
  const agents = activeRt?.summary?.agents ?? [];

  const sendToSelected = (frame: Record<string, unknown>) => {
    if (!activeHost) return false;
    return manager.send(activeHost.id, frame);
  };

  return (
    <main className="scroll">
      <section>
        <div className="sec-head">
          <h2 className="sec-title">{tr("接続先デスクトップ")}</h2>
          <button className="mini-btn accent" onClick={onAddHost}>{tr("＋ デスクトップを追加")}</button>
        </div>
        <div className="card list-card">
          {hosts.map((h) => {
            const rt = runtimes[h.id];
            const status = rt?.status ?? (h.enabled ? "offline" : "disabled");
            const osLabel = formatOsLabel(rt?.hostInfo?.os ?? h.os);
            return (
              <div key={h.id} className="host-set-block">
                <div className="row">
                  <span className={`dot ${hostDotClass(status)}`} />
                  <div className="row-main">
                    <div className="row-title-line">
                      <strong>{h.name}</strong>
                      {osLabel && <span className="os-badge">{osLabel}</span>}
                    </div>
                    <small>{hostStatusLabel(status)} ・ {h.wsUrl}</small>
                    <small>{trf("端末名：{v}", { v: h.deviceName })}</small>
                  </div>
                  <label className="switch-wrap" title={h.enabled ? tr("接続を有効") : tr("無効")}>
                    <input
                      type="checkbox"
                      checked={h.enabled}
                      onChange={(e) => manager.setHostEnabled(h.id, e.target.checked)}
                    />
                  </label>
                </div>
                {rt?.error && status !== "online" && (
                  <p className="host-card-err">{rt.error}</p>
                )}
                <div className="host-set-actions">
                  {(status === "offline" || status === "kicked") && (
                    <button className="mini-btn" onClick={() => manager.reconnectHost(h.id)}>{tr("再接続")}</button>
                  )}
                  {status === "auth-error" && (
                    <button className="mini-btn danger" onClick={() => onRepairHost(h)}>{tr("再ペアリング")}</button>
                  )}
                  <button
                    className="mini-btn"
                    onClick={() => setRenamingHost({ id: h.id, draft: h.name })}
                  >
                    {tr("名前変更")}
                  </button>
                  <button
                    className="mini-btn danger"
                    onClick={() => {
                      if (window.confirm(trf("「{name}」のペアリング設定を削除しますか？", { name: h.name }))) {
                        manager.removeHost(h.id);
                        void rotatePush(manager).catch(() => undefined);
                        toast(trf("「{name}」を削除しました", { name: h.name }));
                      }
                    }}
                  >
                    {tr("削除")}
                  </button>
                </div>
              </div>
            );
          })}
          {hosts.length === 0 && (
            <div className="row"><div className="row-main"><small>{tr("デスクトップはまだ登録されていません")}</small></div></div>
          )}
        </div>
      </section>

      <section>
        <h2 className="sec-title">{tr("テーマ")}</h2>
        <div className="card list-card theme-grid">
          {THEMES.map((t) => (
            <button
              key={t.id}
              className={`theme-item ${theme === t.id ? "on" : ""}`}
              data-sw={t.id}
              onClick={() => setTheme(t.id)}
            >
              <span className="swatch" />
              <span>{tr(t.name)}</span>
            </button>
          ))}
        </div>
      </section>

      <section>
        <h2 className="sec-title">{tr("表示")}</h2>
        <div className="card list-card">
          <div className="row">
            <div className="row-main">
              <strong>{tr("エージェントのアイコンサイズ")}</strong>
              <small>{tr("チャットや一覧のアイコンの大きさ")}</small>
            </div>
            <IconSizePicker />
          </div>
          <div className="row">
            <div className="row-main">
              <strong>{tr("表示言語")}</strong>
            </div>
            <select aria-label={tr("表示言語")} value={readLangPref()} onChange={(e) => saveLangPref(e.target.value as LangPref)}>
              <option value="auto">{tr("端末の設定に合わせる")}</option>
              <option value="ja">日本語</option>
              <option value="en">English</option>
            </select>
          </div>
        </div>
      </section>

      <PushSettings manager={manager} toast={toast} />

      <section>
        <h2 className="sec-title">{tr("エージェント設定")}</h2>
        {hosts.length > 0 && (
          <div className="host-pills settings-host-pills">
            {hosts.map((h) => {
              const st = runtimes[h.id]?.status ?? "offline";
              return (
                <button
                  key={h.id}
                  className={`host-pill ${activeHost?.id === h.id ? "on" : ""}`}
                  onClick={() => setSelectedHostId(h.id)}
                >
                  <span className={`dot ${hostDotClass(st)}`} />
                  <span>{h.name}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className="card list-card">
          {agents.map((a) => {
            const selModel = (a.models ?? []).find((m) => m.id === a.model) ?? (a.models ?? [])[0];
            const efforts = selModel?.efforts ?? [];
            const keyPrefix = `${activeHost?.id ?? ""}:${a.id}`;
            return (
              <div key={keyPrefix} className="agent-block">
                <div className="row">
                  <Avatar
                    agentId={a.id}
                    name={a.name}
                    avatars={activeRt?.avatars}
                    frames={activeRt?.avatarFrames}
                    agents={activeRt?.summary?.agents}
                  />
                  <div className="row-main">
                    <strong>{a.name}</strong>
                    <small>@{a.id}</small>
                    <div className="row-actions">
                      <label className="mini-btn">
                        {tr("アイコン変更")}
                        <input
                          type="file"
                          accept="image/*"
                          hidden
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void applyAvatarFile(a.id, f);
                            e.target.value = "";
                          }}
                        />
                      </label>
                      {overrides[a.id] && (
                        <button className="mini-btn" onClick={() => setAvatarOverride(a.id, null)}>
                          {tr("既定に戻す")}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                <div className="agent-set">
                  <label className="set-row">
                    <span>{tr("有効")}</span>
                    <input
                      type="checkbox"
                      checked={!a.off}
                      disabled={!activeOnline}
                      onChange={(e) => sendToSelected({ type: "agent-settings", agentId: a.id, off: !e.target.checked })}
                    />
                  </label>
                  <div className="set-row">
                    <span>{tr("表示名")}</span>
                    <input
                      type="text"
                      value={nameDrafts[keyPrefix] ?? (a.baseName && a.name !== a.baseName ? a.name : "")}
                      placeholder={a.baseName ?? a.name}
                      disabled={!activeOnline}
                      onChange={(e) => setNameDrafts((p) => ({ ...p, [keyPrefix]: e.target.value }))}
                    />
                    <button
                      className="mini-btn"
                      disabled={!activeOnline || nameDrafts[keyPrefix] === undefined}
                      onClick={() => {
                        sendToSelected({ type: "agent-settings", agentId: a.id, name: nameDrafts[keyPrefix] ?? "" });
                        setNameDrafts((p) => { const n = { ...p }; delete n[keyPrefix]; return n; });
                      }}
                    >
                      {tr("保存")}
                    </button>
                  </div>
                  {(a.models ?? []).length > 0 && (
                    <div className="set-row">
                      <span>{tr("モデル")}</span>
                      <select
                        value={a.model ?? ""}
                        disabled={!activeOnline}
                        onChange={(e) => sendToSelected({ type: "agent-settings", agentId: a.id, model: e.target.value || null, effort: null })}
                      >
                        <option value="">{tr("アダプター既定")}</option>
                        {(a.models ?? []).map((m) => (
                          <option key={m.id} value={m.id}>{m.label || m.id}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  {efforts.length > 0 && (
                    <div className="set-row">
                      <span>effort</span>
                      <select
                        value={a.effort ?? selModel?.defaultEffort ?? efforts[0]}
                        disabled={!activeOnline}
                        onChange={(e) => sendToSelected({ type: "agent-settings", agentId: a.id, effort: e.target.value })}
                      >
                        {efforts.map((e2) => (
                          <option key={e2} value={e2}>{e2}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="set-row">
                    <span>{tr("承認")}</span>
                    <select
                      value={a.approval ?? "ask"}
                      disabled={!activeOnline}
                      onChange={(e) => sendToSelected({ type: "agent-settings", agentId: a.id, approval: e.target.value })}
                    >
                      <option value="ask">{tr("毎回確認")}</option>
                      <option value="auto-files">{tr("ファイル変更は自動")}</option>
                      <option value="auto-all">{tr("すべて自動")}</option>
                    </select>
                  </div>
                  {(a.credentials ?? []).map((c) => {
                    const ck = `${keyPrefix}:${c.key}`;
                    return (
                      <div className="set-row" key={c.key}>
                        <span>{c.label || c.key}</span>
                        <input
                          type={c.secret ? "password" : "text"}
                          value={credDrafts[ck] ?? ""}
                          placeholder={c.set ? tr("設定済み（変更時のみ入力）") : tr("未設定")}
                          disabled={!activeOnline}
                          onChange={(e) => setCredDrafts((p) => ({ ...p, [ck]: e.target.value }))}
                        />
                        <button
                          className="mini-btn"
                          disabled={!activeOnline || !(credDrafts[ck] ?? "").trim()}
                          onClick={() => {
                            sendToSelected({
                              type: "adapter-credentials",
                              agentId: a.id,
                              values: { [c.key]: (credDrafts[ck] ?? "").trim() },
                            });
                            setCredDrafts((p) => { const n = { ...p }; delete n[ck]; return n; });
                            toast(tr("認証情報を送信しました"));
                          }}
                        >
                          {tr("保存")}
                        </button>
                        {c.set && (
                          <button
                            className="mini-btn"
                            disabled={!activeOnline}
                            onClick={() => {
                              sendToSelected({ type: "adapter-credentials", agentId: a.id, values: { [c.key]: "" } });
                              toast(tr("認証情報を削除しました"));
                            }}
                          >
                            {tr("削除")}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
          {agents.length === 0 && (
            <div className="row">
              <div className="row-main">
                <small>{activeOnline ? tr("エージェントがありません") : tr("オンラインのデスクトップを選ぶとエージェント設定を変更できます")}</small>
              </div>
            </div>
          )}
        </div>
        <p className="pair-note">
          {tr("エージェント設定は選択したデスクトップと同期されます。APIキーの値はデスクトップ側にだけ保存され、ここには設定済みかどうかだけが表示されます。")}
        </p>
      </section>

      <section>
        <h2 className="sec-title">{tr("このアプリについて")}</h2>
        <div className="card list-card">
          <div className="row">
            <div className="row-main">
              <strong>{tr("AURQIS モバイル")}</strong>
              <small>{tr("バージョン 1.0.0（Tailnet マルチデスクトップ直接接続対応）")}</small>
            </div>
          </div>
        </div>
      </section>

      {renamingHost && (
        <div className="sheet-bg" onClick={() => setRenamingHost(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h3 className="sheet-title">{tr("デスクトップ名の変更")}</h3>
            <input
              className="pair-input rename-input"
              value={renamingHost.draft}
              onChange={(e) => setRenamingHost({ ...renamingHost, draft: e.target.value })}
              maxLength={60}
              autoFocus
            />
            <div className="sheet-actions">
              <button className="btn-deny" onClick={() => setRenamingHost(null)}>{tr("キャンセル")}</button>
              <button
                className="btn-allow"
                disabled={!renamingHost.draft.trim()}
                onClick={() => {
                  manager.renameHost(renamingHost.id, renamingHost.draft);
                  setRenamingHost(null);
                  toast(tr("名前を変更しました"));
                }}
              >
                {tr("保存")}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

/* ================= side nav drawer ================= */

function SideNav({
  hosts,
  runtimes,
  selection,
  tab,
  onOpenDm,
  onOpenChat,
  onNewThread,
  onAddHost,
  onTab,
  onChatMenu,
}: {
  hosts: SavedHost[];
  runtimes: Record<string, HostRuntime>;
  selection: HostSelection | null;
  tab: "home" | "chat" | "settings";
  onOpenDm: (hostId: string, agentId: string) => void;
  onOpenChat: (hostId: string, chatId: string) => void;
  onNewThread: (preferredHostId?: string) => void;
  onAddHost: () => void;
  onTab: (t: "home" | "chat" | "settings") => void;
  onChatMenu: (hostId: string, c: PeerChat) => void;
}) {
  const [closedHosts, setClosedHosts] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem("aurqis2-m-drawer-hosts") ?? "[]") as string[]; }
    catch { return []; }
  });
  const [closedSub, setClosedSub] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem("aurqis2-m-drawer-closed") ?? "[]") as string[]; }
    catch { return []; }
  });

  const toggleHost = (id: string) => {
    setClosedHosts((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      try { localStorage.setItem("aurqis2-m-drawer-hosts", JSON.stringify(next)); } catch { /* noop */ }
      return next;
    });
  };

  const toggleSub = (key: string) => {
    setClosedSub((prev) => {
      const next = prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key];
      try { localStorage.setItem("aurqis2-m-drawer-closed", JSON.stringify(next)); } catch { /* noop */ }
      return next;
    });
  };

  const onlineCount = hosts.filter((h) => runtimes[h.id]?.status === "online").length;

  return (
    <>
      <div className="drawer-head">
        <span className="logo">A</span>
        <div className="topbar-title">
          <strong>AURQIS</strong>
          <small>{hosts.length === 0 ? tr("未接続") : onlineCount > 0 ? trf("{online}/{n} 台接続中", { online: onlineCount, n: hosts.length }) : tr("すべてオフライン")}</small>
        </div>
      </div>

      <div className="drawer-list">
        <button className="drawer-row drawer-new" onClick={() => onNewThread()}>
          <span className="drawer-row-main">
            <strong>{tr("＋ 新規スレッド")}</strong>
            <small>{tr("デスクトップとプロジェクトを選択")}</small>
          </span>
        </button>
        <button className="drawer-row drawer-new" onClick={onAddHost}>
          <span className="drawer-row-main">
            <strong>{tr("＋ デスクトップを追加")}</strong>
            <small>{tr("新しいマシンをペアリング")}</small>
          </span>
        </button>
      </div>

      {hosts.map((h) => {
        const rt = runtimes[h.id];
        const status = rt?.status ?? (h.enabled ? "offline" : "disabled");
        const hostOpen = !closedHosts.includes(h.id);
        const summary = rt?.summary;
        const agents = (summary?.agents ?? []).filter((a) => !a.off);
        const shared = (summary?.chats ?? []).filter((c) => !c.dmAgent && !c.archived);
        const groups = groupByProject(shared, summary?.projects ?? []);
        const dmOpen = !closedSub.includes(`${h.id}:agents`);

        return (
          <div key={h.id} className="drawer-host-block">
            <h3 className="drawer-sec drawer-host-sec clickable" onClick={() => toggleHost(h.id)}>
              <span className="drawer-host-title">
                <span className={`dot ${hostDotClass(status)}`} />
                <span>🖥 {h.name}</span>
              </span>
              <span className="chev">{hostOpen ? "▾" : "▸"}</span>
            </h3>

            {hostOpen && (
              <>
                {agents.length > 0 && (
                  <>
                    <h4 className="drawer-subsec clickable" onClick={() => toggleSub(`${h.id}:agents`)}>
                      {tr("エージェント")}{" "}<span className="chev">{dmOpen ? "▾" : "▸"}</span>
                    </h4>
                    {dmOpen && (
                      <div className="drawer-list">
                        {agents.map((a) => {
                          const hasDm = (summary?.chats ?? []).some((c) => c.dmAgent === a.id && !c.archived);
                          const isBusy = (summary?.chats ?? []).some((c) => (c.busyAgents ?? []).includes(a.id));
                          return (
                            <button
                              key={`${h.id}:dm:${a.id}`}
                              className="drawer-row"
                              onClick={() => onOpenDm(h.id, a.id)}
                            >
                              <Avatar agentId={a.id} name={a.name} avatars={rt?.avatars} frames={rt?.avatarFrames} agents={rt?.summary?.agents} />
                              <span className="drawer-row-main">
                                <strong>{a.name}</strong>
                                <small>{hasDm ? tr("DMを開く") : tr("DMを始める")}</small>
                              </span>
                              {isBusy && <span className="dot on" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}

                {groups.map((g) => {
                  const key = `${h.id}:${g.project?.id ?? "none"}`;
                  const open = !closedSub.includes(key);
                  return (
                    <div key={key}>
                      <h4 className="drawer-subsec clickable" onClick={() => toggleSub(key)}>
                        {g.project ? `📁 ${g.project.name}` : tr("プロジェクトなし")}{" "}
                        <span className="chev">{open ? "▾" : "▸"}</span>
                      </h4>
                      {open && (
                        <div className="drawer-list">
                          {g.chats.map((c) => {
                            const isActive = selection?.hostId === h.id && selection.chatId === c.id;
                            return (
                              <div
                                key={`${h.id}:${c.id}`}
                                className={`drawer-row ${isActive ? "on" : ""}`}
                                onClick={() => onOpenChat(h.id, c.id)}
                              >
                                <span className="drawer-row-main">
                                  <strong>{c.title}</strong>
                                  <small>{trf("参加者 {n} 人", { n: c.participants.length })}</small>
                                </span>
                                <StatusChip chat={c} list />
                                {c.pending > 0 && <span className="unread">{c.pending}</span>}
                                <button
                                  className="row-dots"
                                  aria-label={tr("スレッドの操作")}
                                  onClick={(e) => { e.stopPropagation(); onChatMenu(h.id, c); }}
                                >
                                  …
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </div>
        );
      })}

      <h3 className="drawer-sec">{tr("メニュー")}</h3>
      <div className="drawer-list">
        <button className={`drawer-row ${!selection && tab === "home" ? "on" : ""}`} onClick={() => onTab("home")}>
          <span className="drawer-row-main"><strong>{tr("ホーム")}</strong></span>
        </button>
        <button className={`drawer-row ${!selection && tab === "chat" ? "on" : ""}`} onClick={() => onTab("chat")}>
          <span className="drawer-row-main"><strong>{tr("チャット")}</strong></span>
        </button>
        <button className={`drawer-row ${!selection && tab === "settings" ? "on" : ""}`} onClick={() => onTab("settings")}>
          <span className="drawer-row-main"><strong>{tr("設定")}</strong></span>
        </button>
      </div>
    </>
  );
}

/* ================= app root ================= */

function App() {
  const [manager] = useState(() => new MultiHostManager());
  const { hosts, runtimes } = useSyncExternalStore(manager.subscribe, manager.getSnapshot);

  const [tab, setTab] = useState<"home" | "chat" | "settings">("home");
  const [selection, setSelection] = useState<HostSelection | null>(null);
  const [toastMsg, setToastMsg] = useState("");
  const toastTimerRef = useRef<number | null>(null);
  const [theme, setThemeState] = useState(() => localStorage.getItem("aurqis2-mobile-theme") ?? "dark");
  const [drawer, setDrawer] = useState(false);
  const [legacyVisible, setLegacyVisible] = useState(() => hasLegacyRelayCreds());

  const [initialHashPrefill] = useState<HashPairPrefill | null>(() => extractHashPairPrefill());
  const [pairSheet, setPairSheet] = useState<HashPairPrefill | null>(() =>
    hosts.length > 0 ? initialHashPrefill : null,
  );
  const [inlinePrefill, setInlinePrefill] = useState<HashPairPrefill | null>(() =>
    hosts.length === 0 ? initialHashPrefill : null,
  );

  const [creating, setCreating] = useState<{ open: boolean; hostId?: string }>({ open: false });
  const [chatMenu, setChatMenu] = useState<{ hostId: string; chat: PeerChat; mode: "menu" | "rename" | "del" } | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const [pendingDm, setPendingDm] = useState<{ hostId: string; agentId: string } | null>(null);
  const [pendingCreate, setPendingCreate] = useState<{
    hostId: string;
    requestId: string;
    knownIds: Set<string>;
  } | null>(null);
  const pendingCreateRef = useRef(pendingCreate);
  pendingCreateRef.current = pendingCreate;

  const toast = useCallback((s: string) => {
    setToastMsg(s);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(""), 2600);
  }, []);

  const setTheme = (t: string) => {
    setThemeState(t);
    try { localStorage.setItem("aurqis2-mobile-theme", t); } catch { /* noop */ }
  };

  useEffect(() => {
    if (theme === "dark") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  // Start concurrent WebSocket connections for all enabled hosts.
  useEffect(() => {
    const stopPushSync = startPushSync(manager);
    manager.start();
    const unsubCreated = manager.onChatCreated((ev) => {
      const cur = pendingCreateRef.current;
      if (!cur || cur.hostId !== ev.hostId) return;
      if (ev.requestId && cur.requestId && ev.requestId !== cur.requestId) return;
      setPendingCreate(null);
      setSelection({ hostId: ev.hostId, chatId: ev.chatId });
      setTab("chat");
    });
    return () => {
      unsubCreated();
      stopPushSync();
      manager.destroy();
    };
  }, [manager]);

  // Handle #u=...&c=...&n=... links clicked while app is already open.
  useEffect(() => {
    const onHash = () => {
      const pre = extractHashPairPrefill();
      if (!pre) return;
      if (manager.getSnapshot().hosts.length === 0) setInlinePrefill(pre);
      else setPairSheet(pre);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [manager]);

  // A tapped notification names the desktop by its own id, not by this phone's entry for it.
  useEffect(() => {
    const open = (req: OpenRequest | null) => {
      const host = req && manager.getSnapshot().hosts.find((h) => h.hostId === req.hostId);
      if (!host) return;
      setDrawer(false);
      setSelection({ hostId: host.id, chatId: req.chatId });
      setTab("chat");
    };
    open(takeOpenRequest());
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; hostId?: unknown; chatId?: unknown } | null;
      if (d?.type === "open-chat" && typeof d.hostId === "string" && typeof d.chatId === "string") open({ hostId: d.hostId, chatId: d.chatId });
    };
    navigator.serviceWorker?.addEventListener("message", onMessage);
    return () => navigator.serviceWorker?.removeEventListener("message", onMessage);
  }, [manager]);

  // Keep manager's chat.subscribe / chat.unsubscribe synced with active selection.
  useEffect(() => {
    manager.setActiveChat(selection);
  }, [manager, selection]);

  // Clear active selection if host was removed.
  useEffect(() => {
    if (selection && !hosts.some((h) => h.id === selection.hostId)) {
      setSelection(null);
    }
  }, [hosts, selection]);

  // Resolve pending DM creation once summary arrives.
  useEffect(() => {
    if (!pendingDm) return;
    const rt = runtimes[pendingDm.hostId];
    const dm = rt?.summary?.chats.find((c) => c.dmAgent === pendingDm.agentId && !c.archived);
    if (dm) {
      setSelection({ hostId: pendingDm.hostId, chatId: dm.id });
      setTab("chat");
      setPendingDm(null);
    }
  }, [pendingDm, runtimes]);

  // Fallback for thread creation if chat.created frame arrived before summary or without requestId.
  useEffect(() => {
    if (!pendingCreate) return;
    const rt = runtimes[pendingCreate.hostId];
    const chats = rt?.summary?.chats ?? [];
    const fresh = chats.find((c) => !c.dmAgent && !pendingCreate.knownIds.has(c.id));
    if (fresh) {
      setSelection({ hostId: pendingCreate.hostId, chatId: fresh.id });
      setTab("chat");
      setPendingCreate(null);
    }
  }, [pendingCreate, runtimes]);

  const openChat = (hostId: string, chatId: string) => {
    setDrawer(false);
    setSelection({ hostId, chatId });
    setTab("chat");
  };

  const openAgentDm = (hostId: string, agentId: string) => {
    setDrawer(false);
    const rt = runtimes[hostId];
    const dm = rt?.summary?.chats.find((c) => c.dmAgent === agentId && !c.archived);
    if (dm) {
      setSelection({ hostId, chatId: dm.id });
      setTab("chat");
      return;
    }
    if (rt?.status !== "online") {
      toast(tr("このデスクトップはオフラインのため DM を作成できません"));
      return;
    }
    if (manager.send(hostId, { type: "open-dm", agentId })) {
      setPendingDm({ hostId, agentId });
      toast(tr("DMを作成しています…"));
    } else {
      toast(tr("デスクトップに接続できていません"));
    }
  };

  const createThread = (hostId: string, projectId: string | null) => {
    setCreating({ open: false });
    setDrawer(false);
    const rt = runtimes[hostId];
    if (rt?.status !== "online") {
      toast(tr("デスクトップがオフラインのため作成できません"));
      return;
    }
    const requestId = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const knownIds = new Set((rt.summary?.chats ?? []).map((c) => c.id));
    if (manager.send(hostId, { type: "create-chat", projectId, requestId })) {
      setPendingCreate({ hostId, requestId, knownIds });
      toast(tr("スレッドを作成しています…"));
    } else {
      toast(tr("送信できませんでした（接続を確認してください）"));
    }
  };

  const openChatMenu = (hostId: string, chat: PeerChat) => {
    setChatMenu({ hostId, chat, mode: "menu" });
  };

  const openRepairFor = (h: SavedHost) => {
    setPairSheet({ wsUrl: h.wsUrl, code: "", name: h.name });
  };

  const dismissLegacy = () => {
    dismissLegacyRelayNotice();
    setLegacyVisible(false);
  };

  const activeHost = selection ? hosts.find((h) => h.id === selection.hostId) ?? null : null;
  const activeRt = activeHost ? runtimes[activeHost.id] : undefined;
  const activeChat =
    selection && activeRt?.summary
      ? activeRt.summary.chats.find((c) => c.id === selection.chatId) ?? null
      : null;

  const activeAgentName = useMemo(() => {
    const map = new Map((activeRt?.summary?.agents ?? []).map((a) => [a.id, a.name]));
    return (id: string) => map.get(id) ?? id;
  }, [activeRt?.summary?.agents]);

  const onlineCount = hosts.filter((h) => runtimes[h.id]?.status === "online").length;
  const headerChipLabel =
    hosts.length === 0
      ? tr("未登録")
      : onlineCount > 0
        ? trf("{online}/{n} 接続中", { online: onlineCount, n: hosts.length })
        : tr("すべてオフライン");

  if (hosts.length === 0) {
    return (
      <div className="app narrow">
        <header className="topbar">
          <span className="logo">A</span>
          <div className="topbar-title">
            <strong>{tr("デスクトップを追加")}</strong>
            <small>AURQIS</small>
          </div>
        </header>
        <main className="scroll">
          {legacyVisible && <LegacyMigrationNotice onDismiss={dismissLegacy} />}
          <section className="card pair-card">
            <h2 className="sec-title">{tr("デスクトップとペアリング")}</h2>
            <PairHostForm
              initialPrefill={inlinePrefill}
              manager={manager}
              onSuccess={(saved) => {
                setInlinePrefill(null);
                toast(trf("「{name}」とペアリングしました", { name: saved.name }));
              }}
            />
          </section>
          <p className="foot-note">
            {tr("複数台のデスクトップを登録すると、ホームやサイドバーに統合して表示できます。オフライン中も最後に受信したスレッドを確認できます。")}
          </p>
        </main>
        {toastMsg && <div className="toast">{toastMsg}</div>}
      </div>
    );
  }

  return (
    <div className="app">
      <div className="shell">
        <aside className="side">
          <SideNav
            hosts={hosts}
            runtimes={runtimes}
            selection={selection}
            tab={tab}
            onOpenDm={openAgentDm}
            onOpenChat={openChat}
            onNewThread={(hostId) => setCreating({ open: true, hostId })}
            onAddHost={() => setPairSheet({ wsUrl: "", code: "", name: "" })}
            onTab={(t) => { setSelection(null); setTab(t); }}
            onChatMenu={openChatMenu}
          />
        </aside>

        <div className="pane">
          {activeHost && activeRt && activeChat ? (
            <ThreadView
              key={`${activeHost.id}:${activeChat.id}`}
              host={activeHost}
              rt={activeRt}
              chat={activeChat}
              back={() => setSelection(null)}
              send={(f) => manager.send(activeHost.id, f)}
              agentName={activeAgentName}
              toast={toast}
              onReconnect={() => manager.reconnectHost(activeHost.id)}
              onRepair={() => openRepairFor(activeHost)}
            />
          ) : (
            <>
              <header className="topbar">
                <button className="burger" onClick={() => setDrawer(true)} aria-label={tr("メニュー")}>
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                    <path d="M4 7h16" />
                    <path d="M4 12h16" />
                    <path d="M4 17h16" />
                  </svg>
                </button>
                <span className="logo">A</span>
                <div className="topbar-title">
                  <strong>{tab === "home" ? tr("ホーム") : tab === "chat" ? tr("チャット") : tr("設定")}</strong>
                  <small>AURQIS</small>
                </div>
                <span className={`preview-chip ${onlineCount > 0 ? "on" : ""}`}>{headerChipLabel}</span>
              </header>

              {tab === "home" && (
                <Home
                  hosts={hosts}
                  runtimes={runtimes}
                  legacyVisible={legacyVisible}
                  onDismissLegacy={dismissLegacy}
                  onAddHost={() => setPairSheet({ wsUrl: "", code: "", name: "" })}
                  onRepairHost={openRepairFor}
                  onReconnectHost={(id) => manager.reconnectHost(id)}
                  onEnableHost={(id) => manager.setHostEnabled(id, true)}
                  goThread={openChat}
                  onOpenDm={openAgentDm}
                />
              )}

              {tab === "chat" && (
                <ThreadList
                  hosts={hosts}
                  runtimes={runtimes}
                  goThread={openChat}
                  onNewThread={(hostId) => setCreating({ open: true, hostId })}
                  onChatMenu={openChatMenu}
                  onReconnectHost={(id) => manager.reconnectHost(id)}
                />
              )}

              {tab === "settings" && (
                <Settings
                  theme={theme}
                  setTheme={setTheme}
                  hosts={hosts}
                  runtimes={runtimes}
                  manager={manager}
                  onAddHost={() => setPairSheet({ wsUrl: "", code: "", name: "" })}
                  onRepairHost={openRepairFor}
                  toast={toast}
                />
              )}
            </>
          )}
        </div>
      </div>

      {drawer && (
        <div className="drawer-bg" onClick={() => setDrawer(false)}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <SideNav
              hosts={hosts}
              runtimes={runtimes}
              selection={selection}
              tab={tab}
              onOpenDm={openAgentDm}
              onOpenChat={openChat}
              onNewThread={(hostId) => { setDrawer(false); setCreating({ open: true, hostId }); }}
              onAddHost={() => { setDrawer(false); setPairSheet({ wsUrl: "", code: "", name: "" }); }}
              onTab={(t) => { setDrawer(false); setSelection(null); setTab(t); }}
              onChatMenu={(hostId, c) => { setDrawer(false); openChatMenu(hostId, c); }}
            />
          </aside>
        </div>
      )}

      <TabBar active={activeChat ? "chat" : tab} onSelect={(t) => { setSelection(null); setTab(t); }} />

      {creating.open && (
        <NewThreadSheet
          hosts={hosts}
          runtimes={runtimes}
          initialHostId={creating.hostId}
          onPick={createThread}
          onClose={() => setCreating({ open: false })}
        />
      )}

      {pairSheet && (
        <div className="sheet-bg" onClick={() => setPairSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h3 className="sheet-title">{tr("デスクトップを追加・ペアリング")}</h3>
            <PairHostForm
              initialPrefill={pairSheet}
              manager={manager}
              onSuccess={(saved) => {
                setPairSheet(null);
                toast(trf("「{name}」とペアリングしました", { name: saved.name }));
              }}
              onCancel={() => setPairSheet(null)}
            />
          </div>
        </div>
      )}

      {chatMenu && (
        <div className="sheet-bg" onClick={() => setChatMenu(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            {chatMenu.mode === "menu" && (
              <>
                <h3 className="sheet-title">{chatMenu.chat.title}</h3>
                <div className="sheet-list">
                  <button
                    className="sheet-item"
                    onClick={() => { setRenameDraft(chatMenu.chat.title); setChatMenu({ ...chatMenu, mode: "rename" }); }}
                  >
                    <strong>{tr("✏️ 名前を変更")}</strong>
                  </button>
                  <button
                    className="sheet-item danger-item"
                    onClick={() => setChatMenu({ ...chatMenu, mode: "del" })}
                  >
                    <strong>{tr("🗑 削除")}</strong>
                  </button>
                </div>
                <button className="btn-deny sheet-cancel" onClick={() => setChatMenu(null)}>{tr("キャンセル")}</button>
              </>
            )}
            {chatMenu.mode === "rename" && (
              <>
                <h3 className="sheet-title">{tr("スレッドの名前変更")}</h3>
                <input
                  className="pair-input rename-input"
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  maxLength={120}
                  autoFocus
                />
                <div className="sheet-actions">
                  <button className="btn-deny" onClick={() => setChatMenu({ ...chatMenu, mode: "menu" })}>{tr("戻る")}</button>
                  <button
                    className="btn-allow"
                    disabled={!renameDraft.trim() || runtimes[chatMenu.hostId]?.status !== "online"}
                    onClick={() => {
                      if (manager.send(chatMenu.hostId, { type: "rename-chat", chatId: chatMenu.chat.id, title: renameDraft.trim() })) {
                        toast(tr("名前を変更しました"));
                        setChatMenu(null);
                      } else {
                        toast(tr("送信できませんでした（接続を確認してください）"));
                      }
                    }}
                  >
                    {tr("保存")}
                  </button>
                </div>
              </>
            )}
            {chatMenu.mode === "del" && (
              <>
                <h3 className="sheet-title">{tr("スレッドを削除")}</h3>
                <p className="pair-note">
                  {trf("「{title}」を削除します。参加エージェントのセッションも終了します。この操作は取り消せません。", { title: chatMenu.chat.title })}
                </p>
                <div className="sheet-actions">
                  <button className="btn-deny" onClick={() => setChatMenu({ ...chatMenu, mode: "menu" })}>{tr("戻る")}</button>
                  <button
                    className="btn-danger-solid"
                    disabled={runtimes[chatMenu.hostId]?.status !== "online"}
                    onClick={() => {
                      if (manager.send(chatMenu.hostId, { type: "delete-chat", chatId: chatMenu.chat.id })) {
                        if (selection?.hostId === chatMenu.hostId && selection.chatId === chatMenu.chat.id) {
                          setSelection(null);
                        }
                        toast(tr("削除しました"));
                        setChatMenu(null);
                      } else {
                        toast(tr("送信できませんでした（接続を確認してください）"));
                      }
                    }}
                  >
                    {tr("削除する")}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
}

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("./sw.js").catch(() => undefined);
  });
}

document.documentElement.lang = currentLang();
createRoot(document.getElementById("root")!).render(<App />);
