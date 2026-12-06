// MCP (Model Context Protocol) server for AURQIS.
//
// Lets an external MCP client (e.g. muse) inspect and operate this
// app: projects, threads, adapters, agents, posting and per-thread
// model settings. Transport is a minimal Streamable-HTTP endpoint
// (POST /mcp, JSON-RPC 2.0, stateless) implemented directly on tokio
// TCP — no extra crates. The listener binds the loopback address and,
// when Tailscale is up, the machine's tailnet IPv4 as well; every
// request needs the bearer token stored in mcp-server.json (0600).
//
// Tool execution is relayed to the frontend, which owns the UiState:
// the host emits an "mcp-request" event and the frontend answers via
// the mcp_respond command. Calls are audited into notify-log.jsonl.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};
use url::Url;

use crate::peer_protocol::{ct_eq, detect_tailnet_info, random_token_url_safe};
use crate::secrets::{tighten_secret_permissions, write_secret_file};

pub const DEFAULT_MCP_PORT: u16 = 18421;
const TOOL_TIMEOUT: Duration = Duration::from_secs(30);
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEADER_BYTES: usize = 16_384;
const MAX_BODY_BYTES: usize = 2_000_000;
const STOP_JOIN_TIMEOUT: Duration = Duration::from_secs(2);
const TAILNET_DETECT_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Serialize, Deserialize)]
struct McpConfigFile {
    enabled: bool,
    port: u16,
    token: String,
}

struct McpInner {
    app: Option<AppHandle>,
    data_dir: Option<PathBuf>,
    config_path: Option<PathBuf>,
    enabled: bool,
    port: u16,
    token: String,
    running: bool,
    bound: Vec<String>,
    allowed_ips: Vec<String>,
    last_error: Option<String>,
    bridge_ready: bool,
    shutdown: Option<watch::Sender<bool>>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    pending: HashMap<String, oneshot::Sender<Value>>,
    req_seq: u64,
}

impl McpInner {
    fn new() -> Self {
        McpInner {
            app: None,
            data_dir: None,
            config_path: None,
            enabled: false,
            port: DEFAULT_MCP_PORT,
            token: String::new(),
            running: false,
            bound: Vec::new(),
            allowed_ips: Vec::new(),
            last_error: None,
            bridge_ready: false,
            shutdown: None,
            tasks: Vec::new(),
            pending: HashMap::new(),
            req_seq: 0,
        }
    }
}

#[derive(Clone)]
pub struct McpServerState {
    inner: Arc<Mutex<McpInner>>,
    lifecycle: Arc<tokio::sync::Mutex<()>>,
}

