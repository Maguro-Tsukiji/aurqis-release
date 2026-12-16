mod adapter;
mod dot_config;
mod github;
mod gitlab;
mod git_review;
#[cfg(target_os = "macos")]
mod right_tab_menu;
mod link_opener;
mod peer_client;
mod mcp_server;
mod peer_host;
mod peer_protocol;
mod peer_rpc;
mod project_files;
mod push;
mod secrets;
mod ssh_tunnel;
mod session_dispatch;
mod updater;

use adapter::{AdapterProcess, EventSink};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone)]
struct AdapterDef {
    id: String,
    name: String,
    command: String,
    args: Vec<String>,
    credentials: Vec<ManifestCredential>,
    /// The adapter reasons over its own history (the API-key
    /// adapters) and wants the configured decision adapter's
    /// endpoint injected at spawn for history compaction.
    uses_decision: bool,
    /// The adapter can run the user's own plugins (manifest
    /// "pluginToggle"); when the Settings toggle for this adapter
    /// is on, the host injects AURQIS2_PLUGINS_ENABLED=1 at spawn.
    plugin_toggle: bool,
    /// The adapter wraps an external CLI binary whose path can be
    /// overridden from Settings (manifest "cliSelectable") via `--cli`.
    cli_selectable: bool,
}

/// One credential an adapter package declares in its manifest: an
/// environment variable the host fills from the Settings credential
/// store and injects when it spawns the adapter process.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct ManifestCredential {
    key: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    secret: bool,
}

/// A user-registered agent (Settings → Agents). Stored in agents.json in
/// the app data dir. With `acp`, the command is a CLI that speaks the Agent
/// Client Protocol and the bundled ACP adapter drives it; otherwise it is
/// any stdio program speaking the AURQIS2 adapter protocol.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct CustomAgent {
    id: String,
    name: String,
    command: String,
    args: Vec<String>,
    #[serde(default)]
    acp: bool,
}

impl CustomAgent {
    fn into_def(self, root: &str) -> AdapterDef {
        let (command, args) = if self.acp {
            let adapter = std::path::Path::new(root).join("adapters").join("opencode").join("main.py");
            let args = [
                adapter.to_string_lossy().as_ref(),
                "--agent-id", &self.id,
                "--agent-name", &self.name,
                // `=` keeps argparse from reading a leading dash as an option.
                &format!("--acp-args={}", json!(self.args)),
                "--cli", &self.command,
            ]
            .map(String::from)
            .to_vec();
            ("python".to_string(), args)
        } else {
            (self.command, self.args)
        };
        AdapterDef {
            id: self.id, name: self.name, command, args, credentials: Vec::new(),
            uses_decision: false, plugin_toggle: false, cli_selectable: self.acp,
        }
    }
}

static CUSTOM_AGENTS_PATH: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
static AGENT_PACKAGES_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

fn load_custom_agents() -> Vec<CustomAgent> {
    let Some(path) = CUSTOM_AGENTS_PATH.get() else { return Vec::new() };
    let Ok(raw) = std::fs::read_to_string(path) else { return Vec::new() };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_custom_agents(list: &[CustomAgent]) -> Result<(), String> {
    let Some(path) = CUSTOM_AGENTS_PATH.get() else { return Err("agents path not initialised".to_string()) };
    let raw = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(path, raw).map_err(|e| e.to_string())
}

static ADAPTER_CREDENTIALS_PATH: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Adapter credentials entered in Settings, kept in the app data dir
/// (adapter-credentials.json) as { adapterId: { ENV_KEY: value } }.
/// The host injects them as environment variables when it spawns the
/// adapter process; values never travel back to the frontend —
/// Settings only learns which keys are set.
fn load_adapter_credentials() -> HashMap<String, HashMap<String, String>> {
    let Some(path) = ADAPTER_CREDENTIALS_PATH.get() else { return HashMap::new() };
    let Ok(raw) = std::fs::read_to_string(path) else { return HashMap::new() };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_adapter_credentials(map: &HashMap<String, HashMap<String, String>>) -> Result<(), String> {
    let Some(path) = ADAPTER_CREDENTIALS_PATH.get() else { return Err("credentials path not initialised".to_string()) };
    let raw = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    secrets::write_secret_file(path, raw.as_bytes())
}

static ADAPTER_SETTINGS_PATH: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
static DECISION_CREDENTIALS_PATH: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
static MOBILE_RELAY_SECRET_PATH: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
static DECISION_STORE_LOCK: Mutex<()> = Mutex::new(());
static MOBILE_SECRET_LOCK: Mutex<()> = Mutex::new(());

/// Per-adapter host-side settings from Settings, kept in the app
/// data dir (adapter-settings.json) as
/// { adapterId: { "pluginsEnabled": bool, "disabledPlugins": [ids] } }.
/// Adapters whose
/// manifest declares "pluginToggle" get AURQIS2_PLUGINS_ENABLED=1
/// injected at spawn while their toggle is on.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdapterSettings {
    #[serde(default)]
    plugins_enabled: bool,
    #[serde(default)]
    disabled_plugins: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cli_path: Option<String>,
}

fn load_adapter_settings() -> HashMap<String, AdapterSettings> {
    let Some(path) = ADAPTER_SETTINGS_PATH.get() else { return HashMap::new() };
    let Ok(raw) = std::fs::read_to_string(path) else { return HashMap::new() };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_adapter_settings(map: &HashMap<String, AdapterSettings>) -> Result<(), String> {
    let Some(path) = ADAPTER_SETTINGS_PATH.get() else { return Err("adapter settings path not initialised".to_string()) };
    let raw = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    std::fs::write(path, raw).map_err(|e| e.to_string())
}

fn adapter_plugins_enabled(adapter_id: &str) -> bool {
    load_adapter_settings().get(adapter_id).map(|s| s.plugins_enabled).unwrap_or(false)
}

fn adapter_disabled_plugins(adapter_id: &str) -> Vec<String> {
    load_adapter_settings().get(adapter_id).map(|s| s.disabled_plugins.clone()).unwrap_or_default()
}

fn adapter_cli_path(adapter_id: &str) -> Option<String> {
    load_adapter_settings()
        .get(adapter_id)
        .and_then(|s| s.cli_path.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn adapter_launch_args(base_args: &[String], cli_selectable: bool, cli_path: Option<&str>) -> Vec<String> {
    let mut args = base_args.to_vec();
    if cli_selectable {
        if let Some(path) = cli_path.map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--cli".to_string());
            args.push(path.to_string());
        }
    }
    args
}

fn decision_manifest_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = vec![std::path::PathBuf::from(project_root()).join("adapters").join("decision")];
    if let Ok(data) = app.path().app_data_dir() {
        roots.push(data.join("decision-adapters"));
    }
    roots
}

fn load_decision_store() -> secrets::DecisionCredStore {
    let Some(path) = DECISION_CREDENTIALS_PATH.get() else {
        return secrets::DecisionCredStore::default();
    };
    let _guard = DECISION_STORE_LOCK.lock().unwrap();
    secrets::load_decision_cred_store(path)
}

fn resolve_decision_env(app: &AppHandle, override_adapter_id: Option<&str>) -> Result<secrets::DecisionEnv, String> {
    let store = load_decision_store();
    let manifests = secrets::load_decision_manifests_from_roots(&decision_manifest_roots(app));
    secrets::resolve_decision_env_from(&store, &manifests, override_adapter_id)
}

fn resolve_decision_env_opt(app: &AppHandle) -> Option<secrets::DecisionEnv> {
    resolve_decision_env(app, None).ok()
}

/// Which decision credential keys are set and which non-secret values
/// exist per decision adapter. Secret values never leave the host.
#[tauri::command]
fn decision_cred_state(app: AppHandle) -> Value {
    let store = load_decision_store();
    let manifests = secrets::load_decision_manifests_from_roots(&decision_manifest_roots(&app));
    secrets::build_decision_cred_state_json(&store, &manifests)
}

/// Save or delete decision adapter credentials in the host store.
/// Running adapters with `usesDecision` are stopped so the next spawn
/// receives the updated endpoint and key.
#[tauri::command]
fn set_decision_creds(
    app: AppHandle,
    state: State<'_, HostState>,
    adapter_id: String,
    values: HashMap<String, String>,
) -> Result<Value, String> {
    let Some(path) = DECISION_CREDENTIALS_PATH.get() else {
        return Err("decision credentials path not initialised".to_string());
    };
    {
        let _guard = DECISION_STORE_LOCK.lock().unwrap();
        secrets::update_decision_creds(path, &adapter_id, values)?;
    }
    state.shutdown_decision_adapters(&app);
    Ok(json!({ "ok": true }))
}

/// Save the selected decision adapter ID (empty clears selection).
/// Running adapters with `usesDecision` are stopped only when the
/// selection actually changes, avoiding unnecessary restarts on startup sync.
#[tauri::command]
fn set_decision_adapter(app: AppHandle, state: State<'_, HostState>, adapter_id: String) -> Result<Value, String> {
    let Some(path) = DECISION_CREDENTIALS_PATH.get() else {
        return Err("decision credentials path not initialised".to_string());
    };
    let (selected, changed) = {
        let _guard = DECISION_STORE_LOCK.lock().unwrap();
        secrets::update_selected_decision_adapter(path, &adapter_id)?
    };
    if changed {
        state.shutdown_decision_adapters(&app);
    }
    Ok(json!({ "ok": true, "selectedAdapter": selected }))
}

/// Push local decision adapter selection and credentials to a paired online
/// Tailnet peer directly in Rust (secret values never pass through the WebView).
#[tauri::command]
async fn sync_decision_to_peer(
    peer_host: State<'_, peer_host::PeerHostState>,
    peer_client: State<'_, peer_client::PeerClientState>,
    peer_id: String,
    adapter_id: Option<String>,
) -> Result<Value, String> {
    let Some(path) = DECISION_CREDENTIALS_PATH.get() else {
        return Err("decision credentials path not initialised".to_string());
    };
    let mut payload = {
        let _guard = DECISION_STORE_LOCK.lock().unwrap();
        let store = secrets::load_decision_cred_store(path);
        secrets::export_decision_sync_payload(&store, adapter_id.as_deref())
    };
    let has_creds = payload
        .get("credentials")
        .and_then(Value::as_object)
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    let has_selected = payload
        .get("selectedAdapter")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_creds && !has_selected {
        return Err("同期できる意思決定アダプターの資格情報または選択設定がありません".to_string());
    }
    if let Some(obj) = payload.as_object_mut() {
        let host_name = peer_host
            .status()
            .get("hostName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !host_name.is_empty() {
            obj.insert("fromHostName".to_string(), Value::String(host_name));
        }
    }
    peer_client
        .rpc(&peer_id, "decision_sync_import", payload, Some(15_000))
        .await
}

/// Pull decision adapter selection and credentials from a paired online
/// Tailnet peer directly into the local Rust secret store (secret values never
/// pass through the WebView).
#[tauri::command]
async fn sync_decision_from_peer(
    app: AppHandle,
    state: State<'_, HostState>,
    peer_client: State<'_, peer_client::PeerClientState>,
    peer_id: String,
    adapter_id: Option<String>,
) -> Result<Value, String> {
    let Some(path) = DECISION_CREDENTIALS_PATH.get().cloned() else {
        return Err("decision credentials path not initialised".to_string());
    };
    let remote = peer_client
        .rpc(
            &peer_id,
            "decision_sync_export",
            json!({ "adapterId": adapter_id }),
            Some(15_000),
        )
        .await?;
    let selected_adapter = remote
        .get("selectedAdapter")
        .and_then(Value::as_str)
        .map(str::to_string);
    let credentials: HashMap<String, HashMap<String, String>> = remote
        .get("credentials")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| format!("invalid decision sync payload: {e}"))?
        .unwrap_or_default();
    if credentials.is_empty()
        && selected_adapter
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
    {
        return Err("リモート PC に同期できる意思決定アダプターの資格情報がありません".to_string());
    }
    let summary = {
        let _guard = DECISION_STORE_LOCK.lock().unwrap();
        secrets::merge_decision_cred_store(&path, selected_adapter.as_deref(), &credentials)?
    };
    state.shutdown_decision_adapters(&app);
    let result = json!({
        "ok": true,
        "selectedAdapter": summary.selected_adapter,
        "syncedAdapters": summary.synced_adapters,
        "syncedKeys": summary.synced_keys,
    });
    let _ = app.emit("decision-creds-synced", result.clone());
    Ok(result)
}

/// Read the stored mobile relay home secret, if present.
#[tauri::command]
fn mobile_relay_secret_get() -> Result<Option<String>, String> {
    let Some(path) = MOBILE_RELAY_SECRET_PATH.get() else {
        return Err("mobile relay secret path not initialised".to_string());
    };
    let _guard = MOBILE_SECRET_LOCK.lock().unwrap();
    secrets::load_mobile_relay_secret(path)
}

/// Return the existing mobile relay home secret, or migrate `legacy_secret`,
/// or generate and persist a fresh 32-hex CSPRNG secret (`0o600` on Unix).
#[tauri::command]
fn mobile_relay_secret_ensure(legacy_secret: Option<String>) -> Result<String, String> {
    let Some(path) = MOBILE_RELAY_SECRET_PATH.get() else {
        return Err("mobile relay secret path not initialised".to_string());
    };
    let _guard = MOBILE_SECRET_LOCK.lock().unwrap();
    secrets::ensure_mobile_relay_secret(path, legacy_secret.as_deref())
}

/// The muse queue bridge only works when a local queue poller has been set
/// up for this machine (for example, an external hook that polls the local
/// queue and writes replies back).
/// The poller drops poller.json into the queue directory when configured;
/// without it the muse adapter is not offered, so a fresh install never
/// shows a dead agent. Force-disable with AURQIS2_DISABLE_MUSE_BRIDGE=1.
/// See docs/distribution-agents.md.
fn muse_bridge_available() -> bool {
    if std::env::var("AURQIS2_DISABLE_MUSE_BRIDGE").is_ok() {
        return false;
    }
    // Windows: %LOCALAPPDATA% -> %USERPROFILE% -> %HOME%. Elsewhere
    // the muse-queue adapter falls back to Path.home(), so mirror that.
    let base = ["LOCALAPPDATA", "USERPROFILE", "HOME"]
        .into_iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()))
        .unwrap_or_default();
    if base.is_empty() {
        return false;
    }
    std::path::Path::new(&base)
        .join("aurqis2")
        .join("muse-queue")
        .join("poller.json")
        .exists()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentManifest {
    id: String,
    kind: String,
    name: String,
    entry: AgentManifestEntry,
    #[serde(default)]
    requires_host_feature: Option<String>,
    #[serde(default)]
    credentials: Vec<ManifestCredential>,
    #[serde(default, rename = "usesDecision")]
    uses_decision: bool,
    #[serde(default, rename = "pluginToggle")]
    plugin_toggle: bool,
    #[serde(default, rename = "cliSelectable")]
    cli_selectable: bool,
}

