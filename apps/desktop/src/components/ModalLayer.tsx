import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t, tf } from "../i18n";
import type {
  AdapterInfo,
  AgentInstance,
  AppModal,
  ChatThread,
  DescribeResult,
  GitHubRepo,
  UiState,
} from "../types";
import {
  AGENT_COLORS,
  adapterIdOf,
  effectiveAgents,
  inferRepoFolderName,
  normalizeDescribe,
  uid,
} from "../helpers";
import {
  THREAD_AGENT_ROLES,
  normalizeParticipantRoles,
  parseThreadAgentRole,
  type ThreadAgentRole,
} from "../thread-roles";
import { FolderIco } from "./Icons";

// is exclusive: while one is picked every other agent is disabled,
// and while any other agent is picked it is disabled (protocol
// v1.6 §5).
export function toggleParticipant(picked: string[], id: string, standalone: Record<string, boolean>): string[] {
  if (picked.includes(id)) return picked.filter((x) => x !== id);
  if (standalone[id]) return [id];
  return [...picked.filter((x) => !standalone[x]), id];
}

export function ParticipantChecklist({ adapters, standalone, picked, onToggle, agentOff, agentNames, roles, onRoleChange }: {
  adapters: AdapterInfo[];
  standalone: Record<string, boolean>;
  picked: string[];
  onToggle: (id: string) => void;
  agentOff?: Record<string, boolean>;
  agentNames?: Record<string, string>;
  roles?: Record<string, ThreadAgentRole>;
  onRoleChange?: (id: string, role: ThreadAgentRole | "") => void;
}) {
  const soloPicked = picked.find((id) => standalone[id]);
  const showRoles = Boolean(onRoleChange) && picked.length >= 2;
  return (
    <>
      {adapters.map((a) => {
        const isSolo = !!standalone[a.id];
        const disabled = !!agentOff?.[a.id] || (soloPicked ? a.id !== soloPicked : isSolo && picked.length > 0);
        const checked = picked.includes(a.id);
        return (
          <div key={a.id} className="setting-row participant-pick-row">
            <label className="participant-pick-label">
              <input type="checkbox" disabled={disabled} checked={checked} onChange={() => onToggle(a.id)} />
              <span className="thread-dot" style={{ background: AGENT_COLORS[a.id] ?? "#666" }} />
              {agentNames?.[a.id] ?? a.name} <span className="dim small">@{a.id}</span>
              {isSolo && <span className="dim small">{t("（単独利用のみ：他のエージェントと併用できません）")}</span>}
              {!!agentOff?.[a.id] && <span className="dim small">{t("（設定で OFF 中）")}</span>}
            </label>
            {showRoles && checked && onRoleChange && (
              <select
                className={`role-pick-select${roles?.[a.id] ? "" : " unset"}`}
                aria-label={`${agentNames?.[a.id] ?? a.name} Role`}
                value={roles?.[a.id] ?? ""}
                onChange={(e) => onRoleChange(a.id, parseThreadAgentRole(e.target.value) ?? "")}
              >
                <option value="">{t("Role未決定")}</option>
                {THREAD_AGENT_ROLES.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            )}
          </div>
        );
      })}
    </>
  );
}

// Loads the adapter list plus each adapter's standalone-only flag
// (from its describe). Used by both participant pickers.
async function loadParticipantChoices(): Promise<{ list: AdapterInfo[]; standalone: Record<string, boolean> }> {
  const list = await invoke<AdapterInfo[]>("list_adapters");
  const standalone: Record<string, boolean> = {};
  await Promise.all(list.map(async (a) => {
    try {
      const d = await invoke<DescribeResult>("adapter_describe", { adapterId: a.id });
      standalone[a.id] = normalizeDescribe(d).capabilities?.orchestration === false;
    } catch { standalone[a.id] = false; }
  }));
  return { list, standalone };
}

// Expand an adapter-level choice list to agent instances (the
// harness/agent split): added instances appear next to their
// adapter's default instance and inherit its standalone flag.
export function expandInstances(ui: { agents?: AgentInstance[]; agentNames?: Record<string, string> }, list: AdapterInfo[], standalone: Record<string, boolean>): { list: AdapterInfo[]; standalone: Record<string, boolean> } {
  const out = effectiveAgents(ui, list);
  const solo: Record<string, boolean> = {};
  for (const a of out) solo[a.id] = standalone[adapterIdOf(ui, a.id)] ?? false;
  return { list: out, standalone: solo };
}

export function ParticipantsEditor({ chat, ui, setUi, close }: {
  chat: ChatThread; ui: UiState; setUi: React.Dispatch<React.SetStateAction<UiState>>; close: () => void;
}) {
  const [adapters, setAdapters] = useState<AdapterInfo[]>([]);
  const [standalone, setStandalone] = useState<Record<string, boolean>>({});
  const [picked, setPicked] = useState<string[] | null>(null);
  const [roles, setRoles] = useState<Record<string, ThreadAgentRole>>(() => normalizeParticipantRoles(chat.participantRoles));
  useEffect(() => {
    loadParticipantChoices().then(({ list, standalone: solo }) => {
      const ex = expandInstances(ui, list, solo);
      setAdapters(ex.list);
      setStandalone(ex.standalone);
      // "Everyone" excludes standalone-only agents (they join only
      // as an explicitly chosen sole participant).
      setPicked(chat.participants ?? ex.list.filter((a) => !ex.standalone[a.id]).map((a) => a.id));
    }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggle = (id: string) =>
    setPicked((prev) => (prev === null ? prev : toggleParticipant(prev, id, standalone)));
  const setRoleFor = (id: string, role: ThreadAgentRole | "") => {
    setRoles((prev) => {
      const next = { ...prev };
      if (role) next[id] = role;
      else delete next[id];
      return next;
    });
  };
  return (
    <>
      <h3>{t("スレッドの参加者")}</h3>
      <p className="dim small">{t("このスレッドの新着通知は、参加しているエージェントにだけ届きます。")}</p>
      {picked !== null && picked.length >= 2 && (
        <p className="dim small">{t("複数エージェントスレッドでは各エージェントの Role（Conductor / Executor / Reviewer）を設定できます。全員の Role が決定するまで開発作業には着手しません。Conductor は他のエージェントの Role を設定できます。")}</p>
      )}
      {picked === null && <p className="dim">{t("読み込み中…")}</p>}
      {picked !== null && (
        <ParticipantChecklist adapters={adapters} standalone={standalone} picked={picked} onToggle={toggle} agentOff={ui.agentOff} agentNames={ui.agentNames} roles={roles} onRoleChange={setRoleFor} />
      )}
      <div className="modal-actions">
        <button onClick={close}>{t("キャンセル")}</button>
        <button className="primary" disabled={!picked || picked.length === 0} onClick={() => {
          if (!picked) return;
          const cleanRoles = picked.length >= 2 ? normalizeParticipantRoles(roles, picked) : {};
          setUi((prev) => ({
            ...prev,
            chats: prev.chats.map((x) => {
              if (x.id !== chat.id) return x;
              const nextChat: ChatThread = { ...x, participants: picked };
              if (Object.keys(cleanRoles).length > 0) nextChat.participantRoles = cleanRoles;
              else delete nextChat.participantRoles;
              return nextChat;
            }),
          }));
          close();
        }}>{t("保存")}</button>
      </div>
    </>
  );
}

export function ModalLayer({ modal, setModal, ui, setUi, defaultRoot, onPickProject }: {
  modal: NonNullable<AppModal>; setModal: (m: AppModal) => void; ui: UiState;
  setUi: React.Dispatch<React.SetStateAction<UiState>>;
  defaultRoot: string;
  onPickProject?: (projectId: string | null, participants?: string[], participantRoles?: Record<string, ThreadAgentRole>) => void;
}) {
  const effectiveDefaultFolder = (ui.defaultProjectFolder ?? "").trim() || defaultRoot;
  const [name, setName] = useState("");
  const [folder, setFolder] = useState(() => ui.defaultProjectFolder ?? "");
  const [memory, setMemory] = useState<string | null>(null);
  // Project modal: local folder vs GitHub clone
  const [projMode, setProjMode] = useState<"local" | "github">("local");
  const [ghRepos, setGhRepos] = useState<GitHubRepo[]>([]);
  const [ghReposLoaded, setGhReposLoaded] = useState(false);
  const [ghReposLoading, setGhReposLoading] = useState(false);
  const [ghReposMeta, setGhReposMeta] = useState<{ ghAvailable: boolean; ghAuthed: boolean; error: string | null } | null>(null);
  const [ghRepoQuery, setGhRepoQuery] = useState("");
  const [ghRepoUrl, setGhRepoUrl] = useState("");
  const [ghParentDir, setGhParentDir] = useState(() => effectiveDefaultFolder);
  const ghParentDirEditedRef = useRef(false);
  useEffect(() => {
    if (!ghParentDirEditedRef.current && !ghParentDir && effectiveDefaultFolder) {
      setGhParentDir(effectiveDefaultFolder);
    }
  }, [effectiveDefaultFolder, ghParentDir]);
  const [ghFolderName, setGhFolderName] = useState("");
  const [ghFolderEdited, setGhFolderEdited] = useState(false);
  const [ghCloning, setGhCloning] = useState(false);
  const [ghCloneError, setGhCloneError] = useState<string | null>(null);
  const loadGhRepos = async () => {
    setGhReposLoading(true);
    try {
      const res = await invoke<{ ghAvailable: boolean; ghAuthed: boolean; repos: GitHubRepo[]; error: string | null }>(
        "github_list_repos",
        {},
      );
      setGhRepos(res.repos ?? []);
      setGhReposMeta({ ghAvailable: res.ghAvailable, ghAuthed: res.ghAuthed, error: res.error });
    } catch (err) {
      setGhRepos([]);
      setGhReposMeta({ ghAvailable: false, ghAuthed: false, error: String(err) });
    } finally {
      setGhReposLoaded(true);
      setGhReposLoading(false);
    }
  };
  useEffect(() => {
    if (modal.kind === "project" && projMode === "github" && !ghReposLoaded && !ghReposLoading) {
      void loadGhRepos();
    }
  }, [modal.kind, projMode, ghReposLoaded, ghReposLoading]);
  const filteredGhRepos = useMemo(() => {
    const q = ghRepoQuery.trim().toLowerCase();
    if (!q) return ghRepos;
    return ghRepos.filter((r) =>
      r.nameWithOwner.toLowerCase().includes(q) || (r.description ?? "").toLowerCase().includes(q),
    );
  }, [ghRepos, ghRepoQuery]);
  const runCloneProject = async () => {
    if (ghCloning || !ghRepoUrl.trim() || !ghParentDir.trim()) return;
    setGhCloning(true);
    setGhCloneError(null);
    try {
      const res = await invoke<{ path: string; name: string }>("github_clone_repo", {
        repoUrl: ghRepoUrl.trim(),
        parentDir: ghParentDir.trim(),
        ...(ghFolderName.trim() ? { folderName: ghFolderName.trim() } : {}),
      });
      setUi((prev) => ({
        ...prev,
        projects: [...prev.projects, { id: uid("p"), name: res.name, folder: res.path, archived: false, collapsed: false }],
      }));
      setModal(null);
    } catch (err) {
      setGhCloneError(String(err));
    } finally {
      setGhCloning(false);
    }
  };
  // New-thread flow: step 1 picks the project, step 2 the
  // participants (null = still on step 1).
  const [ntProject, setNtProject] = useState<{ id: string | null } | null>(null);
  const [ntAdapters, setNtAdapters] = useState<AdapterInfo[]>([]);
  const [ntStandalone, setNtStandalone] = useState<Record<string, boolean>>({});
  const [ntPicked, setNtPicked] = useState<string[]>([]);
  const [ntRoles, setNtRoles] = useState<Record<string, ThreadAgentRole>>({});
  const setNtRoleFor = (id: string, role: ThreadAgentRole | "") => {
    setNtRoles((prev) => {
      const next = { ...prev };
      if (role) next[id] = role;
      else delete next[id];
      return next;
    });
  };
  useEffect(() => {
    if (modal.kind !== "newThread") return;
    loadParticipantChoices().then(({ list, standalone }) => {
      const ex = expandInstances(ui, list, standalone);
      setNtAdapters(ex.list);
      setNtStandalone(ex.standalone);
      setNtPicked(ex.list.filter((a) => !ex.standalone[a.id]).map((a) => a.id));
    }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const project = modal.kind === "memory" || modal.kind === "rename" ? ui.projects.find((p) => p.id === modal.projectId) : undefined;
  const thread = modal.kind === "renameThread" || modal.kind === "participants" ? ui.chats.find((c) => c.id === modal.chatId) : undefined;

  useEffect(() => {
    if (modal.kind === "memory" && project) {
      invoke<string>("read_project_memory", { folder: project.folder }).then(setMemory).catch(() => setMemory(""));
    }
    if (modal.kind === "rename" && project) setName(project.name);
    if (modal.kind === "renameThread" && thread) setName(thread.title);
  }, [modal.kind, project?.id, thread?.id]);

  const close = () => { if (!ghCloning) setModal(null); };
  const closeRef = useRef(close);
  closeRef.current = close;
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!boxRef.current?.contains(document.activeElement)) boxRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      // A stray Escape must not throw away a long text being written.
      if (event.target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <div className="modal-bg" onClick={close}>
      <div ref={boxRef} role="dialog" aria-modal="true" tabIndex={-1} className={`modal${modal.kind === "project" && projMode === "github" ? " modal-wide" : ""}`} onClick={(e) => e.stopPropagation()}>
        {modal.kind === "newThread" && ntProject === null && (
          <>
            <h3>{t("新規スレッドのプロジェクト")}</h3>
            <p className="dim small">{t("スレッドを作るプロジェクトを選んでください。作業フォルダはプロジェクトのフォルダになります。次に参加エージェントを選びます。")}</p>
            <div className="pick-list">
              {ui.projects.map((p) => (
                <button key={p.id} className="pick-item" onClick={() => setNtProject({ id: p.id })}>
                  <span className="pick-name"><FolderIco size={15} /> {p.name}</span>
                  <span className="dim small">{p.folder}</span>
                  {ui.activeWorkspace === p.id && <span className="dim small">{t("（現在のワークスペース）")}</span>}
                </button>
              ))}
              <button className="pick-item" onClick={() => setNtProject({ id: null })}>
                <span className="pick-name">{t("プロジェクトなし")}</span>
                <span className="dim small">{t("既定のフォルダで作成します")}</span>
              </button>
            </div>
            <div className="modal-actions">
              <button onClick={close}>{t("キャンセル")}</button>
            </div>
          </>
        )}
        {modal.kind === "newThread" && ntProject !== null && (
          <>
            <h3>{t("参加エージェント")}</h3>
            <p className="dim small">
              {tf("プロジェクト: {name}。", { name: ntProject.id ? (ui.projects.find((p) => p.id === ntProject.id)?.name ?? "") : t("プロジェクトなし") })}
              {t("このスレッドに参加するエージェントを選んでください。新着通知は参加者にだけ届きます。")}
            </p>
            {ntPicked.length >= 2 && (
              <p className="dim small">{t("複数エージェントスレッドでは各エージェントの Role（Conductor / Executor / Reviewer）を設定できます。未決定のまま作成することもでき、全員の Role が決定するまで開発作業には着手しません。Conductor は他のエージェントの Role を設定できます。")}</p>
            )}
            <ParticipantChecklist adapters={ntAdapters} standalone={ntStandalone} picked={ntPicked}
              onToggle={(id) => setNtPicked((prev) => toggleParticipant(prev, id, ntStandalone))}
              agentOff={ui.agentOff} agentNames={ui.agentNames}
              roles={ntRoles} onRoleChange={setNtRoleFor} />
            <div className="modal-actions">
              <button onClick={() => setNtProject(null)}>{t("戻る")}</button>
              <button onClick={close}>{t("キャンセル")}</button>
              <button className="primary" disabled={ntPicked.length === 0} onClick={() => onPickProject?.(ntProject.id, ntPicked, ntPicked.length >= 2 ? normalizeParticipantRoles(ntRoles, ntPicked) : undefined)}>{t("スレッドを作成")}</button>
            </div>
          </>
        )}
        {modal.kind === "project" && (
          <>
            <h3>{t("プロジェクトを追加")}</h3>
            <div className="modal-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={projMode === "local"}
                className={projMode === "local" ? "on" : undefined}
                disabled={ghCloning}
                onClick={() => setProjMode("local")}
              >
                {t("ローカルフォルダ")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={projMode === "github"}
                className={projMode === "github" ? "on" : undefined}
                disabled={ghCloning}
                onClick={() => setProjMode("github")}
              >
                {t("GitHub から clone")}
              </button>
            </div>
            {projMode === "local" ? (
              <>
                <label>{t("フォルダ")}</label>
                <div className="folder-row">
                  <input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder={effectiveDefaultFolder || t("ホームディレクトリ")} />
                  <button onClick={() => {
                    void invoke<string | null>("pick_folder", { initial: folder || effectiveDefaultFolder || null }).then((picked) => {
                      if (picked) {
                        setFolder(picked);
                        if (!name.trim()) setName(picked.split(/[\\/]/).filter(Boolean).pop() ?? "");
                      }
                    }).catch(() => undefined);
                  }}>{t("フォルダを選ぶ")}</button>
                </div>
                <label>{t("名前")}</label>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("例: AURQIS")} />
                <div className="modal-actions">
                  <button onClick={close}>{t("キャンセル")}</button>
                  <button className="primary" disabled={!name.trim() || !folder.trim()} onClick={() => {
                    setUi((prev) => ({ ...prev, projects: [...prev.projects, { id: uid("p"), name: name.trim(), folder: folder.trim(), archived: false, collapsed: false }] }));
                    close();
                  }}>{t("追加")}</button>
                </div>
              </>
            ) : (
              <>
                <div className="gh-repo-search">
                  <input
                    value={ghRepoQuery}
                    onChange={(e) => setGhRepoQuery(e.target.value)}
                    placeholder={t("リポジトリを検索…")}
                    disabled={ghCloning}
                  />
                  <button
                    type="button"
                    className="gh-icon-btn"
                    title={t("リポジトリ一覧を更新")}
                    aria-label={t("リポジトリ一覧を更新")}
                    disabled={ghReposLoading || ghCloning}
                    onClick={() => void loadGhRepos()}
                  >
                    ↻
                  </button>
                </div>
                {ghReposLoading ? (
                  <div className="gh-notice muted">{t("読み込み中…")}</div>
                ) : ghReposMeta && (!ghReposMeta.ghAvailable || !ghReposMeta.ghAuthed) ? (
                  <div className="gh-notice muted">
                    {t("リポジトリ一覧の取得には gh CLI（ログイン済み）が必要です。下の欄に Git URL（https://github.com/owner/repo.git）または owner/repo を直接入力して clone できます。")}
                  </div>
                ) : (
                  <>
                    {ghReposMeta?.error && <div className="gh-notice err">{ghReposMeta.error}</div>}
                    <div className="gh-repo-list">
                      {filteredGhRepos.length === 0 ? (
                        <div className="gh-repo-empty dim small">{t("一致するリポジトリがありません")}</div>
                      ) : (
                        filteredGhRepos.map((repo) => {
                          const selected = ghRepoUrl.trim() === repo.nameWithOwner || ghRepoUrl.trim() === repo.url;
                          return (
                            <button
                              key={repo.nameWithOwner}
                              type="button"
                              className={`gh-repo-row${selected ? " selected" : ""}`}
                              disabled={ghCloning}
                              onClick={() => {
                                setGhRepoUrl(repo.nameWithOwner);
                                setGhFolderName(repo.name);
                                setGhFolderEdited(false);
                                setGhCloneError(null);
                              }}
                            >
                              <div className="gh-repo-row-top">
                                <span className="gh-repo-name">{repo.nameWithOwner}</span>
                                {repo.isPrivate && <span className="gh-badge private">Private</span>}
                              </div>
                              {repo.description && <div className="gh-repo-desc">{repo.description}</div>}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </>
                )}
                <label>{t("リポジトリ URL / owner/repo")}</label>
                <input
                  value={ghRepoUrl}
                  onChange={(e) => {
                    const v = e.target.value;
                    setGhRepoUrl(v);
                    if (!ghFolderEdited || !ghFolderName.trim()) {
                      setGhFolderName(inferRepoFolderName(v));
                    }
                  }}
                  placeholder="owner/repo / https://github.com/owner/repo.git"
                  disabled={ghCloning}
                />
                <label>{t("保存先親フォルダ")}</label>
                <div className="folder-row">
                  <input
                    value={ghParentDir}
                    onChange={(e) => { ghParentDirEditedRef.current = true; setGhParentDir(e.target.value); }}
                    placeholder={effectiveDefaultFolder || t("ホームディレクトリ")}
                    disabled={ghCloning}
                  />
                  <button
                    type="button"
                    disabled={ghCloning}
                    onClick={() => {
                      void invoke<string | null>("pick_folder", { initial: ghParentDir || effectiveDefaultFolder || null }).then((picked) => {
                        if (picked) { ghParentDirEditedRef.current = true; setGhParentDir(picked); }
                      }).catch(() => undefined);
                    }}
                  >
                    {t("フォルダを選ぶ")}
                  </button>
                </div>
                <label>{t("フォルダ名（プロジェクト名）")}</label>
                <input
                  value={ghFolderName}
                  onChange={(e) => {
                    setGhFolderName(e.target.value);
                    setGhFolderEdited(true);
                  }}
                  placeholder={t("例: my-repo")}
                  disabled={ghCloning}
                />
                {ghCloneError && <div className="gh-notice err">{ghCloneError}</div>}
                <div className="modal-actions">
                  <button type="button" disabled={ghCloning} onClick={close}>{t("キャンセル")}</button>
                  <button
                    type="button"
                    className="primary"
                    disabled={ghCloning || !ghRepoUrl.trim() || !ghParentDir.trim()}
                    onClick={() => void runCloneProject()}
                  >
                    {ghCloning ? t("clone 中…") : t("clone して追加")}
                  </button>
                </div>
              </>
            )}
          </>
        )}
        {modal.kind === "rename" && project && (
          <>
            <h3>{t("プロジェクト名の変更")}</h3>
            <input value={name} onChange={(e) => setName(e.target.value)} />
            <div className="modal-actions">
              <button onClick={close}>{t("キャンセル")}</button>
              <button className="primary" disabled={!name.trim()} onClick={() => {
                setUi((prev) => ({ ...prev, projects: prev.projects.map((x) => (x.id === project.id ? { ...x, name: name.trim() } : x)) }));
                close();
              }}>{t("保存")}</button>
            </div>
          </>
        )}
        {modal.kind === "participants" && thread && (
          <ParticipantsEditor chat={thread} ui={ui} setUi={setUi} close={close} />
        )}
        {modal.kind === "renameThread" && thread && (
          <>
            <h3>{t("スレッド名を変更")}</h3>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("スレッド名")} autoFocus
              onKeyDown={(e) => { if (e.key === "Enter" && name.trim()) { setUi((prev) => ({ ...prev, chats: prev.chats.map((x) => (x.id === thread.id ? { ...x, title: name.trim() } : x)) })); close(); } }} />
            <div className="modal-actions">
              <button onClick={close}>{t("キャンセル")}</button>
              <button className="primary" disabled={!name.trim()} onClick={() => {
                setUi((prev) => ({ ...prev, chats: prev.chats.map((x) => (x.id === thread.id ? { ...x, title: name.trim() } : x)) }));
                close();
              }}>{t("保存")}</button>
            </div>
          </>
        )}
        {modal.kind === "memory" && project && (
          <>
            <h3>{tf("プロジェクトメモリ（{name}）", { name: project.name })}</h3>
            <p className="dim small">{project.folder}\BOARD-MEMORY.md</p>
            {memory === null ? <p>{t("読み込み中…")}</p> : <textarea className="memory-edit" value={memory} onChange={(e) => setMemory(e.target.value)} rows={18} />}
            <div className="modal-actions">
              <button onClick={close}>{t("閉じる")}</button>
              <button className="primary" disabled={memory === null} onClick={() => {
                void invoke("write_project_memory", { folder: project.folder, content: memory ?? "" }).then(close).catch(() => undefined);
              }}>{t("保存")}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