impl McpServerState {
    pub fn new() -> Self {
        McpServerState {
            inner: Arc::new(Mutex::new(McpInner::new())),
            lifecycle: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn init(&self, app: AppHandle, data_dir: PathBuf) -> Result<(), String> {
        match load_or_create_config(&data_dir) {
            Ok((cfg, path)) => {
                let mut g = self.inner.lock().unwrap();
                g.app = Some(app);
                g.data_dir = Some(data_dir);
                g.config_path = Some(path);
                g.enabled = cfg.enabled;
                g.port = if cfg.port == 0 { DEFAULT_MCP_PORT } else { cfg.port };
                g.token = cfg.token;
                g.last_error = None;
                Ok(())
            }
            Err(err) => {
                let mut g = self.inner.lock().unwrap();
                g.app = Some(app);
                g.config_path = Some(data_dir.join("mcp-server.json"));
                g.data_dir = Some(data_dir);
                g.enabled = false;
                g.token.clear();
                g.last_error = Some(err.clone());
                Err(err)
            }
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.inner.lock().unwrap().enabled
    }

    pub fn set_bridge_ready(&self, ready: bool) {
        let mut g = self.inner.lock().unwrap();
        g.bridge_ready = ready;
    }

    pub fn start_in_background(&self) {
        let st = self.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(err) = st.start().await {
                eprintln!("[mcp] background startup failed: {err}");
            }
        });
    }

    pub fn status_value(&self) -> Value {
        let g = self.inner.lock().unwrap();
        json!({
            "enabled": g.enabled,
            "running": g.running,
            "port": g.port,
            "token": g.token,
            "addresses": g.bound,
            "lastError": g.last_error,
            "bridgeReady": g.bridge_ready,
        })
    }

    pub async fn set_enabled(&self, enabled: bool) -> Result<(), String> {
        let _life = self.lifecycle.lock().await;
        if enabled {
            self.start_locked().await?;
            let (path, cfg) = {
                let mut g = self.inner.lock().unwrap();
                g.enabled = true;
                g.last_error = None;
                (
                    g.config_path.clone(),
                    McpConfigFile {
                        enabled: true,
                        port: g.port,
                        token: g.token.clone(),
                    },
                )
            };
            if let Err(err) = save_config_blocking(path, cfg).await {
                self.stop_locked().await;
                let mut g = self.inner.lock().unwrap();
                g.enabled = false;
                g.last_error = Some(err.clone());
                return Err(err);
            }
            Ok(())
        } else {
            self.stop_locked().await;
            let (path, cfg) = {
                let mut g = self.inner.lock().unwrap();
                g.enabled = false;
                g.last_error = None;
                (
                    g.config_path.clone(),
                    McpConfigFile {
                        enabled: false,
                        port: g.port,
                        token: g.token.clone(),
                    },
                )
            };
            save_config_blocking(path, cfg).await
        }
    }

    pub async fn regenerate_token(&self) -> Result<(), String> {
        let _life = self.lifecycle.lock().await;
        let token = random_token_url_safe(32)?;
        let (path, cfg) = {
            let g = self.inner.lock().unwrap();
            (
                g.config_path.clone(),
                McpConfigFile {
                    enabled: g.enabled,
                    port: g.port,
                    token: token.clone(),
                },
            )
        };
        save_config_blocking(path, cfg).await?;
        let mut g = self.inner.lock().unwrap();
        g.token = token;
        g.last_error = None;
        Ok(())
    }

    pub async fn start(&self) -> Result<(), String> {
        let _life = self.lifecycle.lock().await;
        self.start_locked().await
    }

    async fn start_locked(&self) -> Result<(), String> {
        let (app, port, token_empty) = {
            let g = self.inner.lock().unwrap();
            if g.running {
                return Ok(());
            }
            (
                g.app
                    .clone()
                    .ok_or_else(|| "mcp server not initialized".to_string())?,
                g.port,
                g.token.trim().is_empty(),
            )
        };
        if token_empty {
            let err = "MCPサーバーのアクセストークンが未初期化です".to_string();
            let mut g = self.inner.lock().unwrap();
            g.last_error = Some(err.clone());
            return Err(err);
        }

        let tail_ip = tokio::time::timeout(
            TAILNET_DETECT_TIMEOUT,
            tokio::task::spawn_blocking(|| detect_tailnet_info().ipv4),
        )
        .await
        .ok()
        .and_then(|r| r.ok())
        .flatten();

        let mut ips: Vec<String> = vec!["127.0.0.1".to_string()];
        if let Some(ip) = tail_ip {
            if ip != "127.0.0.1" && !ips.contains(&ip) {
                ips.push(ip);
            }
        }

        // Bind every socket before spawning accept tasks so a bind failure never leaks tasks.
        let mut listeners: Vec<(String, String, TcpListener)> = Vec::new();
        for ip in &ips {
            let addr: SocketAddr = match format!("{ip}:{port}").parse() {
                Ok(a) => a,
                Err(_) => continue,
            };
            match TcpListener::bind(addr).await {
                Ok(listener) => {
                    listeners.push((ip.clone(), format!("http://{ip}:{port}"), listener));
                }
                Err(e) => {
                    if ip == "127.0.0.1" {
                        let err = format!("MCPサーバーの待ち受けに失敗しました: {e}");
                        let mut g = self.inner.lock().unwrap();
                        g.last_error = Some(err.clone());
                        return Err(err);
                    }
                    // Tailnet address unavailable (Tailscale down etc.):
                    // loopback alone is a valid degraded mode.
                }
            }
        }
        if listeners.is_empty() {
            let err = "MCPサーバーの待ち受けに失敗しました".to_string();
            let mut g = self.inner.lock().unwrap();
            g.last_error = Some(err.clone());
            return Err(err);
        }

        let (tx, _rx) = watch::channel(false);
        let mut bound: Vec<String> = Vec::with_capacity(listeners.len());
        let mut allowed_ips: Vec<String> = Vec::with_capacity(listeners.len());
        let mut tasks: Vec<tokio::task::JoinHandle<()>> = Vec::with_capacity(listeners.len());

        for (ip, url, listener) in listeners {
            bound.push(url);
            allowed_ips.push(ip);
            let st = self.clone();
            let app2 = app.clone();
            let rx = tx.subscribe();
            tasks.push(tokio::spawn(async move {
                accept_loop(listener, st, app2, rx).await;
            }));
        }

        let mut g = self.inner.lock().unwrap();
        g.running = true;
        g.bound = bound;
        g.allowed_ips = allowed_ips;
        g.last_error = None;
        g.shutdown = Some(tx);
        g.tasks = tasks;
        Ok(())
    }

    pub async fn stop(&self) {
        let _life = self.lifecycle.lock().await;
        self.stop_locked().await;
    }

    async fn stop_locked(&self) {
        let (shutdown, tasks, pending): (
            Option<watch::Sender<bool>>,
            Vec<tokio::task::JoinHandle<()>>,
            Vec<oneshot::Sender<Value>>,
        ) = {
            let mut g = self.inner.lock().unwrap();
            let shutdown = g.shutdown.take();
            let tasks = std::mem::take(&mut g.tasks);
            g.running = false;
            g.bound.clear();
            g.allowed_ips.clear();
            let pending = g.pending.drain().map(|(_, s)| s).collect();
            (shutdown, tasks, pending)
        };
        if let Some(tx) = shutdown {
            let _ = tx.send(true);
            drop(tx);
        }
        for s in pending {
            let _ = s.send(json!({ "error": "mcp server stopped" }));
        }
        for mut handle in tasks {
            if tokio::time::timeout(STOP_JOIN_TIMEOUT, &mut handle)
                .await
                .is_err()
            {
                handle.abort();
            }
        }
    }

    /// Emergency non-blocking fallback if app exit times out waiting on `stop()`.
    pub fn force_stop_sync(&self) {
        let (shutdown, tasks, pending) = {
            let mut g = self.inner.lock().unwrap();
            let shutdown = g.shutdown.take();
            let tasks = std::mem::take(&mut g.tasks);
            g.running = false;
            g.bound.clear();
            g.allowed_ips.clear();
            let pending: Vec<oneshot::Sender<Value>> = g.pending.drain().map(|(_, s)| s).collect();
            (shutdown, tasks, pending)
        };
        if let Some(tx) = shutdown {
            let _ = tx.send(true);
        }
        for handle in tasks {
            handle.abort();
        }
        for s in pending {
            let _ = s.send(json!({ "error": "mcp server stopped" }));
        }
    }

    pub fn respond(&self, id: &str, result: Option<Value>, error: Option<String>) {
        let sender = {
            let mut g = self.inner.lock().unwrap();
            g.pending.remove(id)
        };
        if let Some(sender) = sender {
            let payload = match error {
                Some(e) => json!({ "error": e }),
                None => json!({ "result": result.unwrap_or(Value::Null) }),
            };
            let _ = sender.send(payload);
        }
    }

    async fn audit(
        &self,
        peer_ip: &str,
        tool: &str,
        target: Option<Value>,
        outcome: &str,
        error: Option<&str>,
    ) {
        let dir = {
            let g = self.inner.lock().unwrap();
            g.data_dir.clone()
        };
        let Some(dir) = dir else {
            return;
        };
        let ev = build_audit_record(SystemTime::now(), peer_ip, tool, target, outcome, error);
        let line = ev.to_string();
        let _ = tokio::task::spawn_blocking(move || crate::append_notify_log_line(&dir, &line)).await;
    }
}

async fn save_config_blocking(path: Option<PathBuf>, cfg: McpConfigFile) -> Result<(), String> {
    let Some(path) = path else {
        return Err("mcp config path not initialized".to_string());
    };
    let text = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || write_secret_file(&path, text.as_bytes()))
        .await
        .map_err(|e| format!("save mcp config task error: {e}"))?
}