#[derive(serde::Deserialize)]
struct AgentManifestEntry {
    command: String,
    #[serde(default)]
    args: Vec<String>,
}

/// Agent-adapter packages: folders holding an agent-adapter.json
/// manifest — the same package envelope as decision adapters
/// (adapters/decision/), with kind="agent". Repo packages live in
/// adapters/<folder>/ next to the adapter's own code; user-installed
/// packages live in the app data dir under agent-adapters/ and win on
/// id clashes. Entry args are resolved against the package folder;
/// the process still runs with the project root as cwd, exactly like
/// the built-in definitions. A broken manifest is skipped silently.
fn discover_agent_packages() -> Vec<AdapterDef> {
    let mut roots = vec![std::path::PathBuf::from(project_root()).join("adapters")];
    if let Some(dir) = AGENT_PACKAGES_DIR.get() {
        roots.push(dir.clone());
    }
    let mut defs: Vec<AdapterDef> = Vec::new();
    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else { continue };
        let mut dirs: Vec<_> = entries.flatten().collect();
        dirs.sort_by_key(|e| e.file_name());
        for entry in dirs {
            let folder = entry.path();
            let Ok(raw) = std::fs::read_to_string(folder.join("agent-adapter.json")) else { continue };
            let Ok(m) = serde_json::from_str::<AgentManifest>(&raw) else { continue };
            if m.kind != "agent" || m.id.is_empty() || m.entry.command.is_empty() {
                continue;
            }
            if m.requires_host_feature.as_deref() == Some("muse-bridge") && !muse_bridge_available() {
                continue;
            }
            let args = m
                .entry
                .args
                .iter()
                .map(|a| {
                    let p = std::path::Path::new(a);
                    if p.is_absolute() || a.starts_with('-') {
                        a.clone()
                    } else {
                        folder.join(a).to_string_lossy().to_string()
                    }
                })
                .collect();
            let def = AdapterDef { id: m.id.clone(), name: m.name.clone(), command: m.entry.command.clone(), args, credentials: m.credentials.clone(), uses_decision: m.uses_decision, plugin_toggle: m.plugin_toggle, cli_selectable: m.cli_selectable };
            if let Some(existing) = defs.iter_mut().find(|d| d.id == m.id) {
                *existing = def;
            } else {
                defs.push(def);
            }
        }
    }
    defs
}

fn adapter_defs() -> Vec<AdapterDef> {
    let mut defs: Vec<AdapterDef> = Vec::new();
    // Opt-in only: configuration is not proof of a live Dot subscription.
    // Register only one explicit mode; the adapter still validates the binding/URL.
    // Even empty legacy variables mixed with local configuration fail closed.
    if let Some(args) = dot_config::launch_args(
        std::env::var_os("AURQIS2_DOT_LOCAL_BINDING").as_deref(),
        std::env::var_os("AURQIS2_DOT_RELAY_URL").as_deref(),
        std::env::var_os("AURQIS2_DOT_HOST_TOKEN").as_deref(),
    )
    {
        defs.push(AdapterDef {
            id: "chatgpt-dot".to_string(),
            name: "MCP Events Agent".to_string(),
            command: "python".to_string(),
            args: args.iter().map(|s| s.to_string()).collect(),
            credentials: Vec::new(),
            uses_decision: false, plugin_toggle: false, cli_selectable: false,
        });
    }
    // Packaged adapters (repo adapters/*/agent-adapter.json plus
    // user-installed packages) come next; dot above stays hand-wired
    // because its launch args are computed from the local/relay mode
    // configuration and must fail closed.
    for def in discover_agent_packages() {
        if defs.iter().any(|d| d.id == def.id) {
            continue;
        }
        defs.push(def);
    }
    // Fallbacks for the built-ins, used only when no package provides
    // the id — a deleted or broken manifest must not lose the agent.
    if muse_bridge_available() && !defs.iter().any(|d| d.id == "muse") {
        defs.push(AdapterDef {
            id: "muse".to_string(),
            name: "muse".to_string(),
            command: "python".to_string(),
            args: vec!["adapters/muse-queue/main.py".to_string()],
            credentials: Vec::new(),
            uses_decision: false, plugin_toggle: false, cli_selectable: false,
        });
    }
    for fb in [
        AdapterDef {
            id: "claude-code".to_string(),
            name: "Claude Code (PC)".to_string(),
            command: "node".to_string(),
            args: vec!["adapters/claude-code/src/main.mjs".to_string()],
            credentials: Vec::new(),
            uses_decision: false, plugin_toggle: false, cli_selectable: true,
        },
        AdapterDef {
            id: "codex".to_string(),
            name: "Codex (PC)".to_string(),
            command: "python".to_string(),
            args: vec!["adapters/codex/main.py".to_string()],
            credentials: Vec::new(),
            uses_decision: false, plugin_toggle: false, cli_selectable: true,
        },
    ] {
        if !defs.iter().any(|d| d.id == fb.id) {
            defs.push(fb);
        }
    }
    // User-registered agents come last; an ID that collides with a
    // built-in (or an earlier custom entry) is ignored here and refused
    // at registration time.
    for ca in load_custom_agents() {
        if defs.iter().any(|d| d.id == ca.id) {
            continue;
        }
        defs.push(ca.into_def(&project_root()));
    }
    defs
}

fn find_adapters_ancestor(start: &std::path::Path) -> Option<PathBuf> {
    for dir in start.ancestors() {
        if dir.join("adapters").is_dir() {
            return Some(dir.to_path_buf());
        }
    }
    None
}

/// Where an installed AURQIS keeps its bundled files. On Windows this is the
/// program's folder; on macOS and Linux it is not above the program.
static RESOURCE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

fn project_root() -> String {
    if let Ok(root) = std::env::var("AURQIS2_PROJECT_ROOT") {
        let trimmed = root.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            if let Some(found) = find_adapters_ancestor(parent) {
                return found.to_string_lossy().to_string();
            }
        }
    }
    if let Some(dir) = RESOURCE_DIR.get().filter(|dir| dir.join("adapters").is_dir()) {
        return dir.to_string_lossy().to_string();
    }
    if let Ok(cwd) = std::env::current_dir() {
        if let Some(found) = find_adapters_ancestor(&cwd) {
            return found.to_string_lossy().to_string();
        }
        return cwd.to_string_lossy().to_string();
    }
    ".".to_string()
}

#[tauri::command]
fn default_project_root() -> String {
    // The fallback cwd for new chats/projects when the user has
    // not set a default folder: the OS home directory on every
    // platform. (project_root() above locates this install's
    // adapters — a different job; never fall back to it here.)
    let home = if cfg!(windows) {
        std::env::var("USERPROFILE")
            .ok()
            .filter(|h| !h.trim().is_empty())
            .or_else(|| {
                let drive = std::env::var("HOMEDRIVE").ok().unwrap_or_default();
                let path = std::env::var("HOMEPATH").ok().unwrap_or_default();
                let combined = format!("{drive}{path}");
                if combined.trim().is_empty() {
                    None
                } else {
                    Some(combined)
                }
            })
            .or_else(|| std::env::var("HOME").ok().filter(|h| !h.trim().is_empty()))
    } else {
        std::env::var("HOME")
            .ok()
            .filter(|h| !h.trim().is_empty())
    };
    home.unwrap_or_default()
}

/// A git worktree created for one edit session (Phase 2, increment 1).
/// The adapter works inside `path` on `branch`; the user's project folder
/// (`repo`) stays untouched until the change card's merge action runs.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct WorktreeInfo {
    path: String,
    repo: String,
    branch: String,
    /// Short human note of how the worktree was provisioned at creation
    /// (copied files, dependency install), "" when nothing applied.
    #[serde(default)]
    provision: String,
    /// Epoch seconds when the worktree was created (0 for legacy entries).
    #[serde(default)]
    created_at: u64,
}

/// What a session needs for host-provided tools (spec v1.7): the
/// effective working directory (the worktree when one was created)
/// and the permission policy the session was created with, so tool
/// execution can confine paths and the UI can gate approvals.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct SessionToolInfo {
    cwd: String,
    mode: String,
    exec: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TurnRegistration {
    AlreadyActive,
    Started(u64),
}

struct RestartAction {
    shutdown: Option<Arc<AdapterProcess>>,
    /// `Some(true)` = became/is restart-pending, `Some(false)` = pending cleared, `None` = unchanged.
    emit_pending: Option<bool>,
    pending_adapters: Vec<String>,
    mark_needs_resume: bool,
}

impl RestartAction {
    fn noop(pending_adapters: Vec<String>) -> Self {
        Self {
            shutdown: None,
            emit_pending: None,
            pending_adapters,
            mark_needs_resume: false,
        }
    }
}

/// Coordinates adapter processes, active responding sessions, and deferred
/// restarts under a single lock so turn boundaries and restarts never race.
#[derive(Default)]
struct AdapterLifecycle {
    processes: HashMap<String, Arc<AdapterProcess>>,
    /// adapter_id -> (session_id -> turn_token)
    active_turns: HashMap<String, HashMap<String, u64>>,
    restart_pending: HashSet<String>,
    /// Monotonic counter bumped on every config-changing restart request so
    /// an in-flight spawn that read older disk settings cannot overwrite
    /// or slip past a newer save.
    config_generation: HashMap<String, u64>,
    next_turn_token: u64,
}

