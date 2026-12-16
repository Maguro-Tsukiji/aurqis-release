use crate::WorktreeInfo;
use futures_util::future::BoxFuture;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

// Parse the wire command before calling any handler, including injected handlers.
// Tauri's general command registry is never used for peer requests.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PeerRpcCommand {
    GitStatus,
    GitDiff,
    GitReviewSnapshot,
    GitReviewPatch,
    GitReviewAction,
    WorktreeStatus,
    WorktreeDiff,
    WorktreeCreatePr,
    GithubOverview,
    GitSync,
    GithubListRepos,
    GithubCloneRepo,
    GithubCreatePr,
    GithubPrFailures,
    ReadProjectMemory,
    WriteProjectMemory,
    AttachmentDataUrl,
    ProjectFileList,
    ProjectFileRead,
    ProjectFileSearch,
    ProjectFileChanges,
    DefaultProjectRoot,
    FsListDir,
    TermSpawn,
    TermWrite,
    TermResize,
    TermClose,
    DecisionSyncExport,
    DecisionSyncImport,
}

pub(crate) type PeerRpcHandler = Arc<
    dyn Fn(
            crate::peer_host::PeerRpcContext,
            PeerRpcCommand,
            Value,
        ) -> BoxFuture<'static, Result<Value, String>>
        + Send
        + Sync,
>;

// Only the worktree registry and attachment directory are needed from the app.
// A test host can use the same executor without starting a Tauri runtime/window.
#[derive(Clone, Default)]
pub(crate) struct PeerRpcBackend {
    worktrees: Arc<Mutex<HashMap<String, WorktreeInfo>>>,
    attachments: Option<PathBuf>,
    decision_creds_path: Option<PathBuf>,
    on_decision_synced: Option<Arc<dyn Fn(Value) + Send + Sync>>,
}

impl PeerRpcBackend {
    pub(crate) fn new(
        worktrees: Arc<Mutex<HashMap<String, WorktreeInfo>>>,
        attachments: PathBuf,
    ) -> Self {
        Self {
            worktrees,
            attachments: Some(attachments),
            decision_creds_path: None,
            on_decision_synced: None,
        }
    }

    pub(crate) fn with_decision_sync(
        mut self,
        decision_creds_path: PathBuf,
        on_decision_synced: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    ) -> Self {
        self.decision_creds_path = Some(decision_creds_path);
        self.on_decision_synced = on_decision_synced;
        self
    }

    pub(crate) fn handler(self) -> PeerRpcHandler {
        Arc::new(move |ctx, cmd, args| Box::pin(self.clone().execute(ctx, cmd, args)))
    }

    fn shared_cwd(&self, ctx: &crate::peer_host::PeerRpcContext, cwd: String) -> Result<String, String> {
        let registered = self.worktrees.lock().unwrap().values().any(|tree| tree.path == cwd);
        if ctx.has_project_file_root(&cwd) || registered {
            nonempty_cwd(cwd)
        } else {
            Err("Choose a project or thread folder shared by this host".into())
        }
    }