fn load_or_create_config(dir: &Path) -> Result<(McpConfigFile, PathBuf), String> {
    let path = dir.join("mcp-server.json");
    match std::fs::read_to_string(&path) {
        Ok(text) => {
            tighten_secret_permissions(&path)?;
            if let Ok(cfg) = serde_json::from_str::<McpConfigFile>(&text) {
                if !cfg.token.trim().is_empty() {
                    return Ok((cfg, path));
                }
            }
            let cfg = McpConfigFile {
                enabled: false,
                port: DEFAULT_MCP_PORT,
                token: random_token_url_safe(32)?,
            };
            let serialized = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
            write_secret_file(&path, serialized.as_bytes())?;
            Ok((cfg, path))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            let cfg = McpConfigFile {
                enabled: false,
                port: DEFAULT_MCP_PORT,
                token: random_token_url_safe(32)?,
            };
            let serialized = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
            write_secret_file(&path, serialized.as_bytes())?;
            Ok((cfg, path))
        }
        Err(e) => Err(format!("read mcp config {}: {e}", path.display())),
    }
}

async fn wait_for_shutdown(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow_and_update() {
        return;
    }
    loop {
        match rx.changed().await {
            Ok(()) if !*rx.borrow() => continue,
            // Both explicit `true` and `Err(RecvError)` (sender dropped) exit cleanly.
            _ => break,
        }
    }
}