impl AdapterLifecycle {
    fn generation_of(&self, adapter_id: &str) -> u64 {
        self.config_generation.get(adapter_id).copied().unwrap_or(0)
    }

    fn insert_process_if_current(
        &mut self,
        adapter_id: &str,
        expected_gen: u64,
        process: Arc<AdapterProcess>,
    ) -> Result<(), Arc<AdapterProcess>> {
        if self.generation_of(adapter_id) != expected_gen {
            return Err(process);
        }
        self.processes.insert(adapter_id.to_string(), process);
        Ok(())
    }

    fn active_turn_count(&self, adapter_id: &str) -> usize {
        self.active_turns.get(adapter_id).map(|m| m.len()).unwrap_or(0)
    }

    fn has_active_turn(&self, adapter_id: &str, session_id: &str) -> bool {
        self.active_turns
            .get(adapter_id)
            .map(|m| m.contains_key(session_id))
            .unwrap_or(false)
    }

    #[cfg(test)]
    fn is_restart_pending(&self, adapter_id: &str) -> bool {
        self.restart_pending.contains(adapter_id)
    }

    fn pending_adapters(&self) -> Vec<String> {
        let mut out: Vec<String> = self.restart_pending.iter().cloned().collect();
        out.sort();
        out
    }

    fn begin_turn(&mut self, adapter_id: &str, session_id: &str) -> TurnRegistration {
        let entry = self.active_turns.entry(adapter_id.to_string()).or_default();
        if entry.contains_key(session_id) {
            return TurnRegistration::AlreadyActive;
        }
        self.next_turn_token = self.next_turn_token.wrapping_add(1).max(1);
        let token = self.next_turn_token;
        entry.insert(session_id.to_string(), token);
        TurnRegistration::Started(token)
    }

    fn request_restart(&mut self, adapter_id: &str) -> RestartAction {
        let gen = self.config_generation.entry(adapter_id.to_string()).or_insert(0);
        *gen = gen.wrapping_add(1);
        let running_proc = self.processes.get(adapter_id).cloned();
        match running_proc {
            Some(proc) => {
                let is_alive = proc.is_running().unwrap_or(false);
                if !is_alive {
                    let removed = self.processes.remove(adapter_id);
                    self.active_turns.remove(adapter_id);
                    let was_pending = self.restart_pending.remove(adapter_id);
                    return RestartAction {
                        shutdown: removed,
                        emit_pending: if was_pending { Some(false) } else { None },
                        pending_adapters: self.pending_adapters(),
                        mark_needs_resume: true,
                    };
                }
                if self.active_turn_count(adapter_id) > 0 {
                    self.restart_pending.insert(adapter_id.to_string());
                    return RestartAction {
                        shutdown: None,
                        emit_pending: Some(true),
                        pending_adapters: self.pending_adapters(),
                        mark_needs_resume: false,
                    };
                }
                let removed = self.processes.remove(adapter_id);
                let was_pending = self.restart_pending.remove(adapter_id);
                RestartAction {
                    shutdown: removed,
                    emit_pending: if was_pending { Some(false) } else { None },
                    pending_adapters: self.pending_adapters(),
                    mark_needs_resume: true,
                }
            }
            None => {
                self.active_turns.remove(adapter_id);
                let was_pending = self.restart_pending.remove(adapter_id);
                RestartAction {
                    shutdown: None,
                    emit_pending: if was_pending { Some(false) } else { None },
                    pending_adapters: self.pending_adapters(),
                    mark_needs_resume: false,
                }
            }
        }
    }

    fn end_turn(
        &mut self,
        adapter_id: &str,
        session_id: &str,
        expected_token: Option<u64>,
    ) -> RestartAction {
        if let Some(map) = self.active_turns.get_mut(adapter_id) {
            if let Some(tok) = expected_token {
                if map.get(session_id) != Some(&tok) {
                    return RestartAction::noop(self.pending_adapters());
                }
            }
            map.remove(session_id);
            if map.is_empty() {
                self.active_turns.remove(adapter_id);
            }
        }
        if self.active_turn_count(adapter_id) == 0 && self.restart_pending.contains(adapter_id) {
            self.restart_pending.remove(adapter_id);
            let removed = self.processes.remove(adapter_id);
            return RestartAction {
                shutdown: removed,
                emit_pending: Some(false),
                pending_adapters: self.pending_adapters(),
                mark_needs_resume: true,
            };
        }
        RestartAction::noop(self.pending_adapters())
    }

    fn take_pending_restart_if_idle(&mut self, adapter_id: &str) -> RestartAction {
        if self.restart_pending.contains(adapter_id) && self.active_turn_count(adapter_id) == 0 {
            self.restart_pending.remove(adapter_id);
            let removed = self.processes.remove(adapter_id);
            return RestartAction {
                shutdown: removed,
                emit_pending: Some(false),
                pending_adapters: self.pending_adapters(),
                mark_needs_resume: true,
            };
        }
        if let Some(proc) = self.processes.get(adapter_id) {
            if proc.is_running() == Ok(false) {
                let removed = self.processes.remove(adapter_id);
                self.active_turns.remove(adapter_id);
                let was_pending = self.restart_pending.remove(adapter_id);
                return RestartAction {
                    shutdown: removed,
                    emit_pending: if was_pending { Some(false) } else { None },
                    pending_adapters: self.pending_adapters(),
                    mark_needs_resume: true,
                };
            }
        }
        RestartAction::noop(self.pending_adapters())
    }

    fn on_process_exited(
        &mut self,
        adapter_id: &str,
        exited_proc: &Arc<AdapterProcess>,
    ) -> RestartAction {
        let matches_current = self
            .processes
            .get(adapter_id)
            .map(|cur| Arc::ptr_eq(cur, exited_proc))
            .unwrap_or(false);
        if !matches_current {
            return RestartAction::noop(self.pending_adapters());
        }
        self.processes.remove(adapter_id);
        self.active_turns.remove(adapter_id);
        let was_pending = self.restart_pending.remove(adapter_id);
        RestartAction {
            shutdown: None,
            emit_pending: if was_pending { Some(false) } else { None },
            pending_adapters: self.pending_adapters(),
            mark_needs_resume: true,
        }
    }
}

struct HostState {
    lifecycle: Mutex<AdapterLifecycle>,
    spawn_lock: Mutex<()>,
    terms: Arc<TerminalSessions>,
    sessions: Mutex<HashMap<String, String>>, // sessionId -> adapterId
    avatars_dir: Mutex<PathBuf>,
    worktrees: Arc<Mutex<HashMap<String, WorktreeInfo>>>, // sessionId -> worktree
    worktrees_path: Mutex<PathBuf>,
    session_tools: Mutex<HashMap<String, SessionToolInfo>>, // sessionId -> tool context
    session_tools_path: Mutex<PathBuf>,
    /// Last describe result per adapter, cached so the exec gate can read
    /// limits.execConfinement without paying a describe round-trip per send.
    describes: Mutex<HashMap<String, Value>>,
    /// Sessions whose adapter process has been (re)started since they were
    /// created: the next send must call session.resume first so the adapter
    /// reattaches to its persisted native session instead of losing context.
    needs_resume: Mutex<HashSet<String>>,
    sessions_path: Mutex<PathBuf>,
    log_dir: Mutex<PathBuf>,
    op_counter: AtomicU64,
    session_counter: AtomicU64,
}

impl HostState {
    fn new() -> Self {
        HostState {
            lifecycle: Mutex::new(AdapterLifecycle::default()),
            spawn_lock: Mutex::new(()),
            terms: Arc::new(TerminalSessions::new()),
            sessions: Mutex::new(HashMap::new()),
            avatars_dir: Mutex::new(PathBuf::new()),
            worktrees: Arc::default(),
            worktrees_path: Mutex::new(PathBuf::new()),
            session_tools: Mutex::new(HashMap::new()),
            session_tools_path: Mutex::new(PathBuf::new()),
            describes: Mutex::new(HashMap::new()),
            needs_resume: Mutex::new(HashSet::new()),
            sessions_path: Mutex::new(PathBuf::new()),
            log_dir: Mutex::new(PathBuf::new()),
            op_counter: AtomicU64::new(1),
            session_counter: AtomicU64::new(1),
        }
    }

    /// Persist the session -> adapter map so sessions survive app restarts.
    fn persist_sessions(&self) {
        let path = self.sessions_path.lock().unwrap().clone();
        if path.as_os_str().is_empty() {
            return;
        }
        let map = self.sessions.lock().unwrap().clone();
        if let Ok(text) = serde_json::to_string(&map) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }

