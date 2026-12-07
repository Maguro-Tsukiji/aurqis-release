import React from "react";
import { NewRightTab } from "./NewRightTab";
import { McpAppPane } from "./McpAppPane";
import { BrowserPane } from "./BrowserPane";
import type { OpenProjectFile } from "../project-files";
import { ReviewPatchDetail, type ReviewDestination } from "./ReviewDiff";
import type { GitText } from "../hooks/useGitDiff";
import { t, currentLang } from "../i18n";
import { openContextMenu, type ContextMenuItem } from "../context-menu";
import { cacheHitRate, EMPTY_USAGE, groupUsage, type UsageTotal } from "../usage";
import { summarizeContextEfficiency } from "../context-efficiency";
import { parsePorcelainFilePath } from "../tab-actions";
import { reduceRightTabs } from "../right-tabs";
import type { PeerAgent, PeerChat, RemotePeerConfig, RemotePeerRuntime } from "../remote/types";
import type {
  AdapterInfo,
  AppModal,
  AvatarFrame,
  ChatThread,
  GitHubIssue,
  GitHubOverview,
  GitHubPr,
  Msg,
  RightTabKind,
  UiState,
} from "../types";
import {
  ALL_RIGHT_TABS,
  adapterIdOf,
  browserTabIdOf,
  copyTextWithToast,
  nowTime,
  openExternalUrl,
  openFolderWithToast,
  openLocalPathWithToast,
  prNumberFromUrl,
  rightTabLabel,
} from "../helpers";
import { AgentAvatar, BrowserActionIco, ExternalLinkIco, RightTabIco } from "./Icons";
import { resolveRemoteAvatars } from "../remote/avatars";

const ProjectFilePane = React.lazy(() => import("./ProjectFilesPane").then(m => ({ default: m.ProjectFilePane })));
const ProjectFilesPane = React.lazy(() => import("./ProjectFilesPane").then(m => ({ default: m.ProjectFilesPane })));
const ConversationOverview = React.lazy(() => import("./ConversationOverview").then(m => ({ default: m.ConversationOverview })));
const GitReviewWorkspace = React.lazy(() => import("./GitReviewWorkspace").then(m => ({ default: m.GitReviewWorkspace })));

function BrowserTabContent(props: React.ComponentProps<typeof BrowserPane>) {
  const [visited, setVisited] = React.useState(props.active);
  React.useLayoutEffect(() => {
    if (props.active) setVisited(true);
  }, [props.active]);
  if (!props.active && !visited) return null;
  return (
    <div className="browser-tab-content" hidden={!props.active}>
      <BrowserPane {...props} />
    </div>
  );
}

function CacheHitRate({ usage, adapterName }: { usage: UsageTotal; adapterName?: string }) {
  const rate = cacheHitRate(usage);
  const percentage = rate === null ? t("未計測") : rate.toLocaleString(currentLang(), { style: "percent", maximumFractionDigits: 1 });
  return (
    <div className="usage-tok-total" title={t("キャッシュ読み取り数を報告した入力トークンのみで計算します")}>
      <span>{t("キャッシュヒット率")}{adapterName ? ` · ${adapterName}` : ""}</span>
      <b>{percentage}</b>
    </div>
  );
}

export interface RightPaneProps {
  openProjectFile: OpenProjectFile;
  openBrowserUrl: (url: string) => void;
  navigateBrowserTab: (id: string, url: string) => void;
  attachScreenshot?: (file: File) => Promise<void>;
  setBrowserTabTitle: (id: string, expectedUrl: string, title: string) => void;
  moveBrowserHistory: (id: string, delta: -1 | 1) => void;
  dragging: boolean;
  ui: UiState;
  setUi: (action: React.SetStateAction<UiState>) => void;
  adapters: AdapterInfo[];
  adapterIcons: Record<string, string>;
  displayAvatars: Record<string, string>;
  avatarFrames: Record<string, AvatarFrame>;
  isRemoteActive: boolean;
  activeRemotePeer: RemotePeerConfig | null;
  activeRemoteRuntime: RemotePeerRuntime | null;
  activeRemoteChat: PeerChat | null;
  activeChat: ChatThread | null;
  onResetAgentSessions: (chatId: string, agentIds: readonly string[], reasonLabel?: string) => void;
  onAddDecisionLog: (chatId: string, text: string) => void;
  onEditDecisionLog: (chatId: string, index: number, text: string) => void;
  onRemoveDecisionLog: (chatId: string, index: number) => void;
  onUpdateThreadSummary: (chatId: string, text: string) => void;
  onResetRemoteSessions?: (peerId: string, chatId: string, agentIds: readonly string[]) => void;
  onAddRemoteDecisionLog?: (peerId: string, chatId: string, text: string) => void;
  onEditRemoteDecisionLog?: (peerId: string, chatId: string, index: number, text: string) => void;
  onRemoveRemoteDecisionLog?: (peerId: string, chatId: string, index: number) => void;
  displayMsgs: Msg[];
  openRightTabs: RightTabKind[];
  activeRightTab: RightTabKind | null;
  diffFilesOpen: boolean;
  setDiffFilesOpen: React.Dispatch<React.SetStateAction<boolean>>;
  diffCwd: string;
  changedFiles: string[];
  gitStatusNote: string;
  gitText: GitText;
  gitReviewRevision: number;
  loadLegacyGit: () => Promise<void>;
  diffTargetKey: string;
  diffCommentThreads: { id: string; title: string }[];
  canCreateDiffThread: boolean;
  addDiffComment: ReviewDestination["onAdd"];
  diffReviewCwd: string;
  ghTargetCwd: string;
  ghLoading: boolean;
  ghOverviewError?: string;
  currentGhData: GitHubOverview | null;
  currentGhNotice: { ok: boolean; text: string; url?: string } | null;
  ghBusyAction: "fetch" | "pull" | "push" | "pr" | null;
  ghPrOpen: boolean;
  setGhPrOpen: React.Dispatch<React.SetStateAction<boolean>>;
  ghPrTitle: string;
  setGhPrTitle: React.Dispatch<React.SetStateAction<string>>;
  ghPrBody: string;
  setGhPrBody: React.Dispatch<React.SetStateAction<string>>;
  ghPrDraft: boolean;
  setGhPrDraft: React.Dispatch<React.SetStateAction<boolean>>;
  restoreNote: string;
  setRestoreNote: React.Dispatch<React.SetStateAction<string>>;
  termRef: React.RefObject<HTMLDivElement | null>;
  setModal: React.Dispatch<React.SetStateAction<AppModal>>;
  chatBusyAgents: (chatId: string) => string[];
  rateLimitsForAdapter: (st: Pick<UiState, "rateLimits" | "agents">, adapterId: string) => { windows: { key: string; remaining: number; resetsAt?: number | null }[]; at: number } | null;
  openRightTab: (kind: RightTabKind, ensurePaneOpen?: boolean) => void;
  closeRightTab: (kind: RightTabKind) => void;
  agentName: (id: string) => string;
  remoteAgentName: (id: string) => string;
  activateChat: (chatId: string) => void;
  activateRemoteChat: (peerId: string, chatId: string, projectIdOverride?: string | null) => void;
  refreshGit: () => Promise<void>;
  refreshGitHub: () => Promise<void>;
  runGitSync: (action: "fetch" | "pull" | "push") => Promise<void>;
  submitGhPr: () => Promise<void>;
  requestPrReview: (pr: GitHubPr) => void;
  createThreadFromIssue: (issue: GitHubIssue) => void;
  insertIntoComposer: (snippet: string) => void;
  restoreFromTranscript: (chat: ChatThread) => Promise<number>;
  winLabel: (k: string) => string;
  fmtTok: (n: number) => string;
  fmtReset: (sec: number) => string;
  fmtResetRel: (sec: number) => string;
  activeMsgs: Msg[];
  activeRemoteMsgs: Msg[];
  remoteAgentList: PeerAgent[];
  participantsOf: (chat: ChatThread) => string[];
  remoteParticipantsOf: (chat: PeerChat) => string[];
  rateLimitsForAgent: (st: UiState, agentId: string) => { windows: { key: string; remaining: number; resetsAt?: number | null }[] } | null;
  agentStatus: (id: string) => "busy" | "idle" | "unknown";
  partModelEffort: (chat: ChatThread, id: string) => string;
}