async fn accept_loop(
    listener: TcpListener,
    state: McpServerState,
    app: AppHandle,
    mut rx: watch::Receiver<bool>,
) {
    if *rx.borrow_and_update() {
        return;
    }
    loop {
        tokio::select! {
            _ = wait_for_shutdown(&mut rx) => {
                break;
            }
            acc = listener.accept() => {
                match acc {
                    Ok((stream, peer_addr)) => {
                        let st = state.clone();
                        let a = app.clone();
                        tokio::spawn(async move {
                            let _ = handle_conn(stream, peer_addr, st, a).await;
                        });
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedHttpHead {
    method: String,
    path: String,
    host: Option<String>,
    origin: Option<String>,
    authorization: Option<String>,
    content_length: usize,
    has_content_length: bool,
    has_transfer_encoding: bool,
    transfer_encoding_unsupported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HttpErrorResp {
    status: u16,
    message: String,
}

impl HttpErrorResp {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn json_body(&self) -> String {
        json!({ "error": self.message }).to_string()
    }
}

fn parse_http_head(raw_head: &[u8]) -> Result<ParsedHttpHead, HttpErrorResp> {
    let head_str = std::str::from_utf8(raw_head)
        .map_err(|_| HttpErrorResp::new(400, "invalid UTF-8 in HTTP headers"))?;
    let trimmed = head_str
        .strip_suffix("\r\n\r\n")
        .or_else(|| head_str.strip_suffix("\n\n"))
        .unwrap_or(head_str);
    let mut lines = trimmed.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| HttpErrorResp::new(400, "missing request line"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HttpErrorResp::new(400, "malformed request line"))?
        .to_string();
    let path = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HttpErrorResp::new(400, "malformed request line"))?
        .to_string();
    let version = parts
        .next()
        .filter(|s| s.starts_with("HTTP/1."))
        .ok_or_else(|| HttpErrorResp::new(400, "unsupported HTTP version"))?;
    let _ = version;
    if parts.next().is_some() {
        return Err(HttpErrorResp::new(400, "malformed request line"));
    }

    let mut host: Option<String> = None;
    let mut origin: Option<String> = None;
    let mut authorization: Option<String> = None;
    let mut content_length: usize = 0;
    let mut has_content_length = false;
    let mut has_transfer_encoding = false;
    let mut transfer_encoding_unsupported = false;

    for ln in lines {
        if ln.is_empty() {
            continue;
        }
        if ln.starts_with(' ') || ln.starts_with('\t') {
            return Err(HttpErrorResp::new(400, "obsolete line folding is not allowed"));
        }
        let Some((raw_key, raw_val)) = ln.split_once(':') else {
            return Err(HttpErrorResp::new(400, "malformed header line"));
        };
        if raw_key.is_empty() || raw_key.bytes().any(|b| b.is_ascii_whitespace()) {
            return Err(HttpErrorResp::new(400, "malformed header name"));
        }
        let key = raw_key.to_ascii_lowercase();
        let val = raw_val.trim();
        match key.as_str() {
            "host" => {
                if host.is_some() {
                    return Err(HttpErrorResp::new(400, "duplicate Host header"));
                }
                host = Some(val.to_string());
            }
            "origin" => {
                if origin.is_some() {
                    return Err(HttpErrorResp::new(400, "duplicate Origin header"));
                }
                origin = Some(val.to_string());
            }
            "authorization" => {
                if authorization.is_some() {
                    return Err(HttpErrorResp::new(400, "duplicate Authorization header"));
                }
                authorization = Some(val.to_string());
            }
            "transfer-encoding" => {
                has_transfer_encoding = true;
                if !val.eq_ignore_ascii_case("identity") {
                    transfer_encoding_unsupported = true;
                }
            }
            "content-length" => {
                if has_content_length {
                    return Err(HttpErrorResp::new(400, "duplicate Content-Length header"));
                }
                has_content_length = true;
                if val.is_empty() || !val.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(HttpErrorResp::new(400, "invalid Content-Length"));
                }
                content_length = val.parse::<usize>().unwrap_or(usize::MAX);
            }
            _ => {}
        }
    }

    if has_transfer_encoding && has_content_length {
        return Err(HttpErrorResp::new(
            400,
            "conflicting Transfer-Encoding and Content-Length headers",
        ));
    }
    if transfer_encoding_unsupported {
        return Err(HttpErrorResp::new(
            501,
            "Transfer-Encoding is not supported",
        ));
    }

    Ok(ParsedHttpHead {
        method,
        path,
        host,
        origin,
        authorization,
        content_length,
        has_content_length,
        has_transfer_encoding,
        transfer_encoding_unsupported,
    })
}

fn validate_host_header(
    host: Option<&str>,
    expected_port: u16,
    allowed_ips: &[String],
) -> Result<String, HttpErrorResp> {
    let raw = host
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HttpErrorResp::new(400, "missing Host header"))?;
    if raw
        .bytes()
        .any(|b| b.is_ascii_whitespace() || b == b'/' || b == b'@' || b == b'\\')
    {
        return Err(HttpErrorResp::new(403, "forbidden Host header"));
    }

    let (host_part, port_str) = if let Some(rest) = raw.strip_prefix('[') {
        let Some((addr, after)) = rest.split_once(']') else {
            return Err(HttpErrorResp::new(403, "invalid Host header"));
        };
        let port_str = after
            .strip_prefix(':')
            .ok_or_else(|| HttpErrorResp::new(403, "Host port mismatch"))?;
        (format!("[{addr}]"), port_str)
    } else {
        let (h, p) = raw
            .split_once(':')
            .ok_or_else(|| HttpErrorResp::new(403, "Host port mismatch"))?;
        (h.to_string(), p)
    };

    if port_str.is_empty()
        || !port_str.bytes().all(|b| b.is_ascii_digit())
        || port_str.parse::<u16>() != Ok(expected_port)
    {
        return Err(HttpErrorResp::new(403, "Host port mismatch"));
    }

    let host_lower = host_part.to_ascii_lowercase();
    let allowed = matches!(host_lower.as_str(), "127.0.0.1" | "localhost" | "[::1]")
        || allowed_ips.iter().any(|ip| ip.eq_ignore_ascii_case(&host_lower));
    if !allowed {
        return Err(HttpErrorResp::new(403, "forbidden Host"));
    }
    Ok(host_lower)
}

fn validate_origin_header(
    origin: Option<&str>,
    validated_host: &str,
    expected_port: u16,
    allowed_ips: &[String],
) -> Result<(), HttpErrorResp> {
    let Some(raw) = origin else {
        return Ok(());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
        return Err(HttpErrorResp::new(403, "forbidden Origin"));
    }
    let parsed = Url::parse(trimmed).map_err(|_| HttpErrorResp::new(403, "invalid Origin"))?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (!parsed.path().is_empty() && parsed.path() != "/")
    {
        return Err(HttpErrorResp::new(403, "forbidden Origin"));
    }
    let scheme = parsed.scheme();
    let Some(ohost) = parsed.host_str() else {
        return Err(HttpErrorResp::new(403, "forbidden Origin"));
    };
    let ohost_lower = ohost.to_ascii_lowercase();

    if scheme == "tauri" {
        if ohost_lower == "localhost" && parsed.port().is_none() {
            return Ok(());
        }
        return Err(HttpErrorResp::new(403, "forbidden Origin"));
    }
    if scheme != "http" && scheme != "https" {
        return Err(HttpErrorResp::new(403, "forbidden Origin"));
    }

    if matches!(
        ohost_lower.as_str(),
        "localhost" | "127.0.0.1" | "[::1]" | "tauri.localhost"
    ) {
        return Ok(());
    }

    let same_host = ohost_lower == validated_host
        || allowed_ips.iter().any(|ip| ip.eq_ignore_ascii_case(&ohost_lower));
    if same_host && parsed.port_or_known_default() == Some(expected_port) {
        return Ok(());
    }

    Err(HttpErrorResp::new(403, "forbidden Origin"))
}

fn is_authorized(auth_header: Option<&str>, expected_token: &str) -> bool {
    if expected_token.is_empty() {
        return false;
    }
    let Some(header) = auth_header else {
        return false;
    };
    let Some((scheme, creds)) = header.split_once(' ') else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("Bearer") {
        return false;
    }
    ct_eq(creds, expected_token)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RouteTarget {
    Health,
    Mcp,
}

fn evaluate_pre_body_guards(
    head: &ParsedHttpHead,
    expected_port: u16,
    allowed_ips: &[String],
    expected_token: &str,
) -> Result<RouteTarget, HttpErrorResp> {
    let validated_host =
        validate_host_header(head.host.as_deref(), expected_port, allowed_ips)?;
    validate_origin_header(
        head.origin.as_deref(),
        &validated_host,
        expected_port,
        allowed_ips,
    )?;

    let route = match head.path.as_str() {
        "/health" => RouteTarget::Health,
        "/mcp" => RouteTarget::Mcp,
        _ => return Err(HttpErrorResp::new(404, "not found")),
    };

    if !is_authorized(head.authorization.as_deref(), expected_token) {
        return Err(HttpErrorResp::new(401, "unauthorized"));
    }

    match route {
        RouteTarget::Health => {
            if head.method != "GET" {
                return Err(HttpErrorResp::new(405, "method not allowed"));
            }
        }
        RouteTarget::Mcp => {
            if head.method != "POST" {
                return Err(HttpErrorResp::new(405, "method not allowed"));
            }
        }
    }

    if head.content_length > MAX_BODY_BYTES {
        return Err(HttpErrorResp::new(413, "payload too large"));
    }

    Ok(route)
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    body: &str,
) -> Result<(), String> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        _ => "OK",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .write_all(head.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stream
        .write_all(body.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stream.flush().await.map_err(|e| e.to_string())?;
    Ok(())
}

async fn handle_conn(
    mut stream: TcpStream,
    peer_addr: SocketAddr,
    state: McpServerState,
    app: AppHandle,
) -> Result<(), String> {
    // 1. Read bounded HTTP headers before any body reads.
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    let head_end: usize;
    loop {
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            let end = pos + 4;
            if end > MAX_HEADER_BYTES {
                return write_response(
                    &mut stream,
                    431,
                    &HttpErrorResp::new(431, "request headers too large").json_body(),
                )
                .await;
            }
            head_end = end;
            break;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return write_response(
                &mut stream,
                431,
                &HttpErrorResp::new(431, "request headers too large").json_body(),
            )
            .await;
        }
        let n = match tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk)).await {
            Ok(Ok(n)) => n,
            Ok(Err(e)) => return Err(e.to_string()),
            Err(_) => {
                if !buf.is_empty() {
                    let _ = write_response(
                        &mut stream,
                        408,
                        &HttpErrorResp::new(408, "request timeout").json_body(),
                    )
                    .await;
                }
                return Ok(());
            }
        };
        if n == 0 {
            if !buf.is_empty() {
                let _ = write_response(
                    &mut stream,
                    400,
                    &HttpErrorResp::new(400, "incomplete HTTP headers").json_body(),
                )
                .await;
            }
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
    }

    let head = match parse_http_head(&buf[..head_end]) {
        Ok(h) => h,
        Err(err) => return write_response(&mut stream, err.status, &err.json_body()).await,
    };

    // 2. Validate Host, Origin, path, Bearer token, method, and max Content-Length BEFORE reading body.
    let (expected_port, allowed_ips, token) = {
        let g = state.inner.lock().unwrap();
        (g.port, g.allowed_ips.clone(), g.token.clone())
    };
    let route = match evaluate_pre_body_guards(&head, expected_port, &allowed_ips, &token) {
        Ok(r) => r,
        Err(err) => return write_response(&mut stream, err.status, &err.json_body()).await,
    };

    if route == RouteTarget::Health {
        return write_response(&mut stream, 200, &json!({ "ok": true }).to_string()).await;
    }

    // 3. Read bounded body strictly up to `head.content_length`.
    let mut body: Vec<u8> = buf[head_end..].to_vec();
    if body.len() > head.content_length {
        body.truncate(head.content_length);
    }
    while body.len() < head.content_length {
        let n = match tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk)).await {
            Ok(Ok(n)) => n,
            Ok(Err(e)) => return Err(e.to_string()),
            Err(_) => {
                return write_response(
                    &mut stream,
                    408,
                    &HttpErrorResp::new(408, "request body timeout").json_body(),
                )
                .await;
            }
        };
        if n == 0 {
            return write_response(
                &mut stream,
                400,
                &HttpErrorResp::new(400, "unexpected EOF while reading body").json_body(),
            )
            .await;
        }
        let remaining = head.content_length - body.len();
        let take = n.min(remaining);
        body.extend_from_slice(&chunk[..take]);
    }

    // 4. Parse & validate JSON-RPC 2.0 request.
    match classify_jsonrpc_request(&body) {
        JsonRpcAction::Notification202 => write_response(&mut stream, 202, "").await,
        JsonRpcAction::ImmediateResponse(resp) => {
            write_response(&mut stream, 200, &resp.to_string()).await
        }
        JsonRpcAction::CallTool { id, name, args } => {
            let peer_ip = peer_addr.ip().to_string();
            let result = match call_tool(&state, &app, &peer_ip, &name, args).await {
                Ok(v) => v,
                Err(e) => json!({
                    "content": [{ "type": "text", "text": e }],
                    "isError": true
                }),
            };
            let resp = json!({ "jsonrpc": "2.0", "id": id, "result": result });
            write_response(&mut stream, 200, &resp.to_string()).await
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum JsonRpcAction {
    Notification202,
    ImmediateResponse(Value),
    CallTool { id: Value, name: String, args: Value },
}

fn jsonrpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() }
    })
}

fn classify_jsonrpc_request(body: &[u8]) -> JsonRpcAction {
    let req: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => {
            return JsonRpcAction::ImmediateResponse(jsonrpc_error(
                Value::Null,
                -32700,
                format!("parse error: {e}"),
            ));
        }
    };
    let Value::Object(obj) = req else {
        return JsonRpcAction::ImmediateResponse(jsonrpc_error(
            Value::Null,
            -32600,
            "invalid request: expected JSON-RPC request object",
        ));
    };

    let (id_opt, err_id) = match obj.get("id") {
        None => (None, Value::Null),
        Some(v @ (Value::String(_) | Value::Number(_))) => (Some(v.clone()), v.clone()),
        Some(_) => {
            return JsonRpcAction::ImmediateResponse(jsonrpc_error(
                Value::Null,
                -32600,
                "invalid request: id must be a string or number",
            ));
        }
    };

    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return JsonRpcAction::ImmediateResponse(jsonrpc_error(
            err_id,
            -32600,
            "invalid request: jsonrpc must be \"2.0\"",
        ));
    }

    let Some(rpc_method) = obj
        .get("method")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return JsonRpcAction::ImmediateResponse(jsonrpc_error(
            err_id,
            -32600,
            "invalid request: method must be a non-empty string",
        ));
    };

    let Some(id) = id_opt else {
        return JsonRpcAction::Notification202;
    };

    match rpc_method {
        "initialize" => JsonRpcAction::ImmediateResponse(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "aurqis-mcp", "version": env!("CARGO_PKG_VERSION") }
            }
        })),
        "ping" => JsonRpcAction::ImmediateResponse(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        })),
        "tools/list" => JsonRpcAction::ImmediateResponse(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": tool_definitions() }
        })),
        "tools/call" => {
            let Some(Value::Object(params_obj)) = obj.get("params") else {
                return JsonRpcAction::ImmediateResponse(jsonrpc_error(
                    id,
                    -32602,
                    "invalid params: params must be an object",
                ));
            };
            let Some(name) = params_obj
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return JsonRpcAction::ImmediateResponse(jsonrpc_error(
                    id,
                    -32602,
                    "invalid params: name must be a non-empty string",
                ));
            };
            let args = match params_obj.get("arguments") {
                None => json!({}),
                Some(v @ Value::Object(_)) => v.clone(),
                Some(_) => {
                    return JsonRpcAction::ImmediateResponse(jsonrpc_error(
                        id,
                        -32602,
                        "invalid params: arguments must be an object",
                    ));
                }
            };
            JsonRpcAction::CallTool {
                id,
                name: name.to_string(),
                args,
            }
        }
        _ => JsonRpcAction::ImmediateResponse(jsonrpc_error(
            id,
            -32601,
            format!("method not found: {rpc_method}"),
        )),
    }
}