    /// Restore the session map saved by a previous run. Every restored
    /// session is marked needs-resume: its adapter process is fresh.
    fn load_sessions(&self) {
        let path = self.sessions_path.lock().unwrap().clone();
        if path.as_os_str().is_empty() {
            return;
        }
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(&text) {
                let mut sessions = self.sessions.lock().unwrap();
                let mut stale = self.needs_resume.lock().unwrap();
                for (sid, adapter_id) in map {
                    sessions.insert(sid.clone(), adapter_id);
                    stale.insert(sid);
                }
            }
        }
    }

    fn persist_session_tools(&self) {
        let path = self.session_tools_path.lock().unwrap().clone();
        if path.as_os_str().is_empty() {
            return;
        }
        let map = self.session_tools.lock().unwrap().clone();
        if let Ok(text) = serde_json::to_string(&map) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }

    fn load_session_tools(&self) {
        let path = self.session_tools_path.lock().unwrap().clone();
        if path.as_os_str().is_empty() {
            return;
        }
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(map) = serde_json::from_str::<HashMap<String, SessionToolInfo>>(&text) {
                let mut tools = self.session_tools.lock().unwrap();
                for (sid, info) in map {
                    tools.insert(sid, info);
                }
            }
        }
    }

    fn persist_worktrees(&self) {
        let path = self.worktrees_path.lock().unwrap().clone();
        if path.as_os_str().is_empty() {
            return;
        }
        let map = self.worktrees.lock().unwrap().clone();
        if let Ok(text) = serde_json::to_string(&map) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }

    fn load_worktrees(&self) {
        let path = self.worktrees_path.lock().unwrap().clone();
        if path.as_os_str().is_empty() {
            return;
        }
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(map) = serde_json::from_str::<HashMap<String, WorktreeInfo>>(&text) {
                let mut worktrees = self.worktrees.lock().unwrap();
                for (sid, info) in map {
                    worktrees.insert(sid, info);
                }
            }
        }
    }

    /// Create a dedicated git worktree for an edit session, on branch
    /// aurqis2/<sessionId> under the app data dir. Fails (and the caller
    /// falls back to the plain project folder) when the project is not a
    /// git repository or git refuses.
    fn try_create_worktree(&self, session_id: &str, repo: &str) -> Result<String, String> {
        run_git_checked(repo, &["rev-parse", "--is-inside-work-tree"])?;
        let base = self
            .sessions_path
            .lock()
            .unwrap()
            .parent()
            .map(|p| p.to_path_buf())
            .ok_or("app data dir is unknown")?;
        let root = base.join("worktrees");
        std::fs::create_dir_all(&root).map_err(|e| format!("cannot create worktree root: {e}"))?;
        let path = root.join(session_id);
        let path_str = path.to_string_lossy().to_string();
        let branch = format!("aurqis2/{session_id}");
        run_git_checked(repo, &["worktree", "add", "-b", &branch, &path_str, "HEAD"])?;
        let provision = provision_worktree(std::path::Path::new(repo), &path);
        let created_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.worktrees.lock().unwrap().insert(
            session_id.to_string(),
            WorktreeInfo { path: path_str.clone(), repo: repo.to_string(), branch, provision, created_at },
        );
        self.persist_worktrees();
        Ok(path_str)
    }

    /// Roll back a freshly created worktree when `session.create` fails so
    /// failed startups never leave behind orphan worktrees or branches.
    async fn rollback_worktree(&self, session_id: &str) {
        let info = self.worktrees.lock().unwrap().remove(session_id);
        if let Some(info) = info {
            self.persist_worktrees();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let wt_path = std::path::Path::new(&info.path);
                if wt_path.exists() {
                    let _ = run_git_checked(&info.repo, &["worktree", "remove", "--force", &info.path]);
                    if wt_path.exists() {
                        let _ = std::fs::remove_dir_all(wt_path);
                    }
                }
                let _ = run_git_checked(&info.repo, &["worktree", "prune"]);
                let _ = run_git_checked(&info.repo, &["branch", "-D", &info.branch]);
            })
            .await;
        }
    }

    fn has_active_turn_for_session(&self, adapter_id: &str, session_id: &str) -> bool {
        self.lifecycle
            .lock()
            .unwrap()
            .has_active_turn(adapter_id, session_id)
    }

    fn op_id(&self) -> String {
        let n = self.op_counter.fetch_add(1, Ordering::SeqCst);
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        format!("op-{millis}-{n}")
    }

    fn mark_adapter_sessions_stale(&self, adapter_id: &str) {
        let sessions = self.sessions.lock().unwrap();
        let mut stale = self.needs_resume.lock().unwrap();
        for (sid, aid) in sessions.iter() {
            if aid == adapter_id {
                stale.insert(sid.clone());
            }
        }
    }

    fn apply_restart_action(&self, app: &AppHandle, adapter_id: &str, action: RestartAction) {
        if action.mark_needs_resume {
            self.mark_adapter_sessions_stale(adapter_id);
        }
        if let Some(proc) = action.shutdown {
            proc.shutdown();
        }
        if let Some(pending) = action.emit_pending {
            let _ = app.emit(
                "adapter:restart-pending",
                json!({
                    "adapterId": adapter_id,
                    "restartPending": pending,
                    "pendingAdapters": action.pending_adapters,
                }),
            );
        }
    }

    fn spawn_adapter_process(
        &self,
        app: &AppHandle,
        adapter_id: &str,
    ) -> Result<Arc<AdapterProcess>, String> {
        let def = adapter_defs()
            .into_iter()
            .find(|d| d.id == adapter_id)
            .ok_or_else(|| format!("unknown adapter: {adapter_id}"))?;
        let log_dir = self.log_dir.lock().unwrap().clone();
        let app_handle = app.clone();
        let aid_for_sink = adapter_id.to_string();
        let sink: EventSink = Arc::new(move |event: Value| {
            let event_type = event.get("type").and_then(Value::as_str);
            let mut fenced = false;
            if let Some(session_id) = event.get("sessionId").and_then(Value::as_str) {
                if matches!(event_type, Some("message.delta" | "message.completed")) {
                    if let Some(host_state) = app_handle.try_state::<HostState>() {
                        if !host_state.has_active_turn_for_session(&aid_for_sink, session_id) {
                            fenced = true;
                        }
                    }
                }
                let path = log_dir.join(format!("{session_id}.jsonl"));
                if let Ok(mut file) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)
                {
                    if fenced {
                        let _ = writeln!(file, "{}", json!({ "fenced": true, "event": &event }));
                    } else {
                        let _ = writeln!(file, "{event}");
                    }
                }
                if matches!(
                    event_type,
                    Some("turn.completed" | "turn.failed" | "session.completed" | "session.failed")
                ) {
                    if let Some(host_state) = app_handle.try_state::<HostState>() {
                        host_state.end_turn_for_session(&app_handle, session_id, None);
                    }
                }
            }
            if !fenced {
                let _ = app_handle.emit("adapter-event", event);
            }
        });
        let args = adapter_launch_args(
            &def.args,
            def.cli_selectable,
            adapter_cli_path(&def.id).as_deref(),
        );
        let mut envs: Vec<(String, String)> = load_adapter_credentials()
            .get(&def.id)
            .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
            .unwrap_or_default();
        if def.uses_decision {
            if let Some(denv) = resolve_decision_env_opt(app) {
                envs.push(("AURQIS2_DECISION_URL".to_string(), denv.url));
                envs.push(("AURQIS2_DECISION_MODEL".to_string(), denv.model));
                envs.push(("AURQIS2_DECISION_KEY".to_string(), denv.api_key));
            }
        }
        if def.plugin_toggle && adapter_plugins_enabled(&def.id) {
            envs.push(("AURQIS2_PLUGINS_ENABLED".to_string(), "1".to_string()));
            let disabled = adapter_disabled_plugins(&def.id);
            if !disabled.is_empty() {
                envs.push(("AURQIS2_DISABLED_PLUGINS".to_string(), disabled.join(",")));
            }
        }
        let stderr_path = self
            .log_dir
            .lock()
            .unwrap()
            .join(format!("adapter-stderr-{adapter_id}.log"));
        let app_for_exit = app.clone();
        let aid_for_exit = adapter_id.to_string();
        let exit_hook: adapter::ExitHook = Arc::new(move |exited_proc: &Arc<AdapterProcess>| {
            if let Some(host_state) = app_for_exit.try_state::<HostState>() {
                host_state.on_adapter_exited(&app_for_exit, &aid_for_exit, exited_proc);
            }
        });
        AdapterProcess::spawn_with_exit(
            &def.command,
            &args,
            &project_root(),
            sink,
            &envs,
            Some(&stderr_path),
            Some(exit_hook),
        )
    }

    fn ensure_process(
        &self,
        app: &AppHandle,
        adapter_id: &str,
    ) -> Result<Arc<AdapterProcess>, String> {
        {
            let action = self.lifecycle.lock().unwrap().take_pending_restart_if_idle(adapter_id);
            self.apply_restart_action(app, adapter_id, action);
        }
        if let Some(process) = self.lifecycle.lock().unwrap().processes.get(adapter_id).cloned() {
            return Ok(process);
        }
        let _spawn_guard = self.spawn_lock.lock().unwrap();
        for _ in 0..8 {
            let pending_action = self
                .lifecycle
                .lock()
                .unwrap()
                .take_pending_restart_if_idle(adapter_id);
            self.apply_restart_action(app, adapter_id, pending_action);
            let spawn_gen = {
                let lc = self.lifecycle.lock().unwrap();
                if let Some(process) = lc.processes.get(adapter_id).cloned() {
                    return Ok(process);
                }
                lc.generation_of(adapter_id)
            };
            let process = self.spawn_adapter_process(app, adapter_id)?;
            let insert_res = self
                .lifecycle
                .lock()
                .unwrap()
                .insert_process_if_current(adapter_id, spawn_gen, process.clone());
            match insert_res {
                Ok(()) => {
                    // A freshly spawned adapter process has no in-memory sessions: every
                    // known session of this adapter must resume before its next send.
                    self.mark_adapter_sessions_stale(adapter_id);
                    return Ok(process);
                }
                Err(stale_proc) => {
                    stale_proc.shutdown();
                }
            }
        }
        Err(format!("adapter {adapter_id} configuration changed repeatedly while spawning"))
    }

    /// Atomically obtain the adapter process and register an active turn so
    /// a deferred restart cannot kill the process out from under a new turn.
    fn prepare_turn_process(
        &self,
        app: &AppHandle,
        adapter_id: &str,
        session_id: &str,
    ) -> Result<(Arc<AdapterProcess>, TurnRegistration), String> {
        let _spawn_guard = self.spawn_lock.lock().unwrap();
        for _ in 0..8 {
            let pending_action = {
                let mut lc = self.lifecycle.lock().unwrap();
                let action = lc.take_pending_restart_if_idle(adapter_id);
                if action.shutdown.is_none() && action.emit_pending.is_none() && !action.mark_needs_resume {
                    if let Some(proc) = lc.processes.get(adapter_id).cloned() {
                        let reg = lc.begin_turn(adapter_id, session_id);
                        return Ok((proc, reg));
                    }
                }
                action
            };
            self.apply_restart_action(app, adapter_id, pending_action);
            let spawn_gen = {
                let mut lc = self.lifecycle.lock().unwrap();
                if let Some(proc) = lc.processes.get(adapter_id).cloned() {
                    let reg = lc.begin_turn(adapter_id, session_id);
                    return Ok((proc, reg));
                }
                lc.generation_of(adapter_id)
            };
            let process = self.spawn_adapter_process(app, adapter_id)?;
            let reg_or_stale = {
                let mut lc = self.lifecycle.lock().unwrap();
                match lc.insert_process_if_current(adapter_id, spawn_gen, process.clone()) {
                    Ok(()) => Ok(lc.begin_turn(adapter_id, session_id)),
                    Err(stale_proc) => Err(stale_proc),
                }
            };
            match reg_or_stale {
                Ok(reg) => {
                    self.mark_adapter_sessions_stale(adapter_id);
                    return Ok((process, reg));
                }
                Err(stale_proc) => {
                    stale_proc.shutdown();
                }
            }
        }
        Err(format!("adapter {adapter_id} configuration changed repeatedly while starting turn"))
    }

    fn end_turn_for_adapter_session(
        &self,
        app: &AppHandle,
        adapter_id: &str,
        session_id: &str,
        expected_token: Option<u64>,
    ) {
        let action = self
            .lifecycle
            .lock()
            .unwrap()
            .end_turn(adapter_id, session_id, expected_token);
        self.apply_restart_action(app, adapter_id, action);
    }

    fn end_turn_for_session(
        &self,
        app: &AppHandle,
        session_id: &str,
        expected_token: Option<u64>,
    ) {
        let adapter_id = self.sessions.lock().unwrap().get(session_id).cloned();
        if let Some(adapter_id) = adapter_id {
            self.end_turn_for_adapter_session(app, &adapter_id, session_id, expected_token);
        }
    }

    fn on_adapter_exited(
        &self,
        app: &AppHandle,
        adapter_id: &str,
        exited_proc: &Arc<AdapterProcess>,
    ) {
        let action = self
            .lifecycle
            .lock()
            .unwrap()
            .on_process_exited(adapter_id, exited_proc);
        self.apply_restart_action(app, adapter_id, action);
    }

    fn request_adapter_restart(&self, app: &AppHandle, adapter_id: &str) -> bool {
        let action = self.lifecycle.lock().unwrap().request_restart(adapter_id);
        let deferred = action.emit_pending == Some(true);
        self.apply_restart_action(app, adapter_id, action);
        deferred
    }

    fn process_for_session(&self, session_id: &str) -> Result<Arc<AdapterProcess>, String> {
        let adapter_id = self
            .sessions
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .ok_or_else(|| format!("unknown session: {session_id}"))?;
        self.lifecycle
            .lock()
            .unwrap()
            .processes
            .get(&adapter_id)
            .cloned()
            .ok_or_else(|| "adapter process not running".to_string())
    }

    /// Stop (or defer stopping if responding) all running adapter
    /// processes whose manifest declares `usesDecision: true` so the
    /// next send respawns them with the newly resolved decision
    /// endpoint/credentials.
    fn shutdown_decision_adapters(&self, app: &AppHandle) {
        let decision_ids: Vec<String> = adapter_defs()
            .into_iter()
            .filter(|d| d.uses_decision)
            .map(|d| d.id)
            .collect();
        for id in decision_ids {
            self.request_adapter_restart(app, &id);
        }
    }
}

#[tauri::command]
fn list_adapters() -> Value {
    let custom: Vec<String> = load_custom_agents().into_iter().map(|c| c.id).collect();
    Value::Array(
        adapter_defs()
            .iter()
            .map(|d| json!({
                "id": d.id.as_str(),
                "name": d.name.as_str(),
                "credentials": d.credentials,
                "pluginToggle": d.plugin_toggle,
                "cliSelectable": d.cli_selectable,
                "custom": custom.contains(&d.id),
            }))
            .collect(),
    )
}

/// Which credential keys are set per adapter (names only, never values).
#[tauri::command]
fn adapter_credential_state() -> Value {
    let map = load_adapter_credentials();
    Value::Object(
        map.iter()
            .map(|(id, keys)| (id.clone(), Value::Array(keys.keys().map(|k| Value::String(k.clone())).collect())))
            .collect(),
    )
}