export function RightPane({
  openProjectFile,
  openBrowserUrl,
  navigateBrowserTab,
  attachScreenshot,
  setBrowserTabTitle,
  moveBrowserHistory,
  dragging,
  ui,
  setUi,
  adapters,
  adapterIcons,
  displayAvatars,
  avatarFrames,
  isRemoteActive,
  activeRemotePeer,
  activeRemoteRuntime,
  activeRemoteChat,
  activeChat,
  onResetAgentSessions,
  onAddDecisionLog,
  onEditDecisionLog,
  onRemoveDecisionLog,
  onUpdateThreadSummary,
  onResetRemoteSessions,
  onAddRemoteDecisionLog,
  onEditRemoteDecisionLog,
  onRemoveRemoteDecisionLog,
  displayMsgs,
  openRightTabs,
  activeRightTab,
  diffFilesOpen,
  setDiffFilesOpen,
  diffCwd,
  changedFiles,
  gitStatusNote,
  gitText,
  gitReviewRevision,
  loadLegacyGit,
  diffTargetKey,
  diffCommentThreads,
  canCreateDiffThread,
  addDiffComment,
  diffReviewCwd,
  ghTargetCwd,
  ghLoading,
  ghOverviewError,
  currentGhData,
  currentGhNotice,
  ghBusyAction,
  ghPrOpen,
  setGhPrOpen,
  ghPrTitle,
  setGhPrTitle,
  ghPrBody,
  setGhPrBody,
  ghPrDraft,
  setGhPrDraft,
  restoreNote,
  setRestoreNote,
  termRef,
  setModal,
  chatBusyAgents,
  rateLimitsForAdapter,
  openRightTab,
  closeRightTab,
  agentName,
  remoteAgentName,
  activateChat,
  activateRemoteChat,
  refreshGit,
  refreshGitHub,
  runGitSync,
  submitGhPr,
  requestPrReview,
  createThreadFromIssue,
  insertIntoComposer,
  restoreFromTranscript,
  winLabel,
  fmtTok,
  fmtReset,
  fmtResetRel,
  activeMsgs,
  activeRemoteMsgs,
  remoteAgentList,
  participantsOf,
  remoteParticipantsOf,
  rateLimitsForAgent,
  agentStatus,
  partModelEffort,
}: RightPaneProps) {
        const pointer = React.useRef<{tab: RightTabKind; startX: number; dragged: boolean} | null>(null);
        const suppressClick = React.useRef(false);
        const selectedTabRef = React.useRef<HTMLDivElement>(null);
        const [livePages, setLivePages] = React.useState<Record<string, { requested: string; url: string | null }>>({});
        const [decisionDraft, setDecisionDraft] = React.useState("");
        const [editingDecisionIdx, setEditingDecisionIdx] = React.useState<number | null>(null);
        const [editingDecisionText, setEditingDecisionText] = React.useState("");
        const [editingSummary, setEditingSummary] = React.useState(false);
        const [summaryDraft, setSummaryDraft] = React.useState("");
        React.useEffect(() => {
          setDecisionDraft("");
          setEditingDecisionIdx(null);
          setEditingDecisionText("");
          setEditingSummary(false);
          setSummaryDraft("");
        }, [activeChat?.id, activeRemotePeer?.id, activeRemoteChat?.id]);
        function pageUrl(id: string) {
          const live = livePages[id];
          return live && live.requested === ui.browserTabs?.[id]?.url ? live.url : ui.browserTabs?.[id]?.url;
        }
        function reportPage(id: string, requested: string, url: string | null | undefined) {
          setLivePages(previous => {
            const live = previous[id];
            if (url === undefined) {
              if (!live) return previous;
              const next = { ...previous }; delete next[id]; return next;
            }
            return live?.requested === requested && live.url === url ? previous : { ...previous, [id]: { requested, url } };
          });
        }
        const activeBrowserId = activeRightTab && browserTabIdOf(activeRightTab);
        const activeBrowserTab = activeBrowserId ? ui.browserTabs?.[activeBrowserId] : undefined;
        React.useLayoutEffect(() => {
          if (ui.rightOpen && !dragging) selectedTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
        }, [activeRightTab, activeBrowserTab?.url, activeBrowserTab?.title, ui.rightOpen, ui.rightExpanded, dragging]);
        const busyTaskEntries = ui.rightOpen
          ? ui.chats.flatMap((c) => chatBusyAgents(c.id).map((a) => ({ c, a })))
          : [];
        const remoteBusyTaskEntries = ui.rightOpen && isRemoteActive && activeRemoteRuntime?.summary
          ? activeRemoteRuntime.summary.chats.flatMap((c) => c.busyAgents.map((a) => ({ c, a })))
          : [];
        const remoteRunsList = ui.rightOpen && isRemoteActive && activeRemoteRuntime?.summary?.runs
          ? Object.values(activeRemoteRuntime.summary.runs)
          : [];
        const activeRunCount = !ui.rightOpen
          ? 0
          : isRemoteActive
            ? remoteRunsList.filter((r) => r.phase !== "done").length
            : Object.values(ui.runs ?? {}).filter((r) => r.phase !== "done").length;
        const activeTaskCount = (isRemoteActive ? remoteBusyTaskEntries.length : busyTaskEntries.length) + activeRunCount;
        const { usageTotals, agents, agentOff, rateLimits } = ui;
        const localUsage = React.useMemo(
          () => groupUsage(usageTotals, (id) => adapterIdOf({ agents }, id)), [usageTotals, agents],
        );
        const usageItems = React.useMemo(() => {
          if (!ui.rightOpen) return [];
          return adapters
            .map((adapter, idx) => {
              const rl = rateLimitsForAdapter({ rateLimits, agents }, adapter.id);
              const tok = localUsage.get(adapter.id) ?? EMPTY_USAGE;
              const total = tok.in + tok.out + tok.cache;
              const hasQuota = !!rl && rl.windows.length > 0;
              const minRem = hasQuota ? Math.min(...rl.windows.map((w) => w.remaining)) : Number.POSITIVE_INFINITY;
              const tier = hasQuota ? 0 : total > 0 ? 1 : 2;
              const isOff = !!agentOff?.[adapter.id] && !(agents ?? []).some((inst) => inst.adapterId === adapter.id && !agentOff?.[inst.id]);
              return { adapter, idx, rl, tok, total, hasQuota, minRem, tier, isOff };
            })
            .sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.tier === 0 && a.minRem !== b.minRem ? a.minRem - b.minRem : a.idx - b.idx));
        }, [ui.rightOpen, adapters, rateLimits, localUsage, agentOff, agents]);
        const minQuotaRemaining = React.useMemo(
          () => usageItems.reduce<number | null>(
            (acc, item) => (item.hasQuota ? (acc === null ? item.minRem : Math.min(acc, item.minRem)) : acc),
            null,
          ),
          [usageItems],
        );
        const usageWarnLevel: "low" | "mid" | null =
          minQuotaRemaining === null ? null : minQuotaRemaining <= 0.1 ? "low" : minQuotaRemaining <= 0.2 ? "mid" : null;
        const usageAvatars = { ...adapterIcons, ...displayAvatars };
        const [reviewCount, setReviewCount] = React.useState<{target:string; count:number} | null>(null);
        const updateReviewCount = React.useCallback((count: number | null) => {
          setReviewCount(count === null ? null : {target: diffTargetKey, count});
        }, [diffTargetKey]);
        const diffCount = reviewCount?.target === diffTargetKey ? reviewCount.count : changedFiles.length;
        const tabCount = (kind: RightTabKind): number =>
          kind === "tasks" ? activeTaskCount : kind === "diff" ? diffCount : kind === "github" ? currentGhData?.prs.length ?? 0 : 0;
        const addTabLabel = (kind: RightTabKind) => kind === "browser" ? t("ブラウザを追加") : rightTabLabel(kind);
        const hideRightPaneItem = {
          id: "rtab-hide-pane",
          label: t("右ペインを閉じる"),
          onSelect: () => setUi((prev) => reduceRightTabs(prev, { type: "hide" })),
        };
        const openTabMenu = (e: React.MouseEvent, kind: RightTabKind) => {
          e.preventDefault();
          e.stopPropagation();
          const id = browserTabIdOf(kind);
          const url = id ? pageUrl(id) : undefined;
          const pins = ui.pinnedRightTabs ?? [];
          const isPinned = pins.includes(kind);
          const index = openRightTabs.indexOf(kind);
          const bulk = (type: "close-left" | "close-right" | "close-others", label: string, candidates: RightTabKind[]) => ({
            id: type, label, disabled: !candidates.some(tab => !pins.includes(tab)),
            onSelect: () => setUi(prev => reduceRightTabs(prev, {type, tab: kind})),
          });
          const actions: ContextMenuItem[] = id ? [
            { id: "rtab-copy-url", label: t("URL をコピー"), disabled: !url, onSelect: () => { if (url) copyTextWithToast(url, t("URL をコピーしました")); } },
            { id: "rtab-open-external", label: t("既定ブラウザで開く"), disabled: !url, onSelect: () => { if (url) openExternalUrl(url); } },
            { id: "rtab-new-browser", label: t("新しいブラウザタブを開く"), onSelect: () => openRightTab("browser") },
          ] : ALL_RIGHT_TABS.filter((k) => k === "browser" || !openRightTabs.includes(k)).map((k) => ({
            id: `rtab-add-${k}`, label: k === "browser" ? addTabLabel(k) : `＋ ${t("ページを開く")}: ${rightTabLabel(k)}`,
            onSelect: () => openRightTab(k),
          }));
          openContextMenu(e.clientX, e.clientY, [
            { id: `rtab-close-${kind}`, label: t("タブを閉じる"), disabled: isPinned, onSelect: () => closeRightTab(kind) },
            { id: "pin", label: isPinned ? t("ピン留めを外す") : t("ピン留め"), onSelect: () => setUi(prev => reduceRightTabs(prev, {type: "pin", tab: kind})) },
            bulk("close-others", t("他のタブを閉じる"), openRightTabs.filter(tab => tab !== kind)),
            bulk("close-left", t("左のタブを閉じる"), openRightTabs.slice(0, index)),
            bulk("close-right", t("右のタブを閉じる"), openRightTabs.slice(index + 1)),
            { id: "reopen", label: t("閉じたタブを再度開く"), disabled: !ui.closedRightTabs?.length, onSelect: () => setUi(prev => reduceRightTabs(prev, {type: "reopen"})) },
            { type: "separator" },
            ...actions,
            { type: "separator" },
            hideRightPaneItem,
          ]);
        };
        const openRightBlankMenu = (e: React.MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          openContextMenu(e.clientX, e.clientY, [
            ...ALL_RIGHT_TABS.map((k) => ({
              id: `rtab-open-${k}`,
              label: `${k !== "browser" && openRightTabs.includes(k) ? "✓ " : ""}${addTabLabel(k)}`,
              onSelect: () => openRightTab(k),
            })),
            { type: "separator" },
            hideRightPaneItem,
          ]);
        };
        const legacyDiff = () => <>
              {isRemoteActive && activeRemoteRuntime?.status !== "online" ? (
                <div className="diff-status-bar">{t("リモートマシンがオフラインのため差分を取得できません")}</div>
              ) : isRemoteActive && !diffCwd ? (
                <div className="diff-status-bar">{t("プロジェクトまたはスレッドを選択してください")}</div>
              ) : (
                <>
              {changedFiles.length > 0 ? (
                <div className="diff-files-sec">
                  <div className="diff-files-head">
                    <button
                      type="button"
                      className="diff-files-toggle"
                      aria-expanded={diffFilesOpen}
                      onClick={() => setDiffFilesOpen((v) => !v)}
                    >
                      <span className="diff-files-caret" aria-hidden="true">{diffFilesOpen ? "▾" : "▸"}</span>
                      <span>{t("変更ファイル")}</span>
                      <span className="rtab-count">{changedFiles.length}</span>
                    </button>
                    {diffCwd && (
                      <button
                        type="button"
                        className="diff-refresh"
                        title={t("Git情報を更新")}
                        aria-label={t("Git情報を更新")}
                        onClick={() => void refreshGit()}
                      >
                        ↻
                      </button>
                    )}
                  </div>
                  {diffFilesOpen && (
                    <div className="diff-files-list">
                      {changedFiles.map((l, i) => {
                        const relPath = parsePorcelainFilePath(l);
                        return (
                          <div
                            key={i}
                            className="file-row"
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              openContextMenu(e.clientX, e.clientY, [
                                ...(!isRemoteActive ? [
                                  { id: "diff-file-open", label: t("ファイルを開く"), onSelect: () => openLocalPathWithToast(relPath, diffCwd) },
                                  { id: "diff-file-reveal", label: t("フォルダ内で表示"), onSelect: () => openLocalPathWithToast(relPath, diffCwd, true) },
                                ] : []),
                                { id: "diff-file-copy", label: t("パスをコピー"), onSelect: () => copyTextWithToast(relPath, t("パスをコピーしました")) },
                                ...((activeRemoteChat || activeChat)
                                  ? [
                                      { type: "separator" as const },
                                      {
                                        id: "diff-file-ask",
                                        label: t("このファイルについて質問"),
                                        onSelect: () => insertIntoComposer(relPath),
                                      },
                                    ]
                                  : []),
                              ]);
                            }}
                          >
                            <code>{l.slice(0, 3)}</code><span>{l.slice(3)}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (diffCwd || gitStatusNote) ? (
                <div className="diff-status-bar">
                  <span className="diff-status-note">{gitStatusNote || t("変更ファイル")}</span>
                  {!gitStatusNote && <span className="diff-status-zero">0</span>}
                  {diffCwd && (
                    <button
                      type="button"
                      className="diff-refresh"
                      title={t("Git情報を更新")}
                      aria-label={t("Git情報を更新")}
                      onClick={() => void refreshGit()}
                    >
                      ↻
                    </button>
                  )}
                </div>
              ) : null}
                </>
              )}
              <ReviewPatchDetail
                key={diffTargetKey}
                diff={gitText.diff}
                hidden={isRemoteActive && (activeRemoteRuntime?.status !== "online" || !diffCwd)}
                testLog={gitText.testLog}
                worktreeSessionId={gitText.worktreeSessionId}
                loading={gitText.loading}
                chatId={isRemoteActive ? activeRemoteChat?.id ?? null : activeChat?.id ?? null}
                threads={diffCommentThreads}
                canCreateThread={canCreateDiffThread}
                onAdd={addDiffComment}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const selected = window.getSelection()?.toString() ?? "";
                  openContextMenu(e.clientX, e.clientY, [
                    ...(selected
                      ? [{ id: "diff-copy-sel", label: t("選択テキストをコピー"), onSelect: () => copyTextWithToast(selected) }]
                      : []),
                    ...(gitText.diff
                      ? [{ id: "diff-copy-all", label: t("差分をすべてコピー"), onSelect: () => copyTextWithToast(gitText.diff) }]
                      : []),
                    ...(changedFiles.length > 0
                      ? [
                          {
                            id: "diff-copy-files",
                            label: t("変更ファイル一覧をコピー"),
                            onSelect: () => copyTextWithToast(changedFiles.map(parsePorcelainFilePath).join("\n")),
                          },
                        ]
                      : []),
                    ...(diffCwd
                      ? [
                          { type: "separator" as const },
                          { id: "diff-refresh", label: t("Git情報を更新"), onSelect: () => { void refreshGit(); } },
                        ]
                      : []),
                  ]);
                }}
              />
        </>;
        const formatUsageSummary = (
          label: string,
          windows: { key: string; remaining: number }[] | undefined,
          inp: number,
          cache: number,
          outp: number,
        ): string => {
          const total = inp + cache + outp;
          return [
            label,
            ...(windows?.map((w) => `${winLabel(w.key)}: ${t("残り")} ${Math.round(w.remaining * 100)}%`) ?? []),
            ...(total > 0 ? [`${fmtTok(total)} tok (${t("入力")} ${fmtTok(inp)} / ${t("キャッシュ")} ${fmtTok(cache)} / ${t("出力")} ${fmtTok(outp)})`] : []),
          ].join(" / ");
        };
        return (
        <aside className="right" style={{ width: ui.rightW }} hidden={!ui.rightOpen}>
          <div
            className="right-tabs"
            onContextMenu={(e) => {
              if ((e.target as HTMLElement | null)?.closest(".rtab, button")) return;
              openRightBlankMenu(e);
            }}
          >
            <div className="right-tabs-list" role="tablist">
              {openRightTabs.map((kind) => {
                const isActive = activeRightTab === kind;
                const count = tabCount(kind);
                const id = browserTabIdOf(kind);
                const label = rightTabLabel(kind, ui.browserTabs, ui);
                const pinned = ui.pinnedRightTabs?.includes(kind);
                const file = kind.startsWith("file:") ? ui.fileTabs?.[kind.slice(5)] : undefined;
                return (
                  <div
                    key={kind}
                    ref={isActive ? selectedTabRef : undefined}
                    className={`rtab${isActive ? " on" : ""}${id ? " browser-tab" : ""}`}
                    data-right-tab={kind}
                    role="tab"
                    tabIndex={isActive ? 0 : -1}
                    aria-selected={isActive}
                    aria-label={label}
                    title={file?.path || (id && pageUrl(id)) || label}
                    onClick={() => {
                      if (!suppressClick.current) openRightTab(kind);
                      suppressClick.current = false;
                    }}
                    onDoubleClick={() => { if (file) openProjectFile(file, true); }}
                    onPointerDown={e => {
                      suppressClick.current = false;
                      if (e.button === 1) e.preventDefault();
                      if (e.button !== 0 || (e.target as Element).closest("button")) return;
                      pointer.current = {tab: kind, startX: e.clientX, dragged: false};
                      e.currentTarget.setPointerCapture(e.pointerId);
                    }}
                    onPointerMove={e => {
                      const drag = pointer.current;
                      if (!drag || drag.tab !== kind || !e.buttons) return;
                      if (Math.abs(e.clientX - drag.startX) > 5) drag.dragged = true;
                      if (!drag.dragged) return;
                      const strip = e.currentTarget.parentElement!;
                      const rect = strip.getBoundingClientRect();
                      if (e.clientX < rect.left + 20) strip.scrollLeft -= 12;
                      if (e.clientX > rect.right - 20) strip.scrollLeft += 12;
                    }}
                    onPointerCancel={() => { pointer.current = null; }}
                    onPointerUp={e => {
                      if (e.button === 1) { e.preventDefault(); closeRightTab(kind); return; }
                      const drag = pointer.current;
                      pointer.current = null;
                      if (!drag?.dragged) return;
                      suppressClick.current = true;
                      const target = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-right-tab]")?.dataset.rightTab;
                      const other = openRightTabs.find(tab => tab === target);
                      if (other) setUi(prev => reduceRightTabs(prev, {type: "reorder", tab: kind, target: other}));
                    }}
                    onAuxClick={e => { if (e.button === 1) e.preventDefault(); }}
                    onContextMenu={(e) => openTabMenu(e, kind)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
                      e.preventDefault();
                      const index = openRightTabs.indexOf(kind);
                      const next = (index + (e.key === "ArrowLeft" ? -1 : 1) + openRightTabs.length) % openRightTabs.length;
                      e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
                      openRightTab(openRightTabs[next]);
                    }}
                  >
                    <RightTabIco kind={kind} size={13} />
                    <span className={`rtab-label${file && ui.previewFileId === file.id ? " preview" : ""}`}>{label}</span>
                    {pinned && <span className="rtab-pin" aria-label={t("ピン留め")}>●</span>}
                    {kind === "usage" && usageWarnLevel && (
                      <span className={`rtab-warn-dot ${usageWarnLevel}`} aria-hidden="true" />
                    )}
                    {count > 0 && <span className="rtab-count">{count}</span>}
                    <button
                      type="button"
                      className="rtab-close"
                      hidden={pinned}
                      title={t("タブを閉じる")}
                      aria-label={t("タブを閉じる")}
                      onClick={(e) => { e.stopPropagation(); closeRightTab(kind); }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
            <button type="button" className="rtab-add" title={t("新しいタブ")} aria-label={t("新しいタブ")}
              onClick={() => openRightTab("newtab")}>＋</button>
            <button
              type="button"
              className="rtab-expand"
              disabled={openRightTabs.length === 0}
              aria-pressed={Boolean(ui.rightExpanded)}
              aria-label={ui.rightExpanded ? t("元の幅に戻す") : t("全画面表示")}
              title={ui.rightExpanded ? t("元の幅に戻す") : t("全画面表示")}
              onClick={() => setUi((prev) => ({ ...prev, rightExpanded: !prev.rightExpanded }))}
            >
              <BrowserActionIco kind={ui.rightExpanded ? "restore" : "expand"} />
            </button>
          </div>
          {ui.rightOpen && (openRightTabs.length === 0 || activeRightTab?.startsWith("newtab:")) && <NewRightTab
            key={activeRightTab} ui={ui} tabs={openRightTabs} root={diffCwd} peerId={activeRemotePeer?.id ?? null}
            openUrl={openBrowserUrl} openFile={path => openProjectFile({peerId: activeRemotePeer?.id ?? null, root: diffCwd, path}, true)}
            openTab={tab => {
              if (tab === "browser") openRightTab(tab);
              else setUi(prev => reduceRightTabs(prev, {type: "open", tab, ensureOpen: true, fromLauncher: true}));
            }}/>}
          {openRightTabs.filter(kind => kind.startsWith("app:")).map(kind => {
            const view = ui.appTabs?.[kind.slice(4)];
            return view && <McpAppPane key={kind} view={view} active={ui.rightOpen && activeRightTab === kind}/>;
          })}
          {openRightTabs.map((kind) => {
            const id = browserTabIdOf(kind);
            const tab = id && ui.browserTabs?.[id];
            return tab ? (
              <BrowserTabContent
                key={id}
                tab={tab}
                pageUrl={pageUrl(tab.id)}
                onPageUrlChange={(requested, url) => reportPage(tab.id, requested, url)}
                attachScreenshot={attachScreenshot}
                active={ui.rightOpen && activeRightTab === kind}
                insertUrl={activeChat || activeRemoteChat ? url => {
                  if (ui.rightExpanded) setUi(prev => ({ ...prev, rightExpanded: false }));
                  insertIntoComposer(url);
                } : undefined}
                onNavigate={(url) => navigateBrowserTab(tab.id, url)}
                onTitleChange={(expectedUrl, title) => setBrowserTabTitle(tab.id, expectedUrl, title)}
                onHistoryMove={(delta) => moveBrowserHistory(tab.id, delta)}
                rightExpanded={Boolean(ui.rightExpanded)}
                leftOpen={ui.leftOpen}
                dragging={dragging}
              />
            ) : null;
          })}
          <React.Suspense fallback={null}>
          {openRightTabs.filter(kind => kind === "project-files" || kind === "artifacts").map(kind =>
            <ProjectFilesPane key={JSON.stringify([activeRemotePeer?.id, diffCwd, kind])} peerId={isRemoteActive ? activeRemotePeer?.id ?? null : null}
              active={ui.rightOpen && activeRightTab === kind} root={diffCwd} artifacts={kind === "artifacts"} open={openProjectFile} />)}
          {activeRightTab?.startsWith("file:") && (() => {
            const id = activeRightTab.slice(5);
            const file = ui.fileTabs?.[id];
            return file && <ProjectFilePane key={JSON.stringify([id,file.peerId,file.root,file.path])} file={file}
              preview={ui.previewFileId === id} open={openProjectFile} openUrl={openBrowserUrl}
              destination={{chatId:(isRemoteActive ? activeRemoteChat : activeChat)?.id ?? null,
                threads:diffCommentThreads, canCreateThread:canCreateDiffThread, onAdd:addDiffComment}} />;
          })()}
          </React.Suspense>
          {activeRightTab === "tasks" && (
            <div className="tasks-pane">
              {isRemoteActive && activeRemotePeer ? (
                <>
                  {remoteBusyTaskEntries.length === 0 && remoteRunsList.length === 0 && (
                    <p className="dim">実行中のタスクはありません。リモートエージェントが応答・作業している間、ここに表示されます。</p>
                  )}
                  {remoteBusyTaskEntries.map(({ c, a }) => (
                    <div
                      key={`${c.id}:${a}`}
                      className="run-block"
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        openContextMenu(e.clientX, e.clientY, [
                          { id: "task-open", label: t("スレッドを開く"), onSelect: () => activateRemoteChat(activeRemotePeer.id, c.id) },
                          { id: "task-copy-title", label: t("スレッド名をコピー"), onSelect: () => copyTextWithToast(c.title) },
                        ]);
                      }}
                    >
                      <div className="run-head">
                        <AgentAvatar id={a} label={remoteAgentName(a)} avatars={resolveRemoteAvatars(adapterIcons, activeRemoteRuntime?.avatars, activeRemoteRuntime?.summary?.agents)} frames={activeRemoteRuntime?.avatarFrames ?? {}} />
                        <strong>{remoteAgentName(a)}</strong>
                        <span className="dot busy" />
                        <span className="dim small">応答中</span>
                      </div>
                      <div className="run-req">スレッド：<button className="linklike" onClick={() => activateRemoteChat(activeRemotePeer.id, c.id)}>{c.title}</button></div>
                    </div>
                  ))}
                  {remoteRunsList.sort((a, b) => b.createdAt - a.createdAt).map((r) => (
                    <div
                      key={r.id}
                      className="run-block"
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const allLogs = r.tasks.flatMap((rt) => rt.log).join("\n");
                        openContextMenu(e.clientX, e.clientY, [
                          { id: "run-open", label: t("スレッドを開く"), onSelect: () => activateRemoteChat(activeRemotePeer.id, r.chatId) },
                          { id: "run-copy-req", label: t("指示文をコピー"), onSelect: () => copyTextWithToast(r.request) },
                          ...(allLogs
                            ? [{ id: "run-copy-log", label: t("活動ログをコピー"), onSelect: () => copyTextWithToast(allLogs) }]
                            : []),
                        ]);
                      }}
                    >
                      <div className="run-head">
                        <strong>{activeRemoteRuntime?.summary?.chats.find((c) => c.id === r.chatId)?.title ?? "スレッド"}</strong>
                        <span className="dim small">{
                          r.phase === "triage" ? "進め方を判断中" :
                          r.phase === "propose" ? "提案フェーズ" :
                          r.phase === "deliberate" ? "合議フェーズ" :
                          r.phase === "synthesize" ? "方針を集約中" :
                          r.phase === "policy" ? "方針の承認待ち" :
                          r.phase === "executing" ? "実行中" : "完了"
                        }</span>
                      </div>
                      <div className="run-req">{r.request}</div>
                      {r.tasks.map((rtask, i) => (
                        <div key={i} className="run-task">
                          <div className="run-task-head">
                            <span className={`task-chip ${rtask.status}`}>{rtask.status === "done" ? "✔ 完了" : rtask.status === "failed" ? "✘ 失敗" : rtask.status === "running" ? "実行中" : "待ち"}</span>
                            <span className="run-task-title">{rtask.title}</span>
                            <span className="dim small">{remoteAgentName(rtask.agentId)}</span>
                          </div>
                          {rtask.log.length > 0 && (
                            <details className="run-log">
                              <summary>活動ログ（{rtask.log.length}）</summary>
                              <pre>{rtask.log.join("\n")}</pre>
                            </details>
                          )}
                        </div>
                      ))}
                    </div>
                  ))}
                </>
              ) : (
                <>
              {busyTaskEntries.length === 0 && Object.values(ui.runs ?? {}).length === 0 && (
                <p className="dim">実行中のタスクはありません。エージェントが応答・作業している間、ここに表示されます。</p>
              )}
              {busyTaskEntries.map(({ c, a }) => {
                let last: typeof ui.messages[number] | undefined;
                for (let i = ui.messages.length - 1; i >= 0; i--) {
                  const m = ui.messages[i];
                  if (m.chatId === c.id && m.agentId === a && (m.kind === "agent" || m.kind === "activity")) {
                    last = m;
                    break;
                  }
                }
                return (
                  <div
                    key={`${c.id}:${a}`}
                    className="run-block"
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openContextMenu(e.clientX, e.clientY, [
                        { id: "task-open", label: t("スレッドを開く"), onSelect: () => activateChat(c.id) },
                        { id: "task-copy-title", label: t("スレッド名をコピー"), onSelect: () => copyTextWithToast(c.title) },
                        ...(last?.text
                          ? [{ id: "task-copy-last", label: t("直近の出力をコピー"), onSelect: () => copyTextWithToast(last.text) }]
                          : []),
                      ]);
                    }}
                  >
                    <div className="run-head">
                      <AgentAvatar id={a} label={agentName(a)} avatars={displayAvatars} frames={avatarFrames} />
                      <strong>{agentName(a)}</strong>
                      <span className="dot busy" />
                      <span className="dim small">応答中</span>
                    </div>
                    <div className="run-req">スレッド：<button className="linklike" onClick={() => activateChat(c.id)}>{c.title}</button></div>
                    {last && <div className="dim small">{last.kind === "activity" ? `$ ${last.text}` : last.text.slice(0, 100)}</div>}
                  </div>
                );
              })}
              {Object.values(ui.runs ?? {}).sort((a, b) => b.createdAt - a.createdAt).map((r) => (
                <div
                  key={r.id}
                  className="run-block"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const allLogs = r.tasks.flatMap((tk) => tk.log).join("\n");
                    openContextMenu(e.clientX, e.clientY, [
                      { id: "run-open", label: t("スレッドを開く"), onSelect: () => activateChat(r.chatId) },
                      { id: "run-copy-req", label: t("指示文をコピー"), onSelect: () => copyTextWithToast(r.request) },
                      ...(allLogs
                        ? [{ id: "run-copy-log", label: t("活動ログをコピー"), onSelect: () => copyTextWithToast(allLogs) }]
                        : []),
                    ]);
                  }}
                >
                  <div className="run-head">
                    <strong>{ui.chats.find((c) => c.id === r.chatId)?.title ?? "スレッド"}</strong>
                    <span className="dim small">{
                      r.phase === "triage" ? "進め方を判断中" :
                      r.phase === "propose" ? "提案フェーズ" :
                      r.phase === "deliberate" ? "合議フェーズ" :
                      r.phase === "synthesize" ? "方針を集約中" :
                      r.phase === "policy" ? "方針の承認待ち" :
                      r.phase === "executing" ? "実行中" : "完了"
                    }</span>
                  </div>
                  <div className="run-req">{r.request}</div>
                  {r.tasks.map((t, i) => (
                    <div key={i} className="run-task">
                      <div className="run-task-head">
                        <span className={`task-chip ${t.status}`}>{t.status === "done" ? "✔ 完了" : t.status === "failed" ? "✘ 失敗" : t.status === "running" ? "実行中" : "待ち"}</span>
                        <span className="run-task-title">{t.title}</span>
                        <span className="dim small">{agentName(t.agentId)}</span>
                      </div>
                      {t.log.length > 0 && (
                        <details className="run-log">
                          <summary>活動ログ（{t.log.length}）</summary>
                          <pre>{t.log.join("\n")}</pre>
                        </details>
                      )}
                    </div>
                  ))}
                </div>
              ))}
                </>
              )}
            </div>
          )}
          {activeRightTab === "diff" && (
            <div className="diff-pane">
              {isRemoteActive && <div className="diff-status-bar">🌐 {activeRemotePeer?.label}</div>}
              {gitText.testLog || gitText.worktreeSessionId ? legacyDiff() : (
                <React.Suspense fallback={<p className="dim" role="status">{t("読み込み中…")}</p>}>
                <GitReviewWorkspace key={diffTargetKey} cwd={diffReviewCwd} online={!isRemoteActive || activeRemoteRuntime?.status==="online"}
                  peerId={isRemoteActive ? activeRemotePeer!.id : null} messages={displayMsgs} refreshKey={gitReviewRevision} visible={ui.rightOpen} onLegacy={loadLegacyGit} onFileCount={updateReviewCount}
                  chatId={isRemoteActive ? activeRemoteChat?.id ?? null : activeChat?.id ?? null}
                  threads={diffCommentThreads} canCreateThread={canCreateDiffThread} onAdd={addDiffComment}
                  legacy={legacyDiff} onRefresh={refreshGit} ask={activeChat || activeRemoteChat ? insertIntoComposer : undefined}/>
                </React.Suspense>
              )}
            </div>
          )}
          {activeRightTab === "usage" && (
            <div className="usage-pane">
              {isRemoteActive ? (() => {
                const rAgents = activeRemoteRuntime?.summary?.agents ?? [];
                const rUsageMap = activeRemoteRuntime?.summary?.usageTotals ?? {};
                const rAvatars = resolveRemoteAvatars(adapterIcons, activeRemoteRuntime?.avatars, rAgents);
                const rFrames = activeRemoteRuntime?.avatarFrames ?? {};
                if (rAgents.length === 0) {
                  return <div className="usage-empty">{t("アダプターを読み込み中…")}</div>;
                }
                const byAgent = groupUsage(rUsageMap, (id) => id);
                const adapterIds = new Map(rAgents.map((ag) => [ag.id, ag.adapterId ?? ag.id]));
                const byAdapter = groupUsage(rUsageMap, (id) => adapterIds.get(id) ?? id);
                // Keep per-agent cards and quotas. Show the adapter's combined rate once.
                const shownAdapters = new Set<string>();
                const remoteEff = activeRemoteChat && !activeRemoteChat.dmAgent
                  ? summarizeContextEfficiency(activeRemoteRuntime?.summary?.contextEfficiency?.[activeRemoteChat.id])
                  : null;
                return (
                  <>
                    {remoteEff && (
                      <div className="usage-card">
                        <div className="usage-head">
                          <span className="usage-name">{t("コンテキスト効率化（このスレッド）")}</span>
                        </div>
                        {remoteEff.totalDeliveries > 0 ? (
                          <div className="usage-tok">
                            <div className="usage-tok-total">
                              <span>{t("デルタ配信率")}</span>
                              <b>
                                {(remoteEff.deltaRate ?? 0).toLocaleString(currentLang(), { style: "percent", maximumFractionDigits: 1 })}
                                （{remoteEff.deltaDeliveries} / {remoteEff.totalDeliveries}）
                              </b>
                            </div>
                            <div className="usage-tok-total">
                              <span>{t("推定削減量")}</span>
                              <b>
                                {remoteEff.savedChars.toLocaleString()} {t("文字")}
                                （{remoteEff.savedRate === null ? t("未計測") : remoteEff.savedRate.toLocaleString(currentLang(), { style: "percent", maximumFractionDigits: 1 })}）
                              </b>
                            </div>
                            <div className="usage-tok-break">
                              {t("定型ロール省略")} {remoteEff.compactRoleOmissions} {t("回")} / {t("フル配信")} {remoteEff.fullDeliveries} {t("回")}
                            </div>
                          </div>
                        ) : (
                          <div className="usage-empty">{t("共有スレッドで 2 ターン目以降の未読差分配信が行われると計測されます")}</div>
                        )}
                      </div>
                    )}
                    {rAgents.map((ag) => {
                  const adapterId = ag.adapterId ?? ag.id;
                  const showRate = !shownAdapters.has(adapterId);
                  shownAdapters.add(adapterId);
                  const { in: inp, out: outp, cache } = byAgent.get(ag.id) ?? EMPTY_USAGE;
                  const total = inp + outp + cache;
                  const rl = ag.rateLimits;
                  const hasQuota = !!rl && rl.windows.length > 0;
                  return (
                    <div
                      key={ag.id}
                      className={`usage-card${ag.off ? " off" : ""}`}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        openContextMenu(e.clientX, e.clientY, [
                          {
                            id: "usage-copy",
                            label: t("使用量サマリーをコピー"),
                            onSelect: () => copyTextWithToast(formatUsageSummary(ag.name, rl?.windows, inp, cache, outp)),
                          },
                        ]);
                      }}
                    >
                      <div className="usage-head">
                        <AgentAvatar id={ag.id} label={ag.name} avatars={rAvatars} frames={rFrames} />
                        <span className="usage-name" title={ag.name}>{ag.name}</span>
                        {ag.off && <span className="off-tag">OFF</span>}
                      </div>
                      {hasQuota && rl ? (
                        <div className="usage-windows">
                          {rl.windows.map((w) => {
                            const pct = Math.max(0, Math.min(100, Math.round(w.remaining * 100)));
                            const lvl = pct < 20 ? "low" : pct < 40 ? "mid" : "ok";
                            const abs = w.resetsAt ? fmtReset(w.resetsAt) : "";
                            const rel = w.resetsAt ? fmtResetRel(w.resetsAt) : "";
                            return (
                              <div key={w.key} className="usage-win">
                                <div className="usage-win-row">
                                  <span className="usage-win-label">{winLabel(w.key)}</span>
                                  <span className={`usage-pct ${lvl}`}>{t("残り")} {pct}%</span>
                                </div>
                                <div className="usage-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                                  <div className={`usage-bar-fill ${lvl}`} style={{ width: `${pct}%` }} />
                                </div>
                                {w.resetsAt && (
                                  <div className="usage-reset" title={abs}>
                                    {t("リセット")}: {abs}{rel ? (currentLang() === "en" ? ` (${rel})` : `（${rel}）`) : ""}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="usage-empty">{t("クォータ残量未取得（応答後に表示）")}</div>
                      )}
                      {total > 0 && (
                        <div className="usage-tok">
                          <div className="usage-tok-total">
                            <span>{t("累計トークン")}</span>
                            <b>{fmtTok(total)} tok</b>
                          </div>
                          <div className="usage-tok-break">
                            {t("入力")} {fmtTok(inp)} / {t("キャッシュ")} {fmtTok(cache)} / {t("出力")} {fmtTok(outp)}
                          </div>
                        </div>
                      )}
                      {showRate && <CacheHitRate usage={byAdapter.get(adapterId) ?? EMPTY_USAGE} adapterName={ag.baseName || adapterId} />}
                    </div>
                  );
                })}
                  </>
                );
              })() : (
                <>
              {activeChat && !activeChat.dmAgent && (() => {
                const eff = summarizeContextEfficiency(ui.contextEfficiency?.[activeChat.id]);
                const deltaPct = eff.deltaRate === null
                  ? t("未計測")
                  : eff.deltaRate.toLocaleString(currentLang(), { style: "percent", maximumFractionDigits: 1 });
                const savedPct = eff.savedRate === null
                  ? t("未計測")
                  : eff.savedRate.toLocaleString(currentLang(), { style: "percent", maximumFractionDigits: 1 });
                return (
                  <div className="usage-card">
                    <div className="usage-head">
                      <span className="usage-name">{t("コンテキスト効率化（このスレッド）")}</span>
                    </div>
                    {eff.totalDeliveries > 0 ? (
                      <div className="usage-tok">
                        <div className="usage-tok-total">
                          <span>{t("デルタ配信率")}</span>
                          <b>{deltaPct}（{eff.deltaDeliveries} / {eff.totalDeliveries}）</b>
                        </div>
                        <div className="usage-tok-total">
                          <span>{t("推定削減量")}</span>
                          <b>{eff.savedChars.toLocaleString()} {t("文字")}（{savedPct}）</b>
                        </div>
                        <div className="usage-tok-break">
                          {t("定型ロール省略")} {eff.compactRoleOmissions} {t("回")} / {t("フル配信")} {eff.fullDeliveries} {t("回")}
                        </div>
                      </div>
                    ) : (
                      <div className="usage-empty">{t("共有スレッドで 2 ターン目以降の未読差分配信が行われると計測されます")}</div>
                    )}
                  </div>
                );
              })()}
              {usageItems.length === 0 && (
                <div className="usage-empty">{t("アダプターを読み込み中…")}</div>
              )}
              {usageItems.map(({ adapter, rl, tok, total, hasQuota, isOff }) => {
                const label = agentName(adapter.id) || adapter.name;
                return (
                  <div
                    key={adapter.id}
                    className={`usage-card${isOff ? " off" : ""}`}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openContextMenu(e.clientX, e.clientY, [
                        {
                          id: "usage-copy",
                          label: t("使用量サマリーをコピー"),
                          onSelect: () => copyTextWithToast(formatUsageSummary(label, rl?.windows, tok.in, tok.cache, tok.out)),
                        },
                        {
                          id: "usage-settings",
                          label: `⚙️ ${t("エージェント設定")}`,
                          onSelect: () => setModal({ kind: "settings", section: "agents" }),
                        },
                      ]);
                    }}
                  >
                    <div className="usage-head">
                      <AgentAvatar id={adapter.id} label={label} avatars={usageAvatars} frames={avatarFrames} />
                      <span className="usage-name" title={label}>{label}</span>
                      {isOff && <span className="off-tag">OFF</span>}
                      {rl && <span className="usage-at" title={new Date(rl.at).toLocaleString(currentLang() === "en" ? "en-US" : "ja-JP", { hour12: false })}>{nowTime(rl.at)}</span>}
                    </div>
                    {hasQuota && rl ? (
                      <div className="usage-windows">
                        {rl.windows.map((w) => {
                          const pct = Math.max(0, Math.min(100, Math.round(w.remaining * 100)));
                          const lvl = pct < 20 ? "low" : pct < 40 ? "mid" : "ok";
                          const abs = w.resetsAt ? fmtReset(w.resetsAt) : "";
                          const rel = w.resetsAt ? fmtResetRel(w.resetsAt) : "";
                          return (
                            <div key={w.key} className="usage-win">
                              <div className="usage-win-row">
                                <span className="usage-win-label">{winLabel(w.key)}</span>
                                <span className={`usage-pct ${lvl}`}>{t("残り")} {pct}%</span>
                              </div>
                              <div className="usage-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                                <div className={`usage-bar-fill ${lvl}`} style={{ width: `${pct}%` }} />
                              </div>
                              {w.resetsAt && (
                                <div className="usage-reset" title={abs}>
                                  {t("リセット")}: {abs}{rel ? (currentLang() === "en" ? ` (${rel})` : `（${rel}）`) : ""}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="usage-empty">{t("クォータ残量未取得（応答後に表示）")}</div>
                    )}
                    {total > 0 && (
                      <div
                        className="usage-tok"
                        title={`${t("累計トークン")}: ${total.toLocaleString()} (${t("入力")} ${tok.in.toLocaleString()} / ${t("キャッシュ")} ${tok.cache.toLocaleString()} / ${t("出力")} ${tok.out.toLocaleString()})`}
                      >
                        <div className="usage-tok-total">
                          <span>{t("累計トークン")}</span>
                          <b>{fmtTok(total)} tok</b>
                        </div>
                        <div className="usage-tok-break">
                          {t("入力")} {fmtTok(tok.in)} / {t("キャッシュ")} {fmtTok(tok.cache)} / {t("出力")} {fmtTok(tok.out)}
                        </div>
                      </div>
                    )}
                    <CacheHitRate usage={tok} />
                  </div>
                );
              })}
                </>
              )}
            </div>
          )}
          {activeRightTab === "github" && (
            <div className="gh-pane">
              {isRemoteActive && <div className="diff-status-bar">🌐 {activeRemotePeer?.label}</div>}
              {isRemoteActive && activeRemoteRuntime?.status !== "online" ? (
                <div className="gh-empty dim small">{t("リモートマシンがオフラインのため GitHub 情報を取得できません")}</div>
              ) : !ghTargetCwd ? (
                <div className="gh-empty dim small">{t("プロジェクトまたはスレッドを選択してください")}</div>
              ) : ghLoading && !currentGhData ? (
                <div className="gh-empty dim small">{t("読み込み中…")}</div>
              ) : !currentGhData || !currentGhData.isGitRepo ? (
                <div
                  className="gh-card"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openContextMenu(e.clientX, e.clientY, [
                      ...(!isRemoteActive ? [{ id: "gh-open-folder", label: `📁 ${t("フォルダを開く")}`, onSelect: () => openFolderWithToast(ghTargetCwd) }] : []),
                      { id: "gh-copy-path", label: t("パスをコピー"), onSelect: () => copyTextWithToast(ghTargetCwd, t("パスをコピーしました")) },
                      { type: "separator" },
                      { id: "gh-refresh", label: t("GitHub情報を更新"), disabled: ghLoading, onSelect: () => { void refreshGitHub(); } },
                    ]);
                  }}
                >
                  <div className="gh-card-head">
                    <span className="gh-repo-slug dim">{ghOverviewError ? t("GitHub 情報を取得できません") : t("Gitリポジトリではありません")}</span>
                    <button
                      type="button"
                      className="gh-icon-btn"
                      title={t("GitHub情報を更新")}
                      aria-label={t("GitHub情報を更新")}
                      disabled={ghLoading}
                      onClick={() => void refreshGitHub()}
                    >
                      ↻
                    </button>
                  </div>
                  <div className="dim small" style={{ wordBreak: "break-all" }}>{ghTargetCwd}</div>
                  {ghOverviewError && <div className="gh-notice err">{ghOverviewError}</div>}
                  {currentGhNotice && (
                    <div className={`gh-notice ${currentGhNotice.ok ? "ok" : "err"}`}>{currentGhNotice.text}</div>
                  )}
                </div>
              ) : (
                <>
                  <div
                    className="gh-card"
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openContextMenu(e.clientX, e.clientY, [
                        ...(currentGhData.webUrl
                          ? [
                              { id: "gh-open-web", label: t("GitHub で開く"), onSelect: () => openExternalUrl(currentGhData.webUrl!) },
                              { id: "gh-copy-url", label: t("リポジトリ URL をコピー"), onSelect: () => copyTextWithToast(currentGhData.webUrl!, t("URL をコピーしました")) },
                            ]
                          : []),
                        ...(currentGhData.branch
                          ? [{ id: "gh-copy-branch", label: t("ブランチ名をコピー"), onSelect: () => copyTextWithToast(currentGhData.branch!) }]
                          : []),
                        ...(!isRemoteActive ? [{ id: "gh-open-folder", label: `📁 ${t("フォルダを開く")}`, onSelect: () => openFolderWithToast(ghTargetCwd) }] : []),
                        { type: "separator" },
                        { id: "gh-fetch", label: "Fetch", disabled: ghBusyAction !== null, onSelect: () => { void runGitSync("fetch"); } },
                        { id: "gh-pull", label: "Pull", disabled: ghBusyAction !== null, onSelect: () => { void runGitSync("pull"); } },
                        { id: "gh-push", label: "Push", disabled: ghBusyAction !== null, onSelect: () => { void runGitSync("push"); } },
                        { type: "separator" },
                        { id: "gh-refresh", label: t("GitHub情報を更新"), disabled: ghLoading, onSelect: () => { void refreshGitHub(); } },
                      ]);
                    }}
                  >
                    <div className="gh-card-head">
                      <span className="gh-repo-slug" title={currentGhData.repoSlug || currentGhData.branch || ghTargetCwd}>
                        {currentGhData.repoSlug || currentGhData.branch || "Git"}
                      </span>
                      <div className="gh-head-btns">
                        {currentGhData.webUrl && (
                          <button
                            type="button"
                            className="gh-icon-btn"
                            title={t("GitHub で開く")}
                            aria-label={t("GitHub で開く")}
                            onClick={() => openExternalUrl(currentGhData.webUrl!)}
                          >
                            <ExternalLinkIco size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="gh-icon-btn"
                          title={t("GitHub情報を更新")}
                          aria-label={t("GitHub情報を更新")}
                          disabled={ghLoading}
                          onClick={() => void refreshGitHub()}
                        >
                          ↻
                        </button>
                      </div>
                    </div>
                    <div className="gh-branch-row">
                      <span className="gh-branch" title={currentGhData.upstream ? `${currentGhData.branch ?? ""} -> ${currentGhData.upstream}` : (currentGhData.branch ?? "")}>
                        {currentGhData.branch || "HEAD"}
                      </span>
                      {currentGhData.ahead > 0 && <span className="gh-badge ahead">↑{currentGhData.ahead}</span>}
                      {currentGhData.behind > 0 && <span className="gh-badge behind">↓{currentGhData.behind}</span>}
                    </div>
                    <div className="gh-actions">
                      <button
                        type="button"
                        className="gh-act-btn"
                        disabled={ghBusyAction !== null}
                        onClick={() => void runGitSync("fetch")}
                      >
                        {ghBusyAction === "fetch" ? t("実行中…") : "Fetch"}
                      </button>
                      <button
                        type="button"
                        className="gh-act-btn"
                        disabled={ghBusyAction !== null}
                        onClick={() => void runGitSync("pull")}
                      >
                        {ghBusyAction === "pull" ? t("実行中…") : "Pull"}
                      </button>
                      <button
                        type="button"
                        className="gh-act-btn"
                        disabled={ghBusyAction !== null}
                        onClick={() => void runGitSync("push")}
                      >
                        {ghBusyAction === "push" ? t("実行中…") : "Push"}
                      </button>
                      <button
                        type="button"
                        className={`gh-act-btn primary${ghPrOpen ? " on" : ""}`}
                        disabled={ghBusyAction !== null || !(currentGhData.ghAvailable && currentGhData.ghAuthed && currentGhData.repoSlug)}
                        onClick={() => {
                          if (!ghPrOpen && !ghPrTitle.trim() && currentGhData.branch && currentGhData.branch !== "main" && currentGhData.branch !== "master") {
                            setGhPrTitle(currentGhData.branch.replace(/[-_/]+/g, " "));
                          }
                          setGhPrOpen(!ghPrOpen);
                        }}
                      >
                        {t("PR作成")}
                      </button>
                    </div>
                    {currentGhNotice && (
                      <div className={`gh-notice ${currentGhNotice.ok ? "ok" : "err"}`}>
                        <span>{currentGhNotice.text}</span>
                        {currentGhNotice.url && (
                          <button type="button" className="gh-notice-link" onClick={() => openExternalUrl(currentGhNotice.url!)}>
                            {prNumberFromUrl(currentGhNotice.url) || t("GitHub で開く")} <ExternalLinkIco size={11} />
                          </button>
                        )}
                      </div>
                    )}
                    {ghPrOpen && (
                      <div className="gh-form">
                        <input
                          value={ghPrTitle}
                          onChange={(e) => setGhPrTitle(e.target.value)}
                          placeholder={t("PR のタイトル")}
                          disabled={ghBusyAction === "pr"}
                        />
                        <textarea
                          rows={3}
                          value={ghPrBody}
                          onChange={(e) => setGhPrBody(e.target.value)}
                          placeholder={t("変更の概要を入力…")}
                          disabled={ghBusyAction === "pr"}
                        />
                        <label className="gh-check-row">
                          <input
                            type="checkbox"
                            checked={ghPrDraft}
                            onChange={(e) => setGhPrDraft(e.target.checked)}
                            disabled={ghBusyAction === "pr"}
                          />
                          <span>{t("Draft PR として作成")}</span>
                        </label>
                        <div className="gh-form-actions">
                          <button type="button" className="gh-act-btn" disabled={ghBusyAction === "pr"} onClick={() => setGhPrOpen(false)}>
                            {t("キャンセル")}
                          </button>
                          <button
                            type="button"
                            className="gh-act-btn primary"
                            disabled={ghBusyAction === "pr" || !ghPrTitle.trim()}
                            onClick={() => void submitGhPr()}
                          >
                            {ghBusyAction === "pr" ? t("作成中…") : t("PR を作成")}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {!currentGhData.ghAvailable ? (
                    <div className="gh-notice muted">{t("gh CLI が見つかりません（PR・Issue表示には GitHub CLI が必要です）")}</div>
                  ) : !currentGhData.ghAuthed ? (
                    <div className="gh-notice muted">{t("gh auth login でログインすると PR・Issue を表示できます")}</div>
                  ) : !currentGhData.repoSlug ? (
                    <div className="gh-notice muted">{t("GitHub リモートが未設定です")}</div>
                  ) : (
                    <>
                      {currentGhData.ghError && <div className="gh-notice err">{currentGhData.ghError}</div>}
                      <div className="gh-sec">
                        <div className="gh-sec-head">
                          <span>Pull Requests</span>
                          <span className="rtab-count">{currentGhData.prs.length}</span>
                        </div>
                        {currentGhData.prs.length === 0 ? (
                          <div className="gh-empty-sec dim small">{t("オープンな PR はありません")}</div>
                        ) : (
                          currentGhData.prs.map((pr) => (
                            <div
                              key={pr.number}
                              className="gh-item"
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                openContextMenu(e.clientX, e.clientY, [
                                  { id: "pr-review", label: t("レビュー依頼"), onSelect: () => requestPrReview(pr) },
                                  { id: "pr-open", label: t("GitHub で開く"), onSelect: () => openExternalUrl(pr.url) },
                                  { id: "pr-copy-url", label: t("PR URL をコピー"), onSelect: () => copyTextWithToast(pr.url, t("URL をコピーしました")) },
                                  { id: "pr-copy-branch", label: t("ブランチ名をコピー"), onSelect: () => copyTextWithToast(pr.headRefName) },
                                ]);
                              }}
                            >
                              <div className="gh-item-top">
                                {pr.checksState !== "none" && (
                                  <span
                                    className={`gh-check-dot ${pr.checksState}`}
                                    title={pr.checksState === "pass" ? t("CI チェック成功") : pr.checksState === "fail" ? t("CI チェック失敗") : t("CI チェック実行中")}
                                  />
                                )}
                                <span className="gh-num">#{pr.number}</span>
                                <span className="gh-item-title" title={pr.title}>{pr.title}</span>
                                {pr.isDraft && <span className="gh-badge draft">Draft</span>}
                              </div>
                              <div className="gh-item-meta">
                                <span className="gh-ref" title={`${pr.headRefName} -> ${pr.baseRefName}`}>
                                  {pr.headRefName} → {pr.baseRefName}
                                </span>
                              </div>
                              <div className="gh-item-actions">
                                <button
                                  type="button"
                                  className="gh-act-btn"
                                  onClick={() => requestPrReview(pr)}
                                >
                                  {t("レビュー依頼")}
                                </button>
                                <button
                                  type="button"
                                  className="gh-icon-btn"
                                  title={t("GitHub で開く")}
                                  aria-label={t("GitHub で開く")}
                                  onClick={() => openExternalUrl(pr.url)}
                                >
                                  <ExternalLinkIco size={12} />
                                </button>
                              </div>
                            </div>
                          ))
                        )}
                      </div>

                      <div className="gh-sec">
                        <div className="gh-sec-head">
                          <span>Issues</span>
                          <span className="rtab-count">{currentGhData.issues.length}</span>
                        </div>
                        {currentGhData.issues.length === 0 ? (
                          <div className="gh-empty-sec dim small">{t("オープンな Issue はありません")}</div>
                        ) : (
                          currentGhData.issues.map((issue) => (
                            <div
                              key={issue.number}
                              className="gh-item"
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                openContextMenu(e.clientX, e.clientY, [
                                  { id: "issue-thread", label: t("スレッド作成"), onSelect: () => createThreadFromIssue(issue) },
                                  { id: "issue-open", label: t("GitHub で開く"), onSelect: () => openExternalUrl(issue.url) },
                                  { id: "issue-copy-url", label: t("Issue URL をコピー"), onSelect: () => copyTextWithToast(issue.url, t("URL をコピーしました")) },
                                ]);
                              }}
                            >
                              <div className="gh-item-top">
                                <span className="gh-num">#{issue.number}</span>
                                <span className="gh-item-title" title={issue.title}>{issue.title}</span>
                              </div>
                              {issue.labels.length > 0 && (
                                <div className="gh-labels">
                                  {issue.labels.slice(0, 5).map((lb) => (
                                    <span key={lb} className="gh-label">{lb}</span>
                                  ))}
                                </div>
                              )}
                              <div className="gh-item-actions">
                                <button
                                  type="button"
                                  className="gh-act-btn"
                                  onClick={() => createThreadFromIssue(issue)}
                                >
                                  {t("スレッド作成")}
                                </button>
                                <button
                                  type="button"
                                  className="gh-icon-btn"
                                  title={t("GitHub で開く")}
                                  aria-label={t("GitHub で開く")}
                                  onClick={() => openExternalUrl(issue.url)}
                                >
                                  <ExternalLinkIco size={12} />
                                </button>
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}
          {activeRightTab === "info" && (
            <div
              className="info-pane"
              onContextMenu={(e) => {
                if (isRemoteActive && activeRemotePeer && activeRemoteChat) {
                  e.preventDefault();
                  e.stopPropagation();
                  openContextMenu(e.clientX, e.clientY, [
                    { id: "info-copy-title", label: t("スレッド名をコピー"), onSelect: () => copyTextWithToast(activeRemoteChat.title) },
                    { id: "info-copy-cwd", label: t("作業フォルダのパスをコピー"), onSelect: () => copyTextWithToast(activeRemoteChat.cwd, t("パスをコピーしました")) },
                    { id: "info-copy-id", label: t("スレッド ID をコピー"), onSelect: () => copyTextWithToast(activeRemoteChat.id) },
                    { id: "info-copy-url", label: t("URL をコピー"), onSelect: () => copyTextWithToast(activeRemotePeer.url, t("URL をコピーしました")) },
                  ]);
                } else if (activeChat) {
                  e.preventDefault();
                  e.stopPropagation();
                  openContextMenu(e.clientX, e.clientY, [
                    { id: "info-open-cwd", label: `📁 ${t("作業フォルダを開く")}`, onSelect: () => openFolderWithToast(activeChat.cwd) },
                    { id: "info-copy-cwd", label: t("作業フォルダのパスをコピー"), onSelect: () => copyTextWithToast(activeChat.cwd, t("パスをコピーしました")) },
                    { id: "info-copy-title", label: t("スレッド名をコピー"), onSelect: () => copyTextWithToast(activeChat.title) },
                    { id: "info-copy-id", label: t("スレッド ID をコピー"), onSelect: () => copyTextWithToast(activeChat.id) },
                    ...(!activeChat.dmAgent
                      ? [
                          { type: "separator" as const },
                          {
                            id: "info-restore",
                            label: t("履歴を復元"),
                            onSelect: () => {
                              void restoreFromTranscript(activeChat).then((n) =>
                                setRestoreNote(n < 0 ? "全文ファイルがありません" : n === 0 ? "復元できる投稿はありませんでした" : `${n}件を復元しました`),
                              );
                            },
                          },
                        ]
                      : []),
                  ]);
                }
              }}
            >
              {(isRemoteActive ? activeRemoteChat : activeChat) && <React.Suspense fallback={null}><ConversationOverview
                key={JSON.stringify([activeRemotePeer?.id, (isRemoteActive ? activeRemoteChat : activeChat)?.id])}
                chatId={(isRemoteActive ? activeRemoteChat : activeChat)!.id} root={diffCwd}
                peerId={isRemoteActive ? activeRemotePeer?.id ?? null : null} messages={displayMsgs}
                runs={isRemoteActive ? remoteRunsList : Object.values(ui.runs ?? {})}
                busy={isRemoteActive ? (activeRemoteChat?.busyAgents ?? []).map(remoteAgentName) : activeChat ? chatBusyAgents(activeChat.id).map(agentName) : []}
                openFile={openProjectFile} openUrl={openBrowserUrl} openTasks={() => openRightTab("tasks")} openDiff={() => openRightTab("diff")} /></React.Suspense>}
              {isRemoteActive && activeRemotePeer && activeRemoteChat ? (() => {
                const proj = activeRemoteChat.projectId
                  ? activeRemoteRuntime?.summary?.projects.find((p) => p.id === activeRemoteChat.projectId)
                  : undefined;
                const counts = { agent: 0, user: 0, system: 0, activity: 0 } as Record<string, number>;
                for (const m of activeRemoteMsgs) if (m.kind in counts) counts[m.kind] += 1;
                const memberIds = activeRemoteChat.dmAgent ? [activeRemoteChat.dmAgent] : remoteParticipantsOf(activeRemoteChat);
                const remoteOnline = activeRemoteRuntime?.status === "online";
                const rSessionSet = new Set(activeRemoteChat.sessionAgents ?? []);
                return (
                  <>
                    <div className="info-sec">{t("リモートホスト")}</div>
                    <div className="info-row"><span>{t("リモートマシン")}</span><b>🌐 {activeRemotePeer.label}</b></div>
                    <div className="info-row"><span>URL</span><b className="mono">{activeRemotePeer.url}</b></div>
                    <div className="info-sec">スレッド</div>
                    <div className="info-row"><span>タイトル</span><b>{activeRemoteChat.title}</b></div>
                    {proj && <div className="info-row"><span>プロジェクト</span><b>{proj.name}</b></div>}
                    <div className="info-row"><span>作業フォルダ</span><b className="mono">{activeRemoteChat.cwd}</b></div>
                    <div className="info-row"><span>作成</span><b>{new Date(activeRemoteChat.createdAt).toLocaleString("ja-JP", { hour12: false })}</b></div>
                    <div className="info-row"><span>発言数</span><b>エージェント {counts.agent}・あなた {counts.user}・システム {counts.system}・アクティビティ {counts.activity}</b></div>
                    {!activeRemoteChat.dmAgent && (
                      <>
                        {activeRemoteChat.threadSummary && (
                          <>
                            <div className="info-sec">{t("スレッド要約（司書メモリ）")}</div>
                            <div className="decision-log-box">
                              <div className="small">{activeRemoteChat.threadSummary}</div>
                            </div>
                          </>
                        )}
                        <div className="info-sec">{t("確定事項（Decision Log）")}</div>
                        <div className="decision-log-box">
                          {(activeRemoteChat.decisionLog ?? []).length === 0 ? (
                            <div className="dim small">{t("[[decision]] への回答や Conductor / Observer の [[pin:...]] で自動記録されます。手動で追加することもできます。")}</div>
                          ) : (
                            <ol className="decision-log-list">
                              {(activeRemoteChat.decisionLog ?? []).map((item, idx) => (
                                <li key={`${idx}:${item.slice(0, 16)}`} className="decision-log-item">
                                  {editingDecisionIdx === idx ? (
                                    <div className="decision-log-edit">
                                      <input
                                        value={editingDecisionText}
                                        onChange={(e) => setEditingDecisionText(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" && editingDecisionText.trim() && remoteOnline) {
                                            onEditRemoteDecisionLog?.(activeRemotePeer.id, activeRemoteChat.id, idx, editingDecisionText);
                                            setEditingDecisionIdx(null);
                                          } else if (e.key === "Escape") {
                                            setEditingDecisionIdx(null);
                                          }
                                        }}
                                        autoFocus
                                      />
                                      <button
                                        className="mini"
                                        disabled={!remoteOnline || !editingDecisionText.trim()}
                                        onClick={() => {
                                          onEditRemoteDecisionLog?.(activeRemotePeer.id, activeRemoteChat.id, idx, editingDecisionText);
                                          setEditingDecisionIdx(null);
                                        }}
                                      >{t("保存")}</button>
                                      <button className="mini" onClick={() => setEditingDecisionIdx(null)}>{t("キャンセル")}</button>
                                    </div>
                                  ) : (
                                    <div className="decision-log-row">
                                      <span className="decision-log-text">{item}</span>
                                      {remoteOnline && onEditRemoteDecisionLog && onRemoveRemoteDecisionLog && (
                                        <span className="decision-log-actions">
                                          <button
                                            className="mini"
                                            onClick={() => {
                                              setEditingDecisionIdx(idx);
                                              setEditingDecisionText(item);
                                            }}
                                          >{t("編集")}</button>
                                          <button
                                            className="mini"
                                            onClick={() => {
                                              if (editingDecisionIdx === idx) setEditingDecisionIdx(null);
                                              onRemoveRemoteDecisionLog(activeRemotePeer.id, activeRemoteChat.id, idx);
                                            }}
                                          >{t("削除")}</button>
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </li>
                              ))}
                            </ol>
                          )}
                          {remoteOnline && onAddRemoteDecisionLog && (
                            <div className="decision-log-add">
                              <input
                                value={decisionDraft}
                                placeholder={t("確定事項を手動追加…")}
                                onChange={(e) => setDecisionDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && !e.nativeEvent.isComposing && decisionDraft.trim()) {
                                    onAddRemoteDecisionLog(activeRemotePeer.id, activeRemoteChat.id, decisionDraft);
                                    setDecisionDraft("");
                                  }
                                }}
                              />
                              <button
                                className="mini"
                                disabled={!decisionDraft.trim()}
                                onClick={() => {
                                  if (!decisionDraft.trim()) return;
                                  onAddRemoteDecisionLog(activeRemotePeer.id, activeRemoteChat.id, decisionDraft);
                                  setDecisionDraft("");
                                }}
                              >{t("追加")}</button>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                    <div className="info-sec info-sec-row">
                      <span>{t("参加エージェント")}</span>
                      {remoteOnline && onResetRemoteSessions && !activeRemoteChat.dmAgent && memberIds.some((id) => rSessionSet.has(id) && !activeRemoteChat.busyAgents.includes(id)) && (
                        <button
                          className="mini"
                          onClick={() => onResetRemoteSessions(activeRemotePeer.id, activeRemoteChat.id, memberIds)}
                        >{t("待機中を全員リセット")}</button>
                      )}
                    </div>
                    {memberIds.map((id) => {
                      const ag = remoteAgentList.find((a) => a.id === id);
                      const ut = activeRemoteRuntime?.summary?.usageTotals?.[`${activeRemoteChat.id}:${id}`];
                      const total = ut ? ut.in + ut.cache + ut.out : 0;
                      const rl = ag?.rateLimits;
                      const isBusy = activeRemoteChat.busyAgents.includes(id);
                      const hasSession = rSessionSet.has(id);
                      return (
                        <div key={id} className="info-agent">
                          <div className="info-row"><span>{remoteAgentName(id)}</span><b>{isBusy ? "応答中" : ag?.off ? "OFF" : "待機中"}</b></div>
                          {ag?.model && <div className="info-row"><span>モデル</span><b>{[ag.model, ag.effort].filter(Boolean).join(" ")}</b></div>}
                          {hasSession && remoteOnline && onResetRemoteSessions && (
                            <div className="info-row">
                              <span>セッション</span>
                              <b className="info-session-cell">
                                <button
                                  className="mini"
                                  disabled={isBusy}
                                  title={isBusy ? t("応答中はリセットできません") : t("このエージェントのコンテキストをリセット")}
                                  onClick={() => onResetRemoteSessions(activeRemotePeer.id, activeRemoteChat.id, [id])}
                                >{t("リセット")}</button>
                              </b>
                            </div>
                          )}
                          {ut && total > 0 && <div className="info-row"><span>トークン</span><b>計 {total.toLocaleString()}（入力 {ut.in.toLocaleString()}・キャッシュ {ut.cache.toLocaleString()}・出力 {ut.out.toLocaleString()}）</b></div>}
                          {rl && rl.windows.map((w) => (
                            <div key={w.key} className="info-row"><span>{winLabel(w.key)}</span><b>残り {Math.round(w.remaining * 100)}%{w.resetsAt ? `（${fmtReset(w.resetsAt)} リセット）` : ""}</b></div>
                          ))}
                        </div>
                      );
                    })}
                  </>
                );
              })() : !activeChat ? (
                <div className="dim small">（スレッド未選択）</div>
              ) : (() => {
                const proj = activeChat.projectId ? ui.projects.find((p) => p.id === activeChat.projectId) : undefined;
                const counts = { agent: 0, user: 0, system: 0, activity: 0 } as Record<string, number>;
                for (const m of activeMsgs) if (m.kind in counts) counts[m.kind] += 1;
                const memberIds = activeChat.dmAgent ? [activeChat.dmAgent] : participantsOf(activeChat);
                return (
                  <>
                    <div className="info-sec">スレッド</div>
                    <div className="info-row"><span>タイトル</span><b>{activeChat.title}</b></div>
                    <div className="info-row"><span>種別</span><b>{activeChat.dmAgent ? `DM（${agentName(activeChat.dmAgent)}）` : proj ? "プロジェクトのスレッド" : "プロジェクトなしスレッド"}</b></div>
                    {proj && <div className="info-row"><span>プロジェクト</span><b>{proj.name}</b></div>}
                    <div className="info-row"><span>作業フォルダ</span><b className="mono">{activeChat.cwd}</b></div>
                    <div className="info-row"><span>作成</span><b>{new Date(activeChat.createdAt).toLocaleString("ja-JP", { hour12: false })}</b></div>
                    <div className="info-row"><span>発言数</span><b>エージェント {counts.agent}・あなた {counts.user}・システム {counts.system}・アクティビティ {counts.activity}</b></div>
                    {!activeChat.dmAgent && (
                      <div className="info-row"><span>履歴の復元</span><b><button className="mini" onClick={() => { void restoreFromTranscript(activeChat).then((n) => setRestoreNote(n < 0 ? "全文ファイルがありません" : n === 0 ? "復元できる投稿はありませんでした" : `${n}件を復元しました`)); }}>全文ファイルから復元</button>{restoreNote && <span className="dim small"> {restoreNote}</span>}</b></div>
                    )}
                    {!activeChat.dmAgent && (
                      <>
                        <div className="info-sec">{t("スレッド要約（司書メモリ）")}</div>
                        <div className="decision-log-box">
                          {editingSummary ? (
                            <div className="decision-log-edit">
                              <input
                                value={summaryDraft}
                                onChange={(e) => setSummaryDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    onUpdateThreadSummary(activeChat.id, summaryDraft);
                                    setEditingSummary(false);
                                  } else if (e.key === "Escape") {
                                    setEditingSummary(false);
                                  }
                                }}
                                autoFocus
                              />
                              <button
                                className="mini"
                                onClick={() => {
                                  onUpdateThreadSummary(activeChat.id, summaryDraft);
                                  setEditingSummary(false);
                                }}
                              >{t("保存")}</button>
                              <button className="mini" onClick={() => setEditingSummary(false)}>{t("キャンセル")}</button>
                            </div>
                          ) : activeChat.threadSummary ? (
                            <div className="decision-log-row">
                              <span className="decision-log-text">{activeChat.threadSummary}</span>
                              <span className="decision-log-actions">
                                <button
                                  className="mini"
                                  onClick={() => {
                                    setSummaryDraft(activeChat.threadSummary ?? "");
                                    setEditingSummary(true);
                                  }}
                                >{t("編集")}</button>
                                <button
                                  className="mini"
                                  onClick={() => onUpdateThreadSummary(activeChat.id, "")}
                                >{t("クリア")}</button>
                              </span>
                            </div>
                          ) : (
                            <div className="decision-log-row">
                              <span className="dim small">{t("Observer（司書）の [[summary:...]] で自動更新されます。手動で編集することもできます。")}</span>
                              <span className="decision-log-actions">
                                <button
                                  className="mini"
                                  onClick={() => {
                                    setSummaryDraft("");
                                    setEditingSummary(true);
                                  }}
                                >{t("編集")}</button>
                              </span>
                            </div>
                          )}
                        </div>
                        <div className="info-sec">{t("確定事項（Decision Log）")}</div>
                        <div className="decision-log-box">
                          {(activeChat.decisionLog ?? []).length === 0 ? (
                            <div className="dim small">{t("[[decision]] への回答や Conductor / Observer の [[pin:...]] で自動記録されます。手動で追加することもできます。")}</div>
                          ) : (
                            <ol className="decision-log-list">
                              {(activeChat.decisionLog ?? []).map((item, idx) => (
                                <li key={`${idx}:${item.slice(0, 16)}`} className="decision-log-item">
                                  {editingDecisionIdx === idx ? (
                                    <div className="decision-log-edit">
                                      <input
                                        value={editingDecisionText}
                                        onChange={(e) => setEditingDecisionText(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" && editingDecisionText.trim()) {
                                            onEditDecisionLog(activeChat.id, idx, editingDecisionText);
                                            setEditingDecisionIdx(null);
                                          } else if (e.key === "Escape") {
                                            setEditingDecisionIdx(null);
                                          }
                                        }}
                                        autoFocus
                                      />
                                      <button
                                        className="mini"
                                        disabled={!editingDecisionText.trim()}
                                        onClick={() => {
                                          onEditDecisionLog(activeChat.id, idx, editingDecisionText);
                                          setEditingDecisionIdx(null);
                                        }}
                                      >{t("保存")}</button>
                                      <button className="mini" onClick={() => setEditingDecisionIdx(null)}>{t("キャンセル")}</button>
                                    </div>
                                  ) : (
                                    <div className="decision-log-row">
                                      <span className="decision-log-text">{item}</span>
                                      <span className="decision-log-actions">
                                        <button
                                          className="mini"
                                          onClick={() => {
                                            setEditingDecisionIdx(idx);
                                            setEditingDecisionText(item);
                                          }}
                                        >{t("編集")}</button>
                                        <button
                                          className="mini"
                                          onClick={() => {
                                            if (editingDecisionIdx === idx) setEditingDecisionIdx(null);
                                            onRemoveDecisionLog(activeChat.id, idx);
                                          }}
                                        >{t("削除")}</button>
                                      </span>
                                    </div>
                                  )}
                                </li>
                              ))}
                            </ol>
                          )}
                          <div className="decision-log-add">
                            <input
                              value={decisionDraft}
                              placeholder={t("確定事項を手動追加…")}
                              onChange={(e) => setDecisionDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !e.nativeEvent.isComposing && decisionDraft.trim()) {
                                  onAddDecisionLog(activeChat.id, decisionDraft);
                                  setDecisionDraft("");
                                }
                              }}
                            />
                            <button
                              className="mini"
                              disabled={!decisionDraft.trim()}
                              onClick={() => {
                                if (!decisionDraft.trim()) return;
                                onAddDecisionLog(activeChat.id, decisionDraft);
                                setDecisionDraft("");
                              }}
                            >{t("追加")}</button>
                          </div>
                        </div>
                      </>
                    )}
                    <div className="info-sec info-sec-row">
                      <span>{t("参加エージェント")}</span>
                      {!activeChat.dmAgent && memberIds.some((id) => !!activeChat.sessions[id] && agentStatus(id) !== "busy") && (
                        <button
                          className="mini"
                          onClick={() => onResetAgentSessions(activeChat.id, memberIds)}
                        >{t("待機中を全員リセット")}</button>
                      )}
                    </div>
                    {memberIds.map((id) => {
                      const ut = ui.usageTotals?.[`${activeChat.id}:${id}`];
                      const total = ut ? ut.in + ut.cache + ut.out : 0;
                      const rl = rateLimitsForAgent(ui, id);
                      const sid = activeChat.sessions[id];
                      const isBusy = agentStatus(id) === "busy";
                      return (
                        <div key={id} className="info-agent">
                          <div className="info-row"><span>{agentName(id)}</span><b>{isBusy ? "応答中" : agentStatus(id) === "idle" ? "待機中" : "未確認"}</b></div>
                          {partModelEffort(activeChat, id) && <div className="info-row"><span>モデル</span><b>{partModelEffort(activeChat, id)}</b></div>}
                          {sid && (
                            <div className="info-row">
                              <span>セッション</span>
                              <b className="info-session-cell">
                                <span className="mono">{sid.length > 18 ? `${sid.slice(0, 18)}…` : sid}</span>
                                <button
                                  className="mini"
                                  disabled={isBusy}
                                  title={isBusy ? t("応答中はリセットできません") : t("このエージェントのコンテキストをリセット")}
                                  onClick={() => onResetAgentSessions(activeChat.id, [id])}
                                >{t("リセット")}</button>
                              </b>
                            </div>
                          )}
                          {ut && total > 0 && <div className="info-row"><span>トークン</span><b>計 {total.toLocaleString()}（入力 {ut.in.toLocaleString()}・キャッシュ {ut.cache.toLocaleString()}・出力 {ut.out.toLocaleString()}）</b></div>}
                          {rl && rl.windows.map((w) => (
                            <div key={w.key} className="info-row"><span>{winLabel(w.key)}</span><b>残り {Math.round(w.remaining * 100)}%{w.resetsAt ? `（${fmtReset(w.resetsAt)} リセット）` : ""}</b></div>
                          ))}
                        </div>
                      );
                    })}
                    {proj && (
                      <>
                        <div className="info-sec">プロジェクト</div>
                        <div className="info-row"><span>フォルダ</span><b className="mono">{proj.folder}</b></div>
                        <div className="info-row"><span>スレッド数</span><b>{ui.chats.filter((c) => c.projectId === proj.id).length}</b></div>
                      </>
                    )}
                  </>
                );
              })()}
            </div>
          )}
          {activeRightTab === "activity" && (() => {
            const activityMsgs = displayMsgs.filter((m) => m.kind === "activity");
            const allActivityText = activityMsgs.map((m) => `[${m.agentId ?? "?"}] $ ${m.text}`).join("\n");
            const canInsertActivity = (activeChat || (isRemoteActive && activeRemoteChat)) && (!isRemoteActive || activeRemoteRuntime?.status === "online");
            return (
              <div
                className="term-body activity-body"
                ref={termRef}
                onContextMenu={(e) => {
                  if (!allActivityText) return;
                  e.preventDefault();
                  e.stopPropagation();
                  openContextMenu(e.clientX, e.clientY, [
                    { id: "act-copy-all", label: t("すべての活動ログをコピー"), onSelect: () => copyTextWithToast(allActivityText) },
                  ]);
                }}
              >
                {activityMsgs.map((m) => {
                  const lineText = `[${m.agentId ?? "?"}] $ ${m.text}`;
                  return (
                    <div
                      key={m.id}
                      className={`term-line ${m.toolStatus ?? ""}`}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        openContextMenu(e.clientX, e.clientY, [
                          { id: "act-copy-line", label: t("この行をコピー"), onSelect: () => copyTextWithToast(lineText) },
                          ...(canInsertActivity
                            ? [{ id: "act-insert", label: t("入力欄に挿入"), onSelect: () => insertIntoComposer(m.text) }]
                            : []),
                          { type: "separator" },
                          { id: "act-copy-all", label: t("すべての活動ログをコピー"), onSelect: () => copyTextWithToast(allActivityText) },
                        ]);
                      }}
                    >
                      {lineText}
                    </div>
                  );
                })}
                {activityMsgs.length === 0 && <div className="term-line dim">（ツール実行がここに流れます）</div>}
              </div>
            );
          })()}
        </aside>
        );
}