fn format_iso8601_utc(ts: SystemTime) -> String {
    let dur = ts.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (total_secs / 86_400) as i64;
    let rem = total_secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil-from-days algorithm (UTC).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn extract_audit_target(args: &Value) -> Option<Value> {
    let obj = args.as_object()?;
    let mut map = serde_json::Map::new();
    for key in ["chatId", "projectId", "folder", "agentId"] {
        if let Some(s) = obj
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            map.insert(key.to_string(), Value::String(s.to_string()));
        }
    }
    if map.is_empty() {
        None
    } else {
        Some(Value::Object(map))
    }
}

fn build_audit_record(
    ts: SystemTime,
    peer_ip: &str,
    tool: &str,
    target: Option<Value>,
    outcome: &str,
    error: Option<&str>,
) -> Value {
    let mut ev = json!({
        "ts": format_iso8601_utc(ts),
        "src": "mcp",
        "ev": "mcp.call",
        "peer": peer_ip,
        "tool": tool,
        "outcome": outcome,
    });
    if let Some(t) = target {
        ev["target"] = t;
    }
    if let Some(err) = error {
        ev["error"] = json!(err);
    }
    ev
}

async fn call_tool(
    state: &McpServerState,
    app: &AppHandle,
    peer_ip: &str,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    let target = extract_audit_target(&args);
    let maybe_req: Option<(String, oneshot::Receiver<Value>)> = {
        let mut g = state.inner.lock().unwrap();
        if !g.bridge_ready || app.webview_windows().is_empty() {
            None
        } else {
            g.req_seq += 1;
            let id = format!("mcp-{}", g.req_seq);
            let (tx, rx) = oneshot::channel();
            g.pending.insert(id.clone(), tx);
            Some((id, rx))
        }
    };
    let Some((id, rx)) = maybe_req else {
        let msg = "the app UI window is not ready or has closed (MCP bridge unavailable)".to_string();
        state.audit(peer_ip, name, target, "error", Some(&msg)).await;
        return Err(msg);
    };
    if let Err(e) = app.emit("mcp-request", json!({ "id": id, "tool": name, "args": args })) {
        {
            let mut g = state.inner.lock().unwrap();
            g.pending.remove(&id);
        }
        let msg = format!("failed to reach the app UI: {e}");
        state.audit(peer_ip, name, target, "error", Some(&msg)).await;
        return Err(msg);
    }
    match tokio::time::timeout(TOOL_TIMEOUT, rx).await {
        Ok(Ok(v)) => {
            if let Some(err) = v.get("error").and_then(Value::as_str) {
                state.audit(peer_ip, name, target, "error", Some(err)).await;
                Err(err.to_string())
            } else {
                state.audit(peer_ip, name, target, "ok", None).await;
                let r = v.get("result").cloned().unwrap_or(Value::Null);
                let text = serde_json::to_string_pretty(&r).unwrap_or_else(|_| "null".to_string());
                Ok(json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": false
                }))
            }
        }
        Ok(Err(_)) => {
            let msg = "the app UI bridge closed unexpectedly".to_string();
            state.audit(peer_ip, name, target, "error", Some(&msg)).await;
            Err(msg)
        }
        Err(_) => {
            {
                let mut g = state.inner.lock().unwrap();
                g.pending.remove(&id);
            }
            let msg = "tool call timed out (30s) — is the app window open?".to_string();
            state.audit(peer_ip, name, target, "timeout", Some(&msg)).await;
            Err(msg)
        }
    }
}