    fn worktree(&self, id: &str) -> Option<WorktreeInfo> {
        self.worktrees.lock().unwrap().get(id).cloned()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecisionSyncExportArgs {
    adapter_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecisionSyncImportArgs {
    selected_adapter: Option<String>,
    #[serde(default)]
    credentials: HashMap<String, HashMap<String, String>>,
    from_host_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionArgs {
    session_id: String,
}

#[derive(Deserialize)]
struct PrFields {
    title: String,
    body: String,
    draft: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreePrArgs {
    session_id: String,
    #[serde(flatten)]
    pr: PrFields,
}

#[derive(Deserialize)]
struct RepoPrArgs {
    cwd: String,
    #[serde(flatten)]
    pr: PrFields,
}

#[derive(Deserialize)]
struct PrNumberArgs {
    cwd: String,
    number: u64,
}

#[derive(Deserialize)]
struct SyncArgs {
    cwd: String,
    action: String,
}

#[derive(Deserialize)]
struct ListReposArgs {
    query: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloneArgs {
    repo_url: String,
    parent_dir: String,
    folder_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectFileArgs {
    root: String,
    path: Option<String>,
    paths: Option<Vec<String>>,
    query: Option<String>,
    artifacts_only: Option<bool>,
    offset: Option<usize>,
}

#[derive(Deserialize)]
struct FolderArgs {
    folder: String,
}

#[derive(Deserialize)]
struct WriteMemoryArgs {
    folder: String,
    content: String,
}

#[derive(Deserialize)]
struct GitReviewArgs<T> { cwd: String, options: T }

#[derive(Deserialize)]
struct GitArgs {
    cwd: String,
}

fn git_cwd(args: Value) -> Result<String, String> {
    let GitArgs { cwd } = parse(args)?;
    nonempty_cwd(cwd)
}

fn nonempty_cwd(cwd: String) -> Result<String, String> {
    if cwd.trim().is_empty() {
        return Err("作業フォルダを指定してください".into());
    }
    Ok(cwd)
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ListDirArgs {
    path: Option<String>,
    show_hidden: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawnArgs {
    cwd: String,
    cols: u16,
    rows: u16,
    stream_key: Option<String>,
}

#[derive(Deserialize)]
struct WriteArgs {
    id: String,
    data: String,
}

#[derive(Deserialize)]
struct ResizeArgs {
    id: String,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
struct IdArgs {
    id: String,
}

fn parse<T: serde::de::DeserializeOwned>(args: Value) -> Result<T, String> {
    serde_json::from_value(args).map_err(|e| e.to_string())
}

impl PeerRpcBackend {
    pub(crate) async fn execute(
        self,
        ctx: crate::peer_host::PeerRpcContext,
        cmd: PeerRpcCommand,
        args: Value,
    ) -> Result<Value, String> {
        match cmd {
            PeerRpcCommand::GitStatus => crate::git_status(git_cwd(args)?).await.map(Value::String),
            PeerRpcCommand::GitDiff => crate::git_diff(git_cwd(args)?).await.map(Value::String),
            PeerRpcCommand::GitReviewSnapshot => {
                let GitReviewArgs { cwd, options } = parse(args)?;
                crate::git_review::review_snapshot(self.shared_cwd(&ctx, cwd)?, options, true).await
            }
            PeerRpcCommand::GitReviewPatch => {
                let GitReviewArgs { cwd, options } = parse(args)?;
                crate::git_review::review_patch(self.shared_cwd(&ctx, cwd)?, options, true).await
            }
            PeerRpcCommand::GitReviewAction => {
                let GitReviewArgs { cwd, options } = parse(args)?;
                crate::git_review::review_action(self.shared_cwd(&ctx, cwd)?, options, true).await
            }
            PeerRpcCommand::WorktreeStatus => {
                let SessionArgs { session_id } = parse(args)?;
                crate::worktree_status_for(self.worktree(&session_id)).await
            }
            PeerRpcCommand::WorktreeDiff => {
                let SessionArgs { session_id } = parse(args)?;
                crate::worktree_diff_for(self.worktree(&session_id))
                    .await
                    .map(Value::String)
            }
            PeerRpcCommand::WorktreeCreatePr => {
                let WorktreePrArgs { session_id, pr } = parse(args)?;
                let info = self.worktree(&session_id);
                // git/gh can already have published the PR when the caller disconnects.
                // Finish updating the authoritative host even when the RPC task is cancelled.
                tokio::spawn(async move {
                    let result =
                        crate::github::create_worktree_pr(info, pr.title, pr.body, pr.draft)
                            .await?;
                    ctx.notify_worktree_pr(&session_id, &result);
                    Ok(result)
                })
                .await
                .map_err(|e| e.to_string())?
            }
            PeerRpcCommand::GithubOverview => {
                let mut overview = crate::github::github_overview(git_cwd(args)?).await?;
                if let Some(raw) = overview["remoteUrl"].as_str() {
                    // Git permits credentials in an HTTPS origin. Do not publish them in snapshots.
                    if let Ok(mut url) = url::Url::parse(raw) {
                        if matches!(url.scheme(), "http" | "https") {
                            let _ = url.set_password(None);
                            let _ = url.set_username("");
                            url.set_query(None);
                            url.set_fragment(None);
                            overview["remoteUrl"] = Value::String(url.to_string());
                        }
                    }
                }
                Ok(overview)
            }
            PeerRpcCommand::GithubPrFailures => {
                let PrNumberArgs { cwd, number } = parse(args)?;
                crate::github::github_pr_failures(nonempty_cwd(cwd)?, number).await
            }
            PeerRpcCommand::GitSync => {
                let SyncArgs { cwd, action } = parse(args)?;
                crate::github::git_sync(nonempty_cwd(cwd)?, action).await
            }
            PeerRpcCommand::GithubListRepos => {
                let ListReposArgs { query } = parse(args)?;
                crate::github::github_list_repos(query).await
            }
            PeerRpcCommand::GithubCloneRepo => {
                let CloneArgs {
                    repo_url,
                    parent_dir,
                    folder_name,
                } = parse(args)?;
                if !Path::new(parent_dir.trim()).is_absolute() {
                    return Err("保存先親フォルダには絶対パスを指定してください".into());
                }
                crate::github::github_clone_repo(repo_url, parent_dir, folder_name).await
            }
            PeerRpcCommand::GithubCreatePr => {
                let RepoPrArgs { cwd, pr } = parse(args)?;
                crate::github::github_create_pr(nonempty_cwd(cwd)?, pr.title, pr.body, pr.draft)
                    .await
            }
            PeerRpcCommand::ReadProjectMemory => {
                let FolderArgs { folder } = parse(args)?;
                tokio::task::spawn_blocking(move || {
                    crate::read_remote_project_memory(folder).map(Value::String)
                })
                .await
                .map_err(|e| e.to_string())?
            }
            PeerRpcCommand::WriteProjectMemory => {
                let WriteMemoryArgs { folder, content } = parse(args)?;
                tokio::task::spawn_blocking(move || {
                    crate::write_remote_project_memory(folder, content)
                })
                .await
                .map_err(|e| e.to_string())??;
                Ok(Value::Null)
            }
            PeerRpcCommand::AttachmentDataUrl => {
                let IdArgs { id } = parse(args)?;
                tokio::task::spawn_blocking(move || {
                    json!(self
                        .attachments
                        .and_then(|dir| crate::stored_attachment_data_url(&dir, &id)))
                })
                .await
                .map_err(|e| e.to_string())
            }
            PeerRpcCommand::ProjectFileList
            | PeerRpcCommand::ProjectFileRead
            | PeerRpcCommand::ProjectFileSearch
            | PeerRpcCommand::ProjectFileChanges => {
                let file: ProjectFileArgs = parse(args)?;
                let root = self.shared_cwd(&ctx, file.root)?;
                use crate::project_files::*;
                match cmd {
                    PeerRpcCommand::ProjectFileList => Ok(json!(
                        project_file_list(root, file.path.unwrap_or_default(), file.offset).await?
                    )),
                    PeerRpcCommand::ProjectFileChanges => Ok(json!(
                        project_file_changes(root, file.paths.unwrap_or_default()).await?
                    )),
                    PeerRpcCommand::ProjectFileRead => Ok(json!(
                        project_file_read(root, file.path.unwrap_or_default()).await?
                    )),
                    _ => Ok(json!(
                        project_file_search(root, file.query.unwrap_or_default(), file.artifacts_only).await?
                    )),
                }
            }
            PeerRpcCommand::DefaultProjectRoot => Ok(Value::String(crate::default_project_root())),
            PeerRpcCommand::FsListDir => {
                let args = serde_json::from_value(args).map_err(|e| e.to_string())?;
                tokio::task::spawn_blocking(move || list_dir(args))
                    .await
                    .map_err(|e| e.to_string())?
            }
            PeerRpcCommand::TermSpawn => {
                let SpawnArgs {
                    cwd,
                    cols,
                    rows,
                    stream_key,
                } = parse(args)?;
                let sessions = ctx.terminals()?;
                let emit = ctx.terminal_emitter()?;
                tokio::task::spawn_blocking(move || {
                    crate::spawn_pty_with_emitter(sessions, cwd, cols, rows, stream_key, emit)
                })
                .await
                .map_err(|e| e.to_string())?
                .map(Value::String)
            }
            PeerRpcCommand::TermWrite => {
                let WriteArgs { id, data } = parse(args)?;
                let sessions = ctx.terminals()?;
                tokio::task::spawn_blocking(move || sessions.write(&id, &data))
                    .await
                    .map_err(|e| e.to_string())??;
                Ok(Value::Null)
            }
            PeerRpcCommand::TermResize => {
                let ResizeArgs { id, cols, rows } = parse(args)?;
                ctx.terminals()?.resize(&id, cols, rows)?;
                Ok(Value::Null)
            }
            PeerRpcCommand::TermClose => {
                let IdArgs { id } = parse(args)?;
                let sessions = ctx.terminals()?;
                let closed = tokio::task::spawn_blocking(move || sessions.close(&id))
                    .await
                    .map_err(|e| e.to_string())??;
                if !closed {
                    return Err("terminal not found".into());
                }
                Ok(Value::Null)
            }
            PeerRpcCommand::DecisionSyncExport => {
                let DecisionSyncExportArgs { adapter_id } = parse(args)?;
                let path = self
                    .decision_creds_path
                    .clone()
                    .ok_or_else(|| "decision credentials sync is not configured on this host".to_string())?;
                tokio::task::spawn_blocking(move || {
                    let _guard = crate::DECISION_STORE_LOCK.lock().unwrap();
                    let store = crate::secrets::load_decision_cred_store(&path);
                    Ok(crate::secrets::export_decision_sync_payload(
                        &store,
                        adapter_id.as_deref(),
                    ))
                })
                .await
                .map_err(|e| e.to_string())?
            }
            PeerRpcCommand::DecisionSyncImport => {
                let DecisionSyncImportArgs {
                    selected_adapter,
                    credentials,
                    from_host_name,
                } = parse(args)?;
                let path = self
                    .decision_creds_path
                    .clone()
                    .ok_or_else(|| "decision credentials sync is not configured on this host".to_string())?;
                let summary = tokio::task::spawn_blocking(move || {
                    let _guard = crate::DECISION_STORE_LOCK.lock().unwrap();
                    crate::secrets::merge_decision_cred_store(
                        &path,
                        selected_adapter.as_deref(),
                        &credentials,
                    )
                })
                .await
                .map_err(|e| e.to_string())??;
                let payload = json!({
                    "ok": true,
                    "selectedAdapter": summary.selected_adapter,
                    "syncedAdapters": summary.synced_adapters,
                    "syncedKeys": summary.synced_keys,
                    "fromHostName": from_host_name,
                });
                if let Some(cb) = &self.on_decision_synced {
                    cb(payload.clone());
                }
                Ok(payload)
            }
        }
    }
}

fn list_dir(args: ListDirArgs) -> Result<Value, String> {
    let path = args
        .path
        .filter(|p| !p.trim().is_empty())
        .unwrap_or_else(crate::default_project_root);
    let path = std::fs::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    #[cfg(windows)]
    let path = std::path::PathBuf::from(crate::link_opener::strip_windows_verbatim_prefix(&path));
    if path.to_str().is_none() {
        return Err("フォルダのパスを文字列に変換できません".into());
    }
    let dir = path
        .read_dir()
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let mut folders = std::collections::BTreeMap::new();
    for entry in dir {
        let entry = entry.map_err(|e| e.to_string())?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if (!args.show_hidden && name.starts_with('.')) || !entry.path().is_dir() {
            continue;
        }
        folders.insert(name, entry.path());
        if folders.len() > 500 {
            folders.pop_last();
        }
    }
    let entries: Vec<_> = folders.into_iter().map(|(name, folder)| {
        json!({ "name": name, "path": folder, "isDir": true, "isGitRepo": folder.join(".git").exists() })
    }).collect();
    #[cfg(windows)]
    let roots: Vec<_> = ('A'..='Z')
        .map(|drive| format!("{drive}:\\"))
        .filter(|root| Path::new(root).is_dir())
        .collect();
    #[cfg(not(windows))]
    let roots = ["/"];
    Ok(
        json!({ "path": path, "parent": path.parent().map(Path::to_path_buf), "roots": roots, "entries": entries }),
    )
}