/// Save credential values for one adapter (an empty value deletes
/// that key). Always persists immediately; stops the adapter process
/// immediately when idle, or marks it restart-pending until active
/// responding sessions finish.
#[tauri::command]
fn set_adapter_credentials(
    app: AppHandle,
    state: State<'_, HostState>,
    adapter_id: String,
    values: HashMap<String, String>,
) -> Result<Value, String> {
    let mut map = load_adapter_credentials();
    let entry = map.entry(adapter_id.clone()).or_default();
    for (k, v) in values {
        if v.is_empty() {
            entry.remove(&k);
        } else {
            entry.insert(k, v);
        }
    }
    if entry.is_empty() {
        map.remove(&adapter_id);
    }
    save_adapter_credentials(&map)?;
    let restart_pending = state.request_adapter_restart(&app, &adapter_id);
    Ok(json!({ "ok": true, "restartPending": restart_pending }))
}

/// Which adapters have the user-plugin toggle on (Settings state;
/// only the boolean, disabled list, and deferred-restart status
/// travel back, never anything sensitive).
#[tauri::command]
fn adapter_settings_state(state: State<'_, HostState>) -> Value {
    let map = load_adapter_settings();
    let pending: HashSet<String> = state
        .lifecycle
        .lock()
        .unwrap()
        .pending_adapters()
        .into_iter()
        .collect();
    let mut out = serde_json::Map::new();
    for (id, s) in &map {
        out.insert(
            id.clone(),
            json!({
                "pluginsEnabled": s.plugins_enabled,
                "disabledPlugins": s.disabled_plugins,
                "cliPath": s.cli_path,
                "restartPending": pending.contains(id),
            }),
        );
    }
    for id in &pending {
        if !out.contains_key(id) {
            out.insert(
                id.clone(),
                json!({
                    "pluginsEnabled": false,
                    "disabledPlugins": [],
                    "cliPath": Value::Null,
                    "restartPending": true,
                }),
            );
        }
    }
    Value::Object(out)
}

#[tauri::command]
fn adapter_restart_pending_state(state: State<'_, HostState>) -> Vec<String> {
    state.lifecycle.lock().unwrap().pending_adapters()
}

/// Save the user-plugin toggle for one adapter. Always persists
/// immediately; stops the adapter immediately when idle or marks it
/// restart-pending if responding sessions are active.
#[tauri::command]
fn set_adapter_plugins_enabled(
    app: AppHandle,
    state: State<'_, HostState>,
    adapter_id: String,
    enabled: bool,
) -> Result<Value, String> {
    let mut map = load_adapter_settings();
    map.entry(adapter_id.clone()).or_default().plugins_enabled = enabled;
    save_adapter_settings(&map)?;
    let restart_pending = state.request_adapter_restart(&app, &adapter_id);
    Ok(json!({ "ok": true, "restartPending": restart_pending }))
}

/// Save the per-plugin disable list for one adapter (applies
/// while its plugin toggle is on). Always persists immediately and
/// defers restart while responding sessions are active.
#[tauri::command]
fn set_adapter_disabled_plugins(
    app: AppHandle,
    state: State<'_, HostState>,
    adapter_id: String,
    disabled: Vec<String>,
) -> Result<Value, String> {
    let mut map = load_adapter_settings();
    map.entry(adapter_id.clone()).or_default().disabled_plugins = disabled;
    save_adapter_settings(&map)?;
    let restart_pending = state.request_adapter_restart(&app, &adapter_id);
    Ok(json!({ "ok": true, "restartPending": restart_pending }))
}

/// Save (or clear when empty/None) a custom CLI executable path for one
/// adapter. Persists immediately and restarts the adapter when idle (or
/// defers restart while responding sessions are active).
#[tauri::command]
fn set_adapter_cli_path(
    app: AppHandle,
    state: State<'_, HostState>,
    adapter_id: String,
    cli_path: Option<String>,
) -> Result<Value, String> {
    let mut map = load_adapter_settings();
    let normalized = cli_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    map.entry(adapter_id.clone()).or_default().cli_path = normalized;
    save_adapter_settings(&map)?;
    let restart_pending = state.request_adapter_restart(&app, &adapter_id);
    Ok(json!({ "ok": true, "restartPending": restart_pending }))
}

#[tauri::command]
fn list_custom_agents() -> Value {
    Value::Array(
        load_custom_agents()
            .iter()
            .map(|c| json!({ "id": c.id.as_str(), "name": c.name.as_str(), "command": c.command.as_str(), "args": &c.args, "acp": c.acp }))
            .collect(),
    )
}

#[tauri::command]
fn add_custom_agent(id: String, name: String, command: String, args: Vec<String>, acp: Option<bool>) -> Result<Value, String> {
    let id = id.trim().to_lowercase();
    let valid = !id.is_empty()
        && id.len() <= 40
        && id.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return Err("IDは英小文字・数字・-・_ で、先頭は英数字にしてください（40文字まで）".to_string());
    }
    if name.trim().is_empty() {
        return Err("表示名を入力してください".to_string());
    }
    if command.trim().is_empty() {
        return Err("コマンドを入力してください".to_string());
    }
    if adapter_defs().iter().any(|d| d.id == id) {
        return Err(format!("ID「{id}」は既に使われています"));
    }
    let mut list = load_custom_agents();
    list.push(CustomAgent { id: id.clone(), name: name.trim().to_string(), command: command.trim().to_string(), args, acp: acp.unwrap_or(false) });
    save_custom_agents(&list)?;
    Ok(json!({ "id": id }))
}

/// Where each command would be found when an adapter starts it (null when missing).
#[tauri::command]
fn find_commands(names: Vec<String>) -> HashMap<String, Option<String>> {
    let path = adapter::augmented_adapter_path();
    names
        .into_iter()
        .map(|name| {
            let found = adapter::resolve_adapter_command(&name, &path);
            let found = found.is_file().then(|| found.to_string_lossy().to_string());
            (name, found)
        })
        .collect()
}

#[tauri::command]
fn remove_custom_agent(app: AppHandle, state: State<'_, HostState>, id: String) -> Result<(), String> {
    let mut list = load_custom_agents();
    let before = list.len();
    list.retain(|c| c.id != id);
    if list.len() == before {
        return Err("custom agent not found".to_string());
    }
    save_custom_agents(&list)?;
    state.request_adapter_restart(&app, &id);
    Ok(())
}

/// limits.execConfinement of a describe result; undeclared counts as
/// "none" (the adapter cannot confine command effects to the cwd).
fn confinement_of(describe: &Value) -> String {
    describe
        .get("limits")
        .and_then(|l| l.get("execConfinement"))
        .and_then(|v| v.as_str())
        .unwrap_or("none")
        .to_string()
}

impl HostState {
    /// The adapter's declared exec confinement, from the cached describe
    /// when available and a fresh describe call otherwise.
    async fn exec_confinement(&self, app: &AppHandle, adapter_id: &str) -> Result<String, String> {
        if let Some(d) = self.describes.lock().unwrap().get(adapter_id) {
            return Ok(confinement_of(d));
        }
        let process = self.ensure_process(app, adapter_id)?;
        let d = tauri::async_runtime::spawn_blocking(move || process.call("describe", json!({})))
            .await
            .map_err(|e| format!("describe task failed: {e}"))??;
        let c = confinement_of(&d);
        self.describes
            .lock()
            .unwrap()
            .insert(adapter_id.to_string(), d);
        Ok(c)
    }
}

#[tauri::command]
async fn adapter_describe(
    app: AppHandle,
    state: State<'_, HostState>,
    adapter_id: String,
) -> Result<Value, String> {
    let process = state.ensure_process(&app, &adapter_id)?;
    let d = tauri::async_runtime::spawn_blocking(move || process.call("describe", json!({})))
        .await
        .map_err(|e| format!("describe task failed: {e}"))??;
    state
        .describes
        .lock()
        .unwrap()
        .insert(adapter_id, d.clone());
    Ok(d)
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ResolvedPermissionPolicy {
    adapter_mode: String,
    exec: String,
    approval: String,
}

impl ResolvedPermissionPolicy {
    fn to_json(&self) -> Value {
        json!({
            "mode": self.adapter_mode,
            "exec": self.exec,
            "approval": self.approval,
        })
    }
}

fn resolve_effective_adapter_mode(
    mode: Option<&str>,
    approval_mode: Option<&str>,
    fallback_mode: &str,
) -> &'static str {
    let raw_mode = mode
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| match approval_mode.map(str::trim) {
            Some(m @ ("plan" | "read-only" | "edit")) => Some(m),
            _ => None,
        })
        .unwrap_or(fallback_mode);
    if raw_mode == "plan" || raw_mode == "read-only" {
        "read-only"
    } else {
        "edit"
    }
}

fn resolve_permission_policy_with_confinement<F>(
    adapter_id: &str,
    mode: Option<&str>,
    approval_mode: Option<&str>,
    exec_allow: Option<bool>,
    exec_allow_confirmed: Option<bool>,
    fallback_mode: &str,
    fallback_exec: &str,
    confinement_lookup: F,
) -> Result<ResolvedPermissionPolicy, String>
where
    F: FnOnce() -> Result<String, String>,
{
    let adapter_mode = resolve_effective_adapter_mode(mode, approval_mode, fallback_mode);
    let exec = if adapter_mode == "read-only" {
        "none"
    } else {
        match exec_allow {
            Some(true) => {
                let confinement = confinement_lookup()?;
                if confinement == "cwd" || exec_allow_confirmed.unwrap_or(false) {
                    "allow"
                } else {
                    return Err(format!(
                        "exec-allow-confirmation-required: adapter {adapter_id} declares execConfinement={confinement}"
                    ));
                }
            }
            Some(false) => "on-request",
            None => match fallback_exec {
                "allow" => "allow",
                _ => "on-request",
            },
        }
    };
    let approval = match approval_mode.map(str::trim) {
        Some("never") => "never",
        Some("auto-all") if adapter_mode == "edit" && exec == "allow" => "never",
        _ => "on-request",
    };
    Ok(ResolvedPermissionPolicy {
        adapter_mode: adapter_mode.to_string(),
        exec: exec.to_string(),
        approval: approval.to_string(),
    })
}

fn apply_turn_overrides(
    params: &mut Value,
    permission_policy: Option<&Value>,
    model: Option<&str>,
    effort: Option<&str>,
) {
    if let Some(policy) = permission_policy {
        params["permissionPolicy"] = policy.clone();
    }
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        params["model"] = Value::String(m.to_string());
    }
    if let Some(e) = effort.map(str::trim).filter(|s| !s.is_empty()) {
        params["effort"] = Value::String(e.to_string());
    }
}

fn is_busy_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("already pending")
        || lower.contains("already running")
        || lower.starts_with("busy:")
}