fn tool_definitions() -> Value {
    let obj = |props: Value, required: Value| {
        json!({
            "type": "object",
            "properties": props,
            "required": required
        })
    };
    json!([
        {
            "name": "open_app_view",
            "description": "Open an interactive right-pane tab for a resolved MCP App HTML resource. Pass the resource from resources/read and optionally its tool result.",
            "inputSchema": obj(json!({
                "title": {"type":"string"},
                "resource": {"type":"object","required":["uri","mimeType"],"anyOf":[{"required":["text"]},{"required":["blob"]}],"properties":{
                    "uri":{"type":"string","pattern":"^ui://"},
                    "mimeType":{"type":"string","description":"text/html;profile=mcp-app"},
                    "text":{"type":"string","maxLength":512000}, "blob":{"type":"string","maxLength":682668},
                    "_meta":{"type":"object"}
                }},
                "toolInput": {"type":"object"}, "toolResult": {"type":"object"}
            }), json!(["resource"]))
        },
        {
            "name": "list_projects",
            "description": "List the projects registered in AURQIS (id, name, folder, archived).",
            "inputSchema": obj(json!({}), json!([]))
        },
        {
            "name": "create_project",
            "description": "Register a project folder in AURQIS. The folder is not created on disk; register an existing folder path.",
            "inputSchema": obj(
                json!({
                    "folder": { "type": "string", "description": "Absolute path of the project folder" },
                    "name": { "type": "string", "description": "Display name (defaults to the folder name)" }
                }),
                json!(["folder"])
            )
        },
        {
            "name": "list_threads",
            "description": "List chat threads (shared threads and DMs), optionally filtered by project.",
            "inputSchema": obj(
                json!({ "projectId": { "type": "string" } }),
                json!([])
            )
        },
        {
            "name": "create_thread",
            "description": "Create a new thread. Give participants (agent ids) for a shared thread, or dmAgent for a 1:1 DM. Does not switch the user's current view.",
            "inputSchema": obj(
                json!({
                    "projectId": { "type": "string" },
                    "participants": { "type": "array", "items": { "type": "string" } },
                    "dmAgent": { "type": "string" },
                    "title": { "type": "string" }
                }),
                json!([])
            )
        },
        {
            "name": "read_thread",
            "description": "Read the most recent messages of a thread (user posts, agent replies, system lines).",
            "inputSchema": obj(
                json!({
                    "chatId": { "type": "string" },
                    "limit": { "type": "number", "description": "Max messages, default 50, cap 200" }
                }),
                json!(["chatId"])
            )
        },
        {
            "name": "list_adapters",
            "description": "List the connected adapters with their capabilities, models and the agents that run on each.",
            "inputSchema": obj(json!({}), json!([]))
        },
        {
            "name": "list_agents",
            "description": "List the agents (built-in agents and added instances) with their adapter, display name and OFF state.",
            "inputSchema": obj(json!({}), json!([]))
        },
        {
            "name": "post_message",
            "description": "Post a message to a thread as the user. In a shared thread it notifies the participants (mentions in the text narrow the targets); in a DM it delivers to that agent. Busy agents receive it when their turn ends.",
            "inputSchema": obj(
                json!({
                    "chatId": { "type": "string" },
                    "text": { "type": "string" }
                }),
                json!(["chatId", "text"])
            )
        },
        {
            "name": "get_thread_settings",
            "description": "Read a thread's model/effort/role settings, including per-agent overrides.",
            "inputSchema": obj(
                json!({ "chatId": { "type": "string" } }),
                json!(["chatId"])
            )
        },
        {
            "name": "set_thread_model",
            "description": "Set the model and/or effort for a thread. With agentId, sets that agent's per-thread override (applied from its next turn); without agentId, applies the setting to the thread's DM or participating agent(s) that support it.",
            "inputSchema": obj(
                json!({
                    "chatId": { "type": "string" },
                    "agentId": { "type": "string" },
                    "model": { "type": "string" },
                    "effort": { "type": "string" }
                }),
                json!(["chatId"])
            )
        },
        {
            "name": "list_pending_approvals",
            "description": "List approval requests waiting for the user's decision across all threads (command approvals, change reviews, policy plans). Read-only: deciding stays in the app.",
            "inputSchema": obj(json!({}), json!([]))
        },
        {
            "name": "stop_session",
            "description": "Stop agent sessions in a thread to recover from a stuck turn (e.g. a turn-end that never arrived). With agentId, stops only that agent's session; without, stops all sessions in the thread. Queued messages for the agent stay queued.",
            "inputSchema": obj(
                json!({
                    "chatId": { "type": "string" },
                    "agentId": { "type": "string" }
                }),
                json!(["chatId"])
            )
        }
    ])
}

#[tauri::command]
pub fn mcp_server_status(state: State<'_, McpServerState>) -> Value {
    state.status_value()
}