impl HostState {
    async fn resolve_session_turn_policy(
        &self,
        app: &AppHandle,
        session_id: &str,
        adapter_id: &str,
        mode: Option<&str>,
        approval_mode: Option<&str>,
        exec_allow: Option<bool>,
        exec_allow_confirmed: Option<bool>,
    ) -> Result<Option<Value>, String> {
        if mode.is_none() && approval_mode.is_none() && exec_allow.is_none() {
            return Ok(None);
        }
        let (fallback_mode, fallback_exec) = self
            .session_tools
            .lock()
            .unwrap()
            .get(session_id)
            .map(|info| (info.mode.clone(), info.exec.clone()))
            .unwrap_or_else(|| ("edit".to_string(), "on-request".to_string()));
        let effective_mode =
            resolve_effective_adapter_mode(mode, approval_mode, &fallback_mode);
        let pre_confinement = if effective_mode != "read-only" && exec_allow == Some(true) {
            Some(self.exec_confinement(app, adapter_id).await?)
        } else {
            None
        };
        let resolved = resolve_permission_policy_with_confinement(
            adapter_id,
            mode,
            approval_mode,
            exec_allow,
            exec_allow_confirmed,
            &fallback_mode,
            &fallback_exec,
            || pre_confinement.clone().ok_or_else(|| "exec confinement unavailable".to_string()),
        )?;
        let changed = {
            let mut tools = self.session_tools.lock().unwrap();
            if let Some(info) = tools.get_mut(session_id) {
                if info.mode != resolved.adapter_mode || info.exec != resolved.exec {
                    info.mode = resolved.adapter_mode.clone();
                    info.exec = resolved.exec.clone();
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if changed {
            self.persist_session_tools();
        }
        Ok(Some(resolved.to_json()))
    }
}

#[tauri::command]
async fn session_create(
    app: AppHandle,
    state: State<'_, HostState>,
    adapter_id: String,
    cwd: String,
    prompt: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    soul: Option<String>,
    role: Option<String>,
    mode: Option<String>,
    exec_allow: Option<bool>,
    exec_allow_confirmed: Option<bool>,
    host_tools: Option<bool>,
    approval_mode: Option<String>,
) -> Result<String, String> {
    let n = state.session_counter.fetch_add(1, Ordering::SeqCst);
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let session_id = format!("s-{millis}-{n}");
    let ui_role = role.filter(|r| !r.trim().is_empty()).unwrap_or_else(|| "edit".to_string());
    let ui_mode = mode.filter(|m| !m.trim().is_empty()).unwrap_or_else(|| ui_role.clone());
    // Translate the UI vocabulary into the adapter protocol's: adapters
    // accept roles research|edit|review|verify and policy modes
    // read-only|edit. The UI's "plan" is a read-only policy, not a role —
    // passing it through verbatim makes session.create fail validation.
    let adapter_role = if ui_role == "plan" { "research" } else { ui_role.as_str() };
    let effective_mode = resolve_effective_adapter_mode(Some(&ui_mode), approval_mode.as_deref(), "edit");
    let pre_confinement = if effective_mode != "read-only" && exec_allow.unwrap_or(false) {
        Some(state.exec_confinement(&app, &adapter_id).await?)
    } else {
        None
    };
    let resolved_policy = resolve_permission_policy_with_confinement(
        &adapter_id,
        Some(&ui_mode),
        approval_mode.as_deref(),
        Some(exec_allow.unwrap_or(false)),
        exec_allow_confirmed,
        "edit",
        "on-request",
        || pre_confinement.clone().ok_or_else(|| "exec confinement unavailable".to_string()),
    )?;
    let has_initial_prompt = prompt.as_deref().map(|p| !p.trim().is_empty()).unwrap_or(false);
    let (process, turn_reg) = if has_initial_prompt {
        let (proc, reg) = state.prepare_turn_process(&app, &adapter_id, &session_id)?;
        (proc, Some(reg))
    } else {
        (state.ensure_process(&app, &adapter_id)?, None)
    };
    // Phase 2 increment 1: edit sessions work in a dedicated git worktree
    // so the project folder stays clean until the user merges from the
    // change card. Plan (read-only) sessions and non-git projects keep
    // using the project folder directly. Adapters that declare
    // canEdit=false (e.g. muse) cannot change files, so they skip the
    // worktree (and its provisioning cost) entirely.
    let can_edit = state
        .describes
        .lock()
        .unwrap()
        .get(&adapter_id)
        .and_then(|d| d.get("capabilities"))
        .and_then(|c| c.get("canEdit"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let mut effective_cwd = cwd.clone();
    let mut created_worktree = false;
    if resolved_policy.adapter_mode != "read-only" && can_edit {
        if let Ok(wt) = state.try_create_worktree(&session_id, &cwd) {
            effective_cwd = wt;
            created_worktree = true;
            state.checkpoint_before_turn(&session_id).await;
        }
    }
    let mut params = json!({
        "sessionId": session_id,
        "operationId": state.op_id(),
        "cwd": effective_cwd,
        "role": adapter_role,
        "permissionPolicy": resolved_policy.to_json(),
    });
    if let Some(prompt) = prompt.filter(|p| !p.trim().is_empty()) {
        params["initialPrompt"] = Value::String(prompt);
    }
    if let Some(model) = model.filter(|m| !m.trim().is_empty()) {
        params["model"] = Value::String(model);
    }
    if let Some(effort) = effort.filter(|e| !e.trim().is_empty()) {
        params["effort"] = Value::String(effort);
    }
    // Persona text (spec: capabilities.soul). Only adapters that declare
    // the soul capability know what to do with it; the rest ignore it.
    if let Some(soul) = soul.filter(|s| !s.trim().is_empty()) {
        params["soul"] = Value::String(soul);
    }
    // Host-provided tools (spec v1.7): adapters that declare the
    // hostTools capability receive the tool list for this session,
    // filtered by the session's policy (read-only sessions get the
    // read tools only; run_command only when exec is not "none").
    // Callers can opt out per session (task sessions pass false).
    let host_tools_cap = state
        .describes
        .lock()
        .unwrap()
        .get(&adapter_id)
        .and_then(|d| d.get("capabilities"))
        .and_then(|c| c.get("hostTools"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if host_tools.unwrap_or(true) && host_tools_cap {
        params["hostTools"] = host_tool_defs(&resolved_policy.adapter_mode, &resolved_policy.exec);
    }
    state.session_tools.lock().unwrap().insert(
        session_id.clone(),
        SessionToolInfo {
            cwd: effective_cwd.clone(),
            mode: resolved_policy.adapter_mode.clone(),
            exec: resolved_policy.exec.clone(),
        },
    );
    state.persist_session_tools();
    // Register the session mapping before calling session.create so any
    // synchronous turn events emitted during an initialPrompt are routed to
    // the right adapter_id; roll back if session.create itself fails.
    state
        .sessions
        .lock()
        .unwrap()
        .insert(session_id.clone(), adapter_id.clone());
    let sid = session_id.clone();
    let create_res = tauri::async_runtime::spawn_blocking(move || process.call("session.create", params))
        .await
        .map_err(|e| format!("session.create task failed: {e}"))
        .and_then(|r| r);
    if let Err(err) = create_res {
        state.sessions.lock().unwrap().remove(&session_id);
        state.session_tools.lock().unwrap().remove(&session_id);
        state.persist_session_tools();
        if let Some(TurnRegistration::Started(token)) = turn_reg {
            state.end_turn_for_adapter_session(&app, &adapter_id, &session_id, Some(token));
        }
        if created_worktree {
            state.rollback_worktree(&session_id).await;
        }
        return Err(err);
    }
    state.persist_sessions();
    Ok(sid)
}

#[tauri::command]
async fn session_send(
    app: AppHandle,
    state: State<'_, HostState>,
    session_id: String,
    text: String,
    mode: Option<String>,
    approval_mode: Option<String>,
    exec_allow: Option<bool>,
    exec_allow_confirmed: Option<bool>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<Value, String> {
    let adapter_id = state
        .sessions
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or_else(|| format!("unknown session: {session_id}"))?;
    let permission_policy = state
        .resolve_session_turn_policy(
            &app,
            &session_id,
            &adapter_id,
            mode.as_deref(),
            approval_mode.as_deref(),
            exec_allow,
            exec_allow_confirmed,
        )
        .await?;
    let (process, turn_reg) = state.prepare_turn_process(&app, &adapter_id, &session_id)?;
    if matches!(turn_reg, TurnRegistration::Started(_)) {
        state.checkpoint_before_turn(&session_id).await;
    }
    let release_if_started = |reg: TurnRegistration| {
        if let TurnRegistration::Started(token) = reg {
            state.end_turn_for_adapter_session(&app, &adapter_id, &session_id, Some(token));
        }
    };
    let probe = process.clone();
    // Capability and Dot lifecycle checks are read-only. Never infer that an
    // errored mutation was refused before acceptance, then send another operation.
    let description = match tauri::async_runtime::spawn_blocking(move || probe.call("describe", json!({})))
        .await
        .map_err(|e| format!("describe task failed: {e}"))
        .and_then(|r| r)
    {
        Ok(d) => d,
        Err(err) => {
            release_if_started(turn_reg);
            return Err(err);
        }
    };
    let can_resume = description
        .get("capabilities")
        .and_then(|c| c.get("canResume"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let is_dot = adapter_id == "chatgpt-dot";
    let closed = if is_dot && can_resume {
        let probe = process.clone();
        let sid = session_id.clone();
        let replay = match tauri::async_runtime::spawn_blocking(move || {
            probe.call("session.replay", json!({ "sessionId": sid, "fromSeq": 0 }))
        })
        .await
        .map_err(|e| format!("session lifecycle check failed: {e}"))
        .and_then(|r| r)
        {
            Ok(r) => r,
            Err(err) => {
                release_if_started(turn_reg);
                return Err(err);
            }
        };
        replay.get("closed").and_then(Value::as_bool)
    } else {
        None
    };
    let stale = state.needs_resume.lock().unwrap().contains(&session_id);
    let method = match session_dispatch::send_method(is_dot, can_resume, stale, closed) {
        Ok(m) => m,
        Err(err) => {
            release_if_started(turn_reg);
            return Err(err);
        }
    };
    let operation_id = state.op_id();
    let sid = session_id.clone();
    let mut params = json!({
        "sessionId": sid,
        "operationId": operation_id,
        "text": text,
    });
    apply_turn_overrides(
        &mut params,
        permission_policy.as_ref(),
        model.as_deref(),
        effort.as_deref(),
    );
    let rpc_res = tauri::async_runtime::spawn_blocking(move || process.call(method, params))
        .await
        .map_err(|e| format!("session dispatch task failed: {e}"))
        .and_then(|r| r);
    match rpc_res {
        Ok(value) => {
            state.needs_resume.lock().unwrap().remove(&session_id);
            Ok(value)
        }
        Err(err) => {
            if let TurnRegistration::Started(token) = turn_reg {
                if !is_busy_error(&err) {
                    state.end_turn_for_adapter_session(
                        &app,
                        &adapter_id,
                        &session_id,
                        Some(token),
                    );
                }
            }
            Err(err)
        }
    }
}

#[tauri::command]
async fn session_interrupt(
    state: State<'_, HostState>,
    session_id: String,
) -> Result<Value, String> {
    let process = state.process_for_session(&session_id)?;
    let operation_id = state.op_id();
    tauri::async_runtime::spawn_blocking(move || {
        process.call(
            "session.interrupt",
            json!({ "sessionId": session_id, "operationId": operation_id }),
        )
    })
    .await
    .map_err(|e| format!("session.interrupt task failed: {e}"))?
}

#[tauri::command]
async fn session_cancel_wait(
    state: State<'_, HostState>,
    session_id: String,
    wait_id: String,
) -> Result<Value, String> {
    let process = state.process_for_session(&session_id)?;
    let operation_id = state.op_id();
    tauri::async_runtime::spawn_blocking(move || {
        process.call(
            "session.cancel_wait",
            json!({ "sessionId": session_id, "operationId": operation_id, "waitId": wait_id }),
        )
    })
    .await
    .map_err(|e| format!("session.cancel_wait task failed: {e}"))?
}

#[tauri::command]
async fn session_stop(
    app: AppHandle,
    state: State<'_, HostState>,
    session_id: String,
) -> Result<Value, String> {
    let process = match state.process_for_session(&session_id) {
        Ok(proc) => proc,
        Err(err) => {
            state.end_turn_for_session(&app, &session_id, None);
            return Err(err);
        }
    };
    let operation_id = state.op_id();
    let sid = session_id.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        process.call(
            "session.stop",
            json!({ "sessionId": sid, "operationId": operation_id }),
        )
    })
    .await
    .map_err(|e| format!("session.stop task failed: {e}"))
    .and_then(|r| r);
    state.end_turn_for_session(&app, &session_id, None);
    res
}

#[tauri::command]
async fn session_resume(
    app: AppHandle,
    state: State<'_, HostState>,
    session_id: String,
    text: String,
    mode: Option<String>,
    approval_mode: Option<String>,
    exec_allow: Option<bool>,
    exec_allow_confirmed: Option<bool>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<Value, String> {
    let adapter_id = state
        .sessions
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or_else(|| format!("unknown session: {session_id}"))?;
    let permission_policy = state
        .resolve_session_turn_policy(
            &app,
            &session_id,
            &adapter_id,
            mode.as_deref(),
            approval_mode.as_deref(),
            exec_allow,
            exec_allow_confirmed,
        )
        .await?;
    let (process, turn_reg) = state.prepare_turn_process(&app, &adapter_id, &session_id)?;
    let operation_id = state.op_id();
    let sid = session_id.clone();
    let mut params = json!({
        "sessionId": sid,
        "operationId": operation_id,
        "text": text,
    });
    apply_turn_overrides(
        &mut params,
        permission_policy.as_ref(),
        model.as_deref(),
        effort.as_deref(),
    );
    let rpc_res = tauri::async_runtime::spawn_blocking(move || process.call("session.resume", params))
        .await
        .map_err(|e| format!("session.resume task failed: {e}"))
        .and_then(|r| r);
    match rpc_res {
        Ok(value) => {
            state.needs_resume.lock().unwrap().remove(&session_id);
            Ok(value)
        }
        Err(err) => {
            if let TurnRegistration::Started(token) = turn_reg {
                if !is_busy_error(&err) {
                    state.end_turn_for_adapter_session(
                        &app,
                        &adapter_id,
                        &session_id,
                        Some(token),
                    );
                }
            }
            Err(err)
        }
    }
}

#[tauri::command]
async fn session_app_view(
    app: AppHandle, state: State<'_, HostState>, session_id: String, turn_id: String, call_id: String,
) -> Result<Value, String> {
    let adapter = state.sessions.lock().unwrap().get(&session_id).cloned()
        .ok_or("Unknown app view session")?;
    let process = state.ensure_process(&app, &adapter)?;
    tauri::async_runtime::spawn_blocking(move || process.call("session.app_view",
        json!({ "sessionId": session_id, "turnId": turn_id, "callId": call_id })))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn session_replay(
    state: State<'_, HostState>,
    session_id: String,
    from_seq: u64,
) -> Result<Value, String> {
    let process = state.process_for_session(&session_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        process.call(
            "session.replay",
            json!({ "sessionId": session_id, "fromSeq": from_seq }),
        )
    })
    .await
    .map_err(|e| format!("session.replay task failed: {e}"))?
}

#[tauri::command]
async fn approval_respond(
    state: State<'_, HostState>,
    session_id: String,
    approval_id: String,
    decision: String,
) -> Result<Value, String> {
    let process = state.process_for_session(&session_id)?;
    let operation_id = state.op_id();
    tauri::async_runtime::spawn_blocking(move || {
        process.call(
            "approval.respond",
            json!({ "approvalId": approval_id, "operationId": operation_id, "decision": decision }),
        )
    })
    .await
    .map_err(|e| format!("approval.respond task failed: {e}"))?
}

/// The host-provided tool set (spec v1.7), filtered by the session's
/// permission policy: write tools only for edit sessions, run_command
/// only when the session's exec policy is not "none".
fn host_tool_defs(mode: &str, exec: &str) -> Value {
    let mut tools = vec![
        json!({
            "name": "read_file",
            "description": "Read a text file. Returns its content (truncated when very long). A path outside the working folder is opened only when the user approves it.",
            "inputSchema": {"type": "object", "properties": {"path": {"type": "string", "description": "File path, relative to the working folder, or absolute (outside paths need user approval)"}}, "required": ["path"]}
        }),
        json!({
            "name": "list_dir",
            "description": "List the entries of a folder. A path outside the working folder is opened only when the user approves it.",
            "inputSchema": {"type": "object", "properties": {"path": {"type": "string", "description": "Folder path (default: the working folder itself)"}}}
        }),
        json!({
            "name": "search_text",
            "description": "Search text files for a substring. Returns matching lines as path:line: text. The search root defaults to the working folder; a root outside it needs the user's approval.",
            "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}, "path": {"type": "string", "description": "Optional subfolder to search in"}}, "required": ["query"]}
        }),
    ];
    if mode == "edit" {
        tools.push(json!({
            "name": "write_file",
            "description": "Create a file or overwrite it completely with the given content. Parent folders are created as needed. A path outside the working folder needs the user's approval.",
            "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}, "required": ["path", "content"]}
        }));
        tools.push(json!({
            "name": "edit_file",
            "description": "Replace the first occurrence of old_text with new_text in a file. Fails when old_text is not present. A path outside the working folder needs the user's approval.",
            "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}, "old_text": {"type": "string"}, "new_text": {"type": "string"}}, "required": ["path", "old_text", "new_text"]}
        }));
    }
    if exec != "none" {
        tools.push(json!({
            "name": "run_command",
            "description": "Run a shell command in the working folder and return its combined output and exit code. May require the user's approval.",
            "inputSchema": {"type": "object", "properties": {"command": {"type": "string"}, "timeout_sec": {"type": "number", "description": "Timeout in seconds (default 120, max 600)"}}, "required": ["command"]}
        }));
    }
    Value::Array(tools)
}

#[tauri::command]
fn session_info(state: State<'_, HostState>, session_id: String) -> Result<Value, String> {
    let info = state
        .session_tools
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or_else(|| "unknown session".to_string())?;
    Ok(json!({ "cwd": info.cwd, "mode": info.mode, "exec": info.exec }))
}

include!("host_tools.rs");

#[tauri::command]
async fn session_dispose(
    app: AppHandle,
    state: State<'_, HostState>,
    session_id: String,
) -> Result<Value, String> {
    let process = match state.process_for_session(&session_id) {
        Ok(proc) => proc,
        Err(err) => {
            state.end_turn_for_session(&app, &session_id, None);
            return Err(err);
        }
    };
    let operation_id = state.op_id();
    let sid = session_id.clone();
    let mut result = tauri::async_runtime::spawn_blocking(move || {
        process.call(
            "session.dispose",
            json!({ "sessionId": sid, "operationId": operation_id }),
        )
    })
    .await
    .map_err(|e| format!("session.dispose task failed: {e}"))
    .and_then(|r| r);
    state.end_turn_for_session(&app, &session_id, None);
    state.sessions.lock().unwrap().remove(&session_id);
    state.needs_resume.lock().unwrap().remove(&session_id);
    state.persist_sessions();
    // Worktree hygiene: drop the session's worktree only when it holds no
    // uncommitted or unmerged work. A worktree with work stays tracked so the
    // change card can still merge or discard it explicitly. (The cloned
    // info is bound first so no lock guard is held across the await.)
    let wt_info = state.worktrees.lock().unwrap().get(&session_id).cloned();
    if let Some(info) = wt_info {
        let probe = info.clone();
        let clean = tauri::async_runtime::spawn_blocking(move || {
            worktree_is_disposable(&probe)
        })
        .await
        .unwrap_or(false);
        if clean {
            let _ = run_git_checked(&info.repo, &["worktree", "remove", "--force", &info.path]);
            let _ = run_git_checked(&info.repo, &["branch", "-D", &info.branch]);
            state.worktrees.lock().unwrap().remove(&session_id);
            state.persist_worktrees();
        } else if let Ok(Value::Object(fields)) = &mut result {
            fields.insert("worktreeKept".into(), Value::Bool(true));
        }
    }
    result
}

include!("worktree.rs");

include!("attachments.rs");

include!("transcript.rs");

include!("settings_reflection_tests.rs");


#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let program = "explorer";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let program = "xdg-open";
    std::process::Command::new(program)
        .arg(&path)
        .spawn()
        .map_err(|e| format!("cannot open folder: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn pick_folder(initial: Option<String>) -> Option<String> {
    let mut dlg = rfd::AsyncFileDialog::new().set_title("プロジェクトフォルダを選ぶ");
    if let Some(dir) = initial.filter(|s| !s.trim().is_empty()) {
        dlg = dlg.set_directory(dir);
    }
    dlg.pick_folder()
        .await
        .map(|handle| handle.path().to_string_lossy().to_string())
}

#[tauri::command]
async fn pick_file(initial: Option<String>, title: Option<String>) -> Option<String> {
    let mut dlg = rfd::AsyncFileDialog::new()
        .set_title(title.as_deref().unwrap_or("ファイルを選ぶ"));
    if let Some(raw) = initial.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(&raw);
        let dir = if p.is_dir() {
            Some(p)
        } else {
            p.parent().filter(|parent| parent.is_dir()).map(PathBuf::from)
        };
        if let Some(dir) = dir {
            dlg = dlg.set_directory(dir);
        }
    }
    dlg.pick_file()
        .await
        .map(|handle| handle.path().to_string_lossy().to_string())
}

#[tauri::command]
fn session_events(state: State<'_, HostState>, session_id: String) -> Result<Value, String> {
    let log_dir = state.log_dir.lock().unwrap().clone();
    let path = log_dir.join(format!("{session_id}.jsonl"));
    let content = std::fs::read_to_string(&path).unwrap_or_default();
    let events: Vec<Value> = content
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    Ok(Value::Array(events))
}


/// Decision-model judge (System One API — Jev today; Cloudflare's
/// Clef speaks the same API, so the endpoint and model are caller's
/// choice): one POST answers several named noul questions about a
/// text state. Runs from Rust because the webview cannot call these
/// APIs directly (CORS). Returns the raw response body; the caller
/// reads answers.<name>.noul (or result.answers on Workers AI).
#[tauri::command]
fn decision_judge(
    app: AppHandle,
    adapter_id: Option<String>,
    state: String,
    questions: Vec<(String, String)>,
) -> Result<String, String> {
    let denv = resolve_decision_env(&app, adapter_id.as_deref())?;
    let mut qs = serde_json::Map::new();
    for (name, instructions) in &questions {
        qs.insert(name.clone(), serde_json::json!({ "type": "noul", "instructions": instructions }));
    }
    let body = serde_json::json!({ "model": denv.model, "state": state, "questions": qs });
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(30))
        .build();
    match agent
        .post(&denv.url)
        .set("Authorization", &format!("Bearer {}", denv.api_key))
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
    {
        Ok(resp) => resp.into_string().map_err(|e| format!("judge read: {e}")),
        Err(ureq::Error::Status(code, resp)) => {
            let text = resp.into_string().unwrap_or_default();
            Err(format!("judge http {code}: {text}"))
        }
        Err(e) => Err(format!("judge request: {e}")),
    }
}

/// Decision-adapter packages: folders holding a decision-adapter.json
/// manifest — the same package envelope the agent adapters will use,
/// with kind="decision". Built-ins ship in the repo under
/// adapters/decision/; user-installed packages live in the app data
/// dir under decision-adapters/ and win on id clashes. Returns the
/// raw manifest texts; the frontend parses and validates them.

#[tauri::command]
fn list_decision_adapters(app: AppHandle) -> Vec<String> {
    let mut out = Vec::new();
    for root in decision_manifest_roots(&app) {
        if let Ok(entries) = std::fs::read_dir(&root) {
            let mut dirs: Vec<_> = entries.flatten().collect();
            dirs.sort_by_key(|e| e.file_name());
            for entry in dirs {
                if let Ok(text) = std::fs::read_to_string(entry.path().join("decision-adapter.json")) {
                    out.push(text);
                }
            }
        }
    }
    out
}

/// Windows taskbar overlay: a red dot while anything awaits the user
/// (approvals, change proposals, policy cards). No-op elsewhere.
#[tauri::command]
fn set_taskbar_badge(app: AppHandle, active: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let win = app
            .get_webview_window("main")
            .or_else(|| app.webview_windows().values().next().cloned());
        if let Some(win) = win {
            if active {
                let img = tauri::image::Image::new(include_bytes!("../assets/badge-dot.rgba"), 32, 32);
                win.set_overlay_icon(Some(img)).map_err(|e| format!("overlay: {e}"))?;
            } else {
                win.set_overlay_icon(None).map_err(|e| format!("overlay: {e}"))?;
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, active);
    }
    Ok(())
}

/// Whether the owner can see this window. Windows can leave a minimized window
/// focused when nothing else takes the foreground, so focus alone is not enough.
pub(crate) fn in_front(win: &tauri::WebviewWindow) -> bool {
    win.is_focused().unwrap_or(false) && !win.is_minimized().unwrap_or(false)
}

/// Desktop notification plus a taskbar/dock attention request, only while the
/// window is in the background. Returns whether one was shown.
#[tauri::command]
fn notify_desktop(app: AppHandle, title: String, body: String) -> Result<bool, String> {
    use tauri_plugin_notification::NotificationExt;
    let win = app
        .get_webview_window("main")
        .or_else(|| app.webview_windows().values().next().cloned());
    if let Some(win) = &win {
        if in_front(win) {
            return Ok(false);
        }
        let _ = win.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    let clip = |text: &str, max: usize| text.chars().take(max).collect::<String>();
    app.notification()
        .builder()
        .title(clip(&title, 80))
        .body(clip(&body, 240))
        .show()
        .map_err(|e| format!("notification: {e}"))?;
    Ok(true)
}

include!("terminal.rs");

#[cfg(aurqis_mac_underlay)]
mod underlay_macos;
#[cfg(any(aurqis_win_underlay, test))]
#[path = "../underlay-windows/title.rs"]
mod windows_page_title;
#[cfg(aurqis_win_underlay)]
pub mod underlay_windows;
#[cfg(aurqis_win_underlay)]
mod browser_tools;
mod issue_trackers;
mod serve;
#[cfg(windows)]
mod dictation;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri_plugin_window_state::StateFlags;
    let mut context = tauri::generate_context!();
    serve::begin(&context.config().identifier);
    #[cfg(aurqis_mac_underlay)]
    underlay_macos::defer_main_window(&mut context);
    // On Linux the server has its own display. A window shown there is not
    // slowed down the way a hidden one is.
    if serve::active() && !cfg!(target_os = "linux") {
        for window in &mut context.config_mut().app.windows {
            window.visible = false;
            window.skip_taskbar = true;
        }
    }
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(right_tab_menu::menu).on_menu_event(right_tab_menu::handle);
    #[cfg(aurqis_win_underlay)]
    let builder = builder
        .append_invoke_initialization_script(
            ";if (window.top === window) window.__AURQIS_WINDOWS_UNDERLAY__ = true;",
        )
        .on_page_load(|view, load| {
            if view.label() == "main" && matches!(load.event(), tauri::webview::PageLoadEvent::Started) {
                let _ = view.run_on_main_thread(underlay_windows::main_page_started);
            }
        });
    // The server has no window position to keep, and restoring one shows the window.
    let builder = if serve::active() { builder } else { builder
        // Restores the main window's size, position and maximized
        // state across restarts (saved by the plugin on close).
        // Exclude DECORATIONS so persisted `.window-state.json` from
        // earlier borderless runs cannot call `set_decorations(false)`
        // and wipe out macOS native rounded corners / traffic lights.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all().difference(StateFlags::DECORATIONS))
                .build(),
        )
    };
    builder
        .plugin(tauri_plugin_notification::init())
        .manage(HostState::new())
        .manage(peer_host::PeerHostState::new())
        .manage(mcp_server::McpServerState::new())
        .manage(peer_client::PeerClientState::new())
        .manage(updater::UpdaterState::new())
        .setup(|app| {
            if let Ok(data_dir) = app.path().app_data_dir() {
                serve::setup(app.handle(), &data_dir);
            }
            if let Ok(dir) = app.path().resource_dir() {
                let _ = RESOURCE_DIR.set(dir);
            }
            #[cfg(target_os = "macos")]
            if serve::active() {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            #[cfg(aurqis_mac_underlay)]
            underlay_macos::create_main_window(app)?;
            #[cfg(desktop)]
            {
                let plugin_ok = match app.handle().plugin(tauri_plugin_updater::Builder::new().build()) {
                    Ok(()) => true,
                    Err(err) => {
                        eprintln!("[updater] failed to initialize tauri-plugin-updater: {err}");
                        false
                    }
                };
                updater::init_and_spawn(app.handle(), plugin_ok);
            }
            #[cfg(not(desktop))]
            {
                updater::init_unconfigured(app.handle());
            }
            let state = app.state::<HostState>();
            let peer_host_state = app.state::<peer_host::PeerHostState>();
            let peer_client_state = app.state::<peer_client::PeerClientState>();
            let peer_sink = peer_host::tauri_event_sink(app.handle().clone());
            if let Ok(data_dir) = app.path().app_data_dir() {
                let events_dir = data_dir.join("events");
                let _ = std::fs::create_dir_all(&events_dir);
                *state.log_dir.lock().unwrap() = events_dir;
                *state.sessions_path.lock().unwrap() = data_dir.join("sessions.json");
                state.load_sessions();
                *state.worktrees_path.lock().unwrap() = data_dir.join("worktrees.json");
                state.load_worktrees();
                *state.session_tools_path.lock().unwrap() = data_dir.join("session-tools.json");
                state.load_session_tools();
                let avatars = data_dir.join("avatars");
                let _ = std::fs::create_dir_all(&avatars);
                *state.avatars_dir.lock().unwrap() = avatars;
                let _ = CUSTOM_AGENTS_PATH.set(data_dir.join("agents.json"));
                let adapter_creds_path = data_dir.join("adapter-credentials.json");
                let decision_creds_path = data_dir.join("decision-credentials.json");
                let mobile_relay_secret_path = data_dir.join("mobile-relay-secret.json");
                let peer_host_clients_path = data_dir.join("peer-host-clients.json");
                let peer_client_tokens_path = data_dir.join("peer-client-tokens.json");
                let _ = secrets::tighten_secret_permissions(&adapter_creds_path);
                let _ = secrets::tighten_secret_permissions(&decision_creds_path);
                let _ = secrets::tighten_secret_permissions(&mobile_relay_secret_path);
                let _ = secrets::tighten_secret_permissions(&peer_host_clients_path);
                let _ = secrets::tighten_secret_permissions(&peer_client_tokens_path);
                let _ = secrets::remove_legacy_decision_env(&data_dir);
                let _ = ADAPTER_CREDENTIALS_PATH.set(adapter_creds_path);
                let _ = ADAPTER_SETTINGS_PATH.set(data_dir.join("adapter-settings.json"));
                let decision_creds_for_rpc = decision_creds_path.clone();
                let _ = DECISION_CREDENTIALS_PATH.set(decision_creds_path);
                let _ = MOBILE_RELAY_SECRET_PATH.set(mobile_relay_secret_path);
                let _ = AGENT_PACKAGES_DIR.set(data_dir.join("agent-adapters"));
                let app_for_decision_sync = app.handle().clone();
                peer_host_state.set_rpc_handler(
                    peer_rpc::PeerRpcBackend::new(
                        state.worktrees.clone(),
                        data_dir.join("attachments"),
                    )
                    .with_decision_sync(
                        decision_creds_for_rpc,
                        Some(std::sync::Arc::new(move |payload| {
                            let host_state = app_for_decision_sync.state::<HostState>();
                            host_state.shutdown_decision_adapters(&app_for_decision_sync);
                            let _ = app_for_decision_sync.emit("decision-creds-synced", payload);
                        })),
                    )
                    .handler(),
                );
                peer_host_state.init(
                    peer_host_clients_path,
                    default_project_root(),
                    Some(peer_sink.clone()),
                );
                peer_client_state.init(peer_client_tokens_path, Some(peer_sink));
                let mcp_state = app.state::<mcp_server::McpServerState>();
                if let Err(err) = mcp_state.init(app.handle().clone(), data_dir.clone()) {
                    eprintln!("[mcp] initialization failed: {err}");
                } else if mcp_state.is_enabled() {
                    mcp_state.start_in_background();
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(aurqis_win_underlay)]
            underlay_windows::windows_underlay,
            #[cfg(aurqis_win_underlay)]
            browser_tools::browser_pick_element,
            #[cfg(aurqis_win_underlay)]
            browser_tools::browser_cancel_pick,
            #[cfg(aurqis_win_underlay)]
            browser_tools::browser_capture,
            #[cfg(windows)]
            dictation::start_dictation,
            issue_trackers::tracker_state,
            issue_trackers::tracker_connect,
            issue_trackers::tracker_disconnect,
            issue_trackers::tracker_issues,
            list_adapters,
            adapter_credential_state,
            set_adapter_credentials,
            adapter_settings_state,
            adapter_restart_pending_state,
            set_adapter_plugins_enabled,
            set_adapter_disabled_plugins,
            set_adapter_cli_path,
            decision_cred_state,
            set_decision_creds,
            set_decision_adapter,
            sync_decision_to_peer,
            sync_decision_from_peer,
            mobile_relay_secret_get,
            mobile_relay_secret_ensure,
            list_custom_agents,
            add_custom_agent,
            find_commands,
            remove_custom_agent,
            adapter_describe,
            session_create,
            session_send,
            session_interrupt,
            session_cancel_wait,
            session_stop,
            session_resume,
            session_replay,
            session_app_view,
            session_events,
            approval_respond,
            session_info,
            tool_respond,
            host_tool_exec,
            host_tool_scope,
            session_dispose,
            term_spawn,
            term_write,
            term_resize,
            term_close,
            worktree_status,
            worktree_checkpoints,
            worktree_checkpoint_changes,
            worktree_restore,
            worktree_diff,
            worktree_merge,
            worktree_discard,
            worktree_test,
            worktree_audit,
            worktree_janitor_discard,
            agent_avatar,
            adapter_default_icon,
            default_project_root,
            store_attachment,
            store_attachment_bytes,
            inspect_local_attachment,
            attachment_data_url,
            attachment_phone_url,
            set_agent_avatar,
            clear_agent_avatar,
            agent_avatar_frame,
            set_agent_avatar_frame,
            git_status,
            git_diff,
            git_review::git_review_snapshot,
            git_review::git_review_patch,
            git_review::git_review_action,
            github::open_url,
            link_opener::open_mailto,
            link_opener::open_local_path,
            github::github_overview,
            github::git_sync,
            github::github_list_repos,
            github::github_clone_repo,
            github::github_create_pr,
            github::github_pr_failures,
            github::worktree_create_pr,
            project_files::project_file_list,
            project_files::project_file_read,
            project_files::project_file_changes,
            project_files::project_file_search,
            read_project_memory,
            write_project_memory,
            write_thread_transcript,
            read_thread_transcript,
            notify_log,
            set_taskbar_badge,
            notify_desktop,
            serve::serve_options,
            serve::serve_report,
            decision_judge,
            list_decision_adapters,
            open_folder,
            pick_folder,
            pick_file,
            peer_host::peer_tailnet_info,
            peer_host::peer_tailscale_serve_status,
            peer_host::peer_tailscale_serve_enable,
            peer_host::peer_tailscale_serve_disable,
            peer_host::peer_host_status,
            peer_host::peer_host_start,
            peer_host::peer_host_stop,
            peer_host::peer_host_set_auto_pair,
            peer_host::peer_host_pair_create,
            peer_host::peer_host_disconnect_device,
            peer_host::peer_host_revoke_device,
            peer_host::peer_host_push_summary,
            peer_host::peer_host_push_chat_messages,
            peer_host::peer_host_push_avatars,
            peer_host::peer_host_send_reply,
            peer_host::peer_host_notify_devices,
            peer_client::peer_parse_pair_input,
            peer_client::peer_discover_tailnet,
            peer_client::peer_client_pair,
            peer_client::peer_client_auto_pair,
            peer_client::peer_client_connect,
            peer_client::peer_client_disconnect,
            peer_client::peer_client_remove,
            peer_client::peer_client_send,
            peer_client::peer_client_rpc,
            peer_client::peer_client_status,
            peer_client::peer_client_cached_frames,
            mcp_server::mcp_server_status,
            mcp_server::mcp_server_set_enabled,
            mcp_server::mcp_server_regenerate_token,
            mcp_server::mcp_respond,
            mcp_server::mcp_set_bridge_ready,
            mcp_server::mcp_validate_project_dir,
            updater::updater_get_state,
            updater::updater_check,
            updater::updater_install_and_restart
        ])
        .build(context)
        .expect("failed to run AURQIS")
        .run(|app_handle, event| {
            #[cfg(aurqis_win_underlay)]
            underlay_windows::on_event(&event);
            #[cfg(aurqis_mac_underlay)]
            underlay_macos::on_event(app_handle, &event);
            if let tauri::RunEvent::Exit = event {
                let mcp_state = app_handle.state::<mcp_server::McpServerState>().inner().clone();
                let stopped = tauri::async_runtime::block_on(async {
                    tokio::time::timeout(std::time::Duration::from_secs(3), mcp_state.stop()).await
                });
                if stopped.is_err() {
                    mcp_state.force_stop_sync();
                }
            }
        });
}