#[tauri::command]
pub async fn mcp_server_set_enabled(
    state: State<'_, McpServerState>,
    enabled: bool,
) -> Result<Value, String> {
    state.set_enabled(enabled).await?;
    Ok(state.status_value())
}

#[tauri::command]
pub async fn mcp_server_regenerate_token(state: State<'_, McpServerState>) -> Result<Value, String> {
    state.regenerate_token().await?;
    Ok(state.status_value())
}

#[tauri::command]
pub fn mcp_respond(
    state: State<'_, McpServerState>,
    id: String,
    result: Option<Value>,
    error: Option<String>,
) {
    state.respond(&id, result, error);
}

#[tauri::command]
pub fn mcp_set_bridge_ready(state: State<'_, McpServerState>, ready: bool) {
    state.set_bridge_ready(ready);
}

#[tauri::command]
pub fn mcp_validate_project_dir(folder: String) -> Result<String, String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        return Err("folder is required".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(format!("folder must be an absolute path: {trimmed}"));
    }
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("folder does not exist or cannot be accessed ({trimmed}): {e}"))?;
    if !meta.is_dir() {
        return Err(format!("folder is not a directory: {trimmed}"));
    }
    Ok(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(label: &str) -> PathBuf {
        let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "aurqis2-mcp-test-{label}-{}-{n}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn http_head_parsing_handles_valid_and_malformed_framing() {
        let ok_req = b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:18421\r\nAuthorization: Bearer secret123\r\nContent-Length: 42\r\n\r\n";
        let parsed = parse_http_head(ok_req).unwrap();
        assert_eq!(parsed.method, "POST");
        assert_eq!(parsed.path, "/mcp");
        assert_eq!(parsed.host.as_deref(), Some("127.0.0.1:18421"));
        assert_eq!(parsed.authorization.as_deref(), Some("Bearer secret123"));
        assert_eq!(parsed.content_length, 42);

        // Reject Transfer-Encoding: chunked with 501 (never silently treat as 0 body)
        let chunked = b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:18421\r\nTransfer-Encoding: chunked\r\n\r\n";
        let err = parse_http_head(chunked).unwrap_err();
        assert_eq!(err.status, 501);

        // Reject conflicting Transfer-Encoding + Content-Length with 400
        let conflict = b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:18421\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n";
        assert_eq!(parse_http_head(conflict).unwrap_err().status, 400);

        // Reject negative / non-numeric / duplicate Content-Length with 400
        for bad_cl in [
            "Content-Length: -5",
            "Content-Length: +10",
            "Content-Length: abc",
            "Content-Length: ",
            "Content-Length: 5\r\nContent-Length: 5",
        ] {
            let raw = format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:18421\r\n{bad_cl}\r\n\r\n");
            assert_eq!(
                parse_http_head(raw.as_bytes()).unwrap_err().status,
                400,
                "expected 400 for {bad_cl}"
            );
        }

        // Huge all-digit Content-Length overflows safely to > MAX_BODY_BYTES -> 413 after guards
        let huge = b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:18421\r\nAuthorization: Bearer tok\r\nContent-Length: 999999999999999999999999\r\n\r\n";
        let parsed_huge = parse_http_head(huge).unwrap();
        assert!(parsed_huge.content_length > MAX_BODY_BYTES);
    }

    #[test]
    fn host_origin_auth_and_pre_body_guards_work() {
        let allowed = vec!["127.0.0.1".to_string(), "100.64.0.9".to_string()];
        let token = "super-secret-token";

        // Valid hosts
        assert!(validate_host_header(Some("127.0.0.1:18421"), 18421, &allowed).is_ok());
        assert!(validate_host_header(Some("localhost:18421"), 18421, &allowed).is_ok());
        assert!(validate_host_header(Some("[::1]:18421"), 18421, &allowed).is_ok());
        assert!(validate_host_header(Some("100.64.0.9:18421"), 18421, &allowed).is_ok());

        // Disallowed / missing / wrong-port hosts
        assert_eq!(validate_host_header(None, 18421, &allowed).unwrap_err().status, 400);
        assert_eq!(
            validate_host_header(Some("evil.com:18421"), 18421, &allowed)
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(
            validate_host_header(Some("localhost:9999"), 18421, &allowed)
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(
            validate_host_header(Some("localhost"), 18421, &allowed)
                .unwrap_err()
                .status,
            403
        );

        // Origin checks
        assert!(validate_origin_header(None, "127.0.0.1", 18421, &allowed).is_ok());
        assert!(validate_origin_header(Some("http://localhost:1420"), "127.0.0.1", 18421, &allowed).is_ok());
        assert!(validate_origin_header(Some("tauri://localhost"), "127.0.0.1", 18421, &allowed).is_ok());
        assert!(validate_origin_header(Some("https://tauri.localhost"), "127.0.0.1", 18421, &allowed).is_ok());
        assert!(validate_origin_header(Some("http://100.64.0.9:18421"), "100.64.0.9", 18421, &allowed).is_ok());

        for bad_origin in [
            "null",
            "",
            "https://evil.com",
            "http://localhost.evil.com:18421",
            "http://100.64.0.9:9999",
            "file:///etc/passwd",
        ] {
            assert_eq!(
                validate_origin_header(Some(bad_origin), "100.64.0.9", 18421, &allowed)
                    .unwrap_err()
                    .status,
                403,
                "expected 403 for origin {bad_origin}"
            );
        }

        // Pre-body guard order: unauthenticated oversized body gets 401 (never 413 or reading body)
        let unauth_big = parse_http_head(
            b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:18421\r\nContent-Length: 50000000\r\n\r\n",
        )
        .unwrap();
        assert_eq!(
            evaluate_pre_body_guards(&unauth_big, 18421, &allowed, token)
                .unwrap_err()
                .status,
            401
        );

        // Authenticated oversized body gets 413 before reading body
        let auth_big = parse_http_head(
            format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:18421\r\nAuthorization: Bearer {token}\r\nContent-Length: 2000001\r\n\r\n"
            )
            .as_bytes(),
        )
        .unwrap();
        assert_eq!(
            evaluate_pre_body_guards(&auth_big, 18421, &allowed, token)
                .unwrap_err()
                .status,
            413
        );

        // /health now requires auth as well and rejects unauthenticated requests with 401
        let unauth_health =
            parse_http_head(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1:18421\r\n\r\n").unwrap();
        assert_eq!(
            evaluate_pre_body_guards(&unauth_health, 18421, &allowed, token)
                .unwrap_err()
                .status,
            401
        );
        let auth_health = parse_http_head(
            format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:18421\r\nAuthorization: Bearer {token}\r\n\r\n")
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(
            evaluate_pre_body_guards(&auth_health, 18421, &allowed, token).unwrap(),
            RouteTarget::Health
        );

        // Empty expected token never authenticates
        assert!(!is_authorized(Some("Bearer "), ""));
        assert!(is_authorized(Some("bearer super-secret-token"), token));
        assert!(!is_authorized(Some("Bearer wrong"), token));
    }

    #[test]
    fn jsonrpc_compliance_handles_notifications_null_id_batches_and_params() {
        // Notification (id omitted) -> 202
        assert_eq!(
            classify_jsonrpc_request(br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#),
            JsonRpcAction::Notification202
        );

        // "id": null -> -32600 Invalid Request (never 202!)
        match classify_jsonrpc_request(br#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#) {
            JsonRpcAction::ImmediateResponse(v) => {
                assert_eq!(v["error"]["code"], -32600);
                assert_eq!(v["id"], Value::Null);
            }
            other => panic!("expected ImmediateResponse(-32600), got {other:?}"),
        }

        // Batch array -> -32600 Invalid Request (never 202!)
        match classify_jsonrpc_request(br#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#) {
            JsonRpcAction::ImmediateResponse(v) => {
                assert_eq!(v["error"]["code"], -32600);
            }
            other => panic!("expected ImmediateResponse(-32600), got {other:?}"),
        }

        // Missing/wrong jsonrpc -> -32600
        match classify_jsonrpc_request(br#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#) {
            JsonRpcAction::ImmediateResponse(v) => {
                assert_eq!(v["id"], 1);
                assert_eq!(v["error"]["code"], -32600);
            }
            other => panic!("expected -32600, got {other:?}"),
        }

        // Empty method -> -32600
        match classify_jsonrpc_request(br#"{"jsonrpc":"2.0","id":2,"method":"   "}"#) {
            JsonRpcAction::ImmediateResponse(v) => {
                assert_eq!(v["id"], 2);
                assert_eq!(v["error"]["code"], -32600);
            }
            other => panic!("expected -32600, got {other:?}"),
        }

        // tools/call invalid params -> -32602
        for bad_call in [
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call"}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":""}}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ping","arguments":[]}}"#,
        ] {
            match classify_jsonrpc_request(bad_call.as_bytes()) {
                JsonRpcAction::ImmediateResponse(v) => {
                    assert_eq!(v["id"], 3);
                    assert_eq!(v["error"]["code"], -32602, "for {bad_call}");
                }
                other => panic!("expected -32602 for {bad_call}, got {other:?}"),
            }
        }

        // Valid tools/call with omitted arguments defaults to {}
        match classify_jsonrpc_request(
            br#"{"jsonrpc":"2.0","id":"req-1","method":"tools/call","params":{"name":"list_projects"}}"#,
        ) {
            JsonRpcAction::CallTool { id, name, args } => {
                assert_eq!(id, "req-1");
                assert_eq!(name, "list_projects");
                assert_eq!(args, json!({}));
            }
            other => panic!("expected CallTool, got {other:?}"),
        }
    }

    #[test]
    fn config_persistence_uses_0600_and_tightens_existing_file() {
        let dir = temp_dir("cfg");
        let (cfg, path) = load_or_create_config(&dir).unwrap();
        assert!(!cfg.enabled);
        assert_eq!(cfg.port, DEFAULT_MCP_PORT);
        assert!(!cfg.token.is_empty());
        assert_ne!(cfg.token, "aurqis-mcp-token");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);

            // Simulate loose permissions on pre-existing mcp-server.json
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            let (cfg2, _) = load_or_create_config(&dir).unwrap();
            assert_eq!(cfg2.token, cfg.token);
            let tightened = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(tightened, 0o600);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn iso8601_and_audit_record_formatting() {
        assert_eq!(format_iso8601_utc(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        // 2024-02-29T12:34:56.789Z (leap day) = 1709210096s + 789ms
        let leap = UNIX_EPOCH + Duration::from_millis(1_709_210_096_789);
        assert_eq!(format_iso8601_utc(leap), "2024-02-29T12:34:56.789Z");

        let target = extract_audit_target(&json!({ "chatId": "c-1", "text": "secret" }));
        let ev = build_audit_record(leap, "100.64.0.2", "post_message", target, "ok", None);
        assert_eq!(ev["ts"], "2024-02-29T12:34:56.789Z");
        assert_eq!(ev["src"], "mcp");
        assert_eq!(ev["peer"], "100.64.0.2");
        assert_eq!(ev["outcome"], "ok");
        assert_eq!(ev["target"], json!({ "chatId": "c-1" }));

        let dir = temp_dir("audit");
        crate::append_notify_log_line(&dir, &ev.to_string()).unwrap();
        let written = std::fs::read_to_string(dir.join("notify-log.jsonl")).unwrap();
        assert!(written.contains("\"peer\":\"100.64.0.2\""));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wait_for_shutdown_breaks_on_true_and_on_dropped_sender() {
        let (tx, mut rx) = watch::channel(false);
        let task_drop = tokio::spawn(async move {
            wait_for_shutdown(&mut rx).await;
        });
        drop(tx);
        tokio::time::timeout(Duration::from_millis(500), task_drop)
            .await
            .expect("wait_for_shutdown must exit when sender is dropped")
            .unwrap();

        let (tx2, mut rx2) = watch::channel(false);
        let task_true = tokio::spawn(async move {
            wait_for_shutdown(&mut rx2).await;
        });
        tx2.send(true).unwrap();
        tokio::time::timeout(Duration::from_millis(500), task_true)
            .await
            .expect("wait_for_shutdown must exit on true")
            .unwrap();
    }

    #[test]
    fn validate_project_dir_checks_absolute_and_existing_directory() {
        let dir = temp_dir("proj");
        assert_eq!(
            mcp_validate_project_dir(dir.to_string_lossy().to_string()).unwrap(),
            dir.to_string_lossy()
        );
        let file = dir.join("file.txt");
        std::fs::write(&file, "hi").unwrap();
        assert!(mcp_validate_project_dir(file.to_string_lossy().to_string()).is_err());
        assert!(mcp_validate_project_dir("relative/path".to_string()).is_err());
        assert!(mcp_validate_project_dir(dir.join("missing").to_string_lossy().to_string()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
