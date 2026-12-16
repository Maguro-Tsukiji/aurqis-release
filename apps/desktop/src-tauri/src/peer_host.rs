use crate::peer_protocol::{
    build_pair_uri, ct_eq, detect_tailnet_info, disable_tailscale_serve, enable_tailscale_serve,
    get_tailscale_serve_status, host_info_json, local_hostname, now_ms, random_pair_code,
    random_token_url_safe, sha256_hex, verify_same_tailnet_user_ip, PeerEventSink,
    TailscaleServeStatus, DEFAULT_PEER_PORT, MAX_PAIR_ATTEMPTS, PAIR_CODE_TTL_MS,
    PEER_PROTOCOL_VERSION,
};
use crate::secrets::{
    ensure_peer_host_id, load_peer_host_store, save_peer_host_store, PeerHostClientRecord,
    PeerHostStore,
};
use crate::peer_rpc::{self, PeerRpcCommand, PeerRpcHandler};
use crate::push::{PushError, PushTarget};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

const AUTH_HANDSHAKE_TIMEOUT_SECS: u64 = 10;
const DISCOVER_PEEK_TIMEOUT_SECS: u64 = 3;
const MAX_ACTIVE_RPCS_PER_CONNECTION: usize = 16;
const PTY_OUTPUT_QUEUE_CHUNKS: usize = 32;

pub type SameUserVerifier = Arc<dyn Fn(IpAddr) -> Result<Option<String>, String> + Send + Sync>;

enum HostOutMsg {
    Text(String),
    TerminalEvent { text: String, _permit: OwnedSemaphorePermit },
    Close,
}

struct ActivePairCode {
    code_display: String,
    code_hash: String,
    expires_at: u64,
    attempts: u32,
    uri: String,
    ws_url: String,
    wss_url: Option<String>,
    host_name: String,
}

struct LiveHostConn {
    owned_terms: Arc<crate::TerminalSessions>,
    terminal_output_slots: Arc<Semaphore>,
    device_id: String,
    #[allow(dead_code)]
    device_name: String,
    tx: mpsc::UnboundedSender<HostOutMsg>,
    subscribed_chats: HashSet<String>,
}

impl Drop for LiveHostConn {
    fn drop(&mut self) {
        self.terminal_output_slots.close();
        self.owned_terms.close_all();
    }
}

struct PeerHostInner {
    rpc_handler: PeerRpcHandler,
    store_path: PathBuf,
    default_root: String,
    host_id: String,
    host_name: String,
    running: bool,
    bind_addr: Option<String>,
    actual_port: Option<u16>,
    bind_mode: Option<String>,
    advertise_host: Option<String>,
    loopback_proxy_ready: bool,
    cached_serve_wss_url: Option<String>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    accept_task: Option<JoinHandle<()>>,
    sink: Option<PeerEventSink>,
    pair_record: Option<ActivePairCode>,
    auto_pair_same_user: bool,
    same_user_verifier: Option<SameUserVerifier>,
    latest_summary: Option<Value>,
    latest_avatars: Option<(Value, Value)>,
    connections: HashMap<String, LiveHostConn>,
    conn_counter: u64,
}

impl PeerHostInner {
    fn new() -> Self {
        Self {
            rpc_handler: peer_rpc::PeerRpcBackend::default().handler(),
            store_path: PathBuf::new(),
            default_root: String::new(),
            host_id: String::new(),
            host_name: local_hostname(),
            running: false,
            bind_addr: None,
            actual_port: None,
            bind_mode: None,
            advertise_host: None,
            loopback_proxy_ready: false,
            cached_serve_wss_url: None,
            shutdown_tx: None,
            accept_task: None,
            sink: None,
            pair_record: None,
            auto_pair_same_user: false,
            same_user_verifier: None,
            latest_summary: None,
            latest_avatars: None,
            connections: HashMap::new(),
            conn_counter: 0,
        }
    }

    fn load_store(&self) -> PeerHostStore {
        if self.store_path.as_os_str().is_empty() {
            return PeerHostStore {
                host_id: self.host_id.clone(),
                clients: HashMap::new(),
            };
        }
        load_peer_host_store(&self.store_path)
    }

    fn ensure_host_id(&mut self) -> String {
        if !self.host_id.trim().is_empty() {
            return self.host_id.clone();
        }
        if !self.store_path.as_os_str().is_empty() {
            if let Ok(store) = ensure_peer_host_id(&self.store_path) {
                self.host_id = store.host_id.clone();
                return self.host_id.clone();
            }
        }
        if let Ok(id) = random_token_url_safe(16) {
            self.host_id = id;
        }
        self.host_id.clone()
    }

    fn devices_json(&self) -> Value {
        let store = self.load_store();
        let online_ids: HashSet<&str> = self
            .connections
            .values()
            .map(|c| c.device_id.as_str())
            .collect();
        let mut list: Vec<(String, PeerHostClientRecord, bool)> = store
            .clients
            .into_iter()
            .map(|(id, rec)| {
                let online = online_ids.contains(id.as_str());
                (id, rec, online)
            })
            .collect();
        list.sort_by(|a, b| {
            b.2.cmp(&a.2)
                .then_with(|| b.1.last_seen.cmp(&a.1.last_seen))
                .then_with(|| a.0.cmp(&b.0))
        });
        Value::Array(
            list.into_iter()
                .map(|(id, rec, online)| {
                    json!({
                        "id": id,
                        "name": rec.name,
                        "pairedAt": rec.paired_at,
                        "lastSeen": rec.last_seen,
                        "online": online,
                        "push": rec.push.is_some(),
                    })
                })
                .collect(),
        )
    }

    fn status_json(&mut self) -> Value {
        let host_id = self.ensure_host_id();
        let now = now_ms();
        if let Some(rec) = &self.pair_record {
            if now >= rec.expires_at {
                self.pair_record = None;
            }
        }
        let pair_info = self.pair_record.as_ref().map(|r| {
            json!({
                "code": r.code_display,
                "expiresAt": r.expires_at,
                "uri": r.uri,
                "wsUrl": r.ws_url,
                "wssUrl": r.wss_url,
                "hostName": r.host_name,
            })
        });
        let devices = self.devices_json();
        json!({
            "running": self.running,
            "bindAddr": self.bind_addr,
            "port": self.actual_port,
            "bindMode": self.bind_mode,
            "loopbackProxyReady": self.loopback_proxy_ready,
            "hostId": host_id,
            "hostName": self.host_name,
            "autoPairSameUser": self.auto_pair_same_user,
            "pairInfo": pair_info,
            "devices": devices,
        })
    }

    fn discover_json(&mut self) -> Value {
        let host_id = self.ensure_host_id();
        let now = now_ms();
        let pairing_code_active = self
            .pair_record
            .as_ref()
            .map(|r| now < r.expires_at)
            .unwrap_or(false);
        json!({
            "app": "aurqis2",
            "protocolVersion": PEER_PROTOCOL_VERSION,
            "hostId": host_id,
            "hostName": self.host_name,
            "os": std::env::consts::OS,
            "version": env!("CARGO_PKG_VERSION"),
            "pairingCodeActive": pairing_code_active,
            "autoPairSameUser": self.auto_pair_same_user,
        })
    }

    fn next_conn_id(&mut self) -> String {
        self.conn_counter += 1;
        format!("conn-{}", self.conn_counter)
    }

    fn emit_clients_changed_payload(&self) -> Option<(PeerEventSink, Value)> {
        let sink = self.sink.clone()?;
        let payload = json!({ "devices": self.devices_json() });
        Some((sink, payload))
    }
}

#[derive(Clone)]
pub struct PeerHostState {
    inner: Arc<Mutex<PeerHostInner>>,
}

#[derive(Clone)]
pub(crate) struct PeerRpcContext {
    host: Arc<Mutex<PeerHostInner>>,
    conn_id: String,
    device_id: String,
}

impl PeerRpcContext {
    // Project/file RPCs may only use roots announced by this host's UI.
    pub(crate) fn has_project_file_root(&self, root: &str) -> bool {
        let host = self.host.lock().unwrap();
        host.latest_summary.as_ref().is_some_and(|summary| {
            [("projects", "folder"), ("chats", "cwd")].iter().any(|(list, field)| {
                summary[*list].as_array().is_some_and(|items| {
                    items.iter().any(|item| item[*field].as_str() == Some(root))
                })
            })
        })
    }

    fn send(&self, frame: Value) {
        let tx = self
            .host
            .lock()
            .unwrap()
            .connections
            .get(&self.conn_id)
            .filter(|conn| conn.device_id == self.device_id)
            .map(|conn| conn.tx.clone());
        if let Some(tx) = tx {
            let _ = tx.send(HostOutMsg::Text(frame.to_string()));
        }
    }

    #[cfg(test)]
    pub(crate) fn emit_event(&self, event: &str, payload: Value) {
        self.send(json!({ "type": "rpc.event", "event": event, "payload": payload }));
    }

    pub(crate) fn terminals(&self) -> Result<Arc<crate::TerminalSessions>, String> {
        self.host
            .lock()
            .unwrap()
            .connections
            .get(&self.conn_id)
            .map(|conn| conn.owned_terms.clone())
            .ok_or_else(|| "リモート接続が切断されました".to_string())
    }

    pub(crate) fn terminal_emitter(&self) -> Result<PeerEventSink, String> {
        let guard = self.host.lock().unwrap();
        let conn = guard
            .connections
            .get(&self.conn_id)
            .ok_or("リモート接続が切断されました")?;
        let tx = conn.tx.clone();
        let slots = conn.terminal_output_slots.clone();
        let runtime = tokio::runtime::Handle::current();
        // Only the PTY reader thread waits for queue space. A slow peer cannot
        // accumulate unlimited output or block control frames or other peers.
        Ok(Arc::new(move |event, payload| {
            let Ok(permit) = runtime.block_on(slots.clone().acquire_owned()) else {
                return;
            };
            let text =
                json!({ "type": "rpc.event", "event": event, "payload": payload }).to_string();
            let _ = tx.send(HostOutMsg::TerminalEvent {
                text,
                _permit: permit,
            });
        }))
    }

    pub(crate) fn notify_worktree_pr(&self, session_id: &str, result: &Value) {
        let sink = self.host.lock().unwrap().sink.clone();
        if let Some(sink) = sink {
            sink("peer-host-worktree-pr-created", json!({
                "sessionId": session_id, "url": result["url"], "branch": result["branch"]
            }));
        }
    }

    fn respond(&self, id: &str, result: Result<Value, String>) {
        let frame = match result {
            Ok(value) => json!({ "type": "rpc.res", "id": id, "ok": true, "result": value }),
            Err(error) => json!({ "type": "rpc.res", "id": id, "ok": false, "error": error }),
        };
        self.send(frame);
    }
}

impl PeerHostState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(PeerHostInner::new())),
        }
    }

    pub fn init(&self, store_path: PathBuf, default_root: String, sink: Option<PeerEventSink>) {
        let mut inner = self.inner.lock().unwrap();
        inner.store_path = store_path;
        inner.default_root = default_root;
        if let Some(s) = sink {
            inner.sink = Some(s);
        }
        let _ = inner.ensure_host_id();
    }

    #[cfg(test)]
    pub(crate) fn device_terminals(&self, device_id: &str) -> Arc<crate::TerminalSessions> {
        self.inner
            .lock()
            .unwrap()
            .connections
            .values()
            .find(|conn| conn.device_id == device_id)
            .unwrap()
            .owned_terms
            .clone()
    }

    pub(crate) fn set_rpc_handler(&self, handler: PeerRpcHandler) {
        self.inner.lock().unwrap().rpc_handler = handler;
    }

    #[cfg(test)]
    pub fn new_for_test(store_path: PathBuf, default_root: String, sink: PeerEventSink) -> Self {
        let state = Self::new();
        state.init(store_path, default_root, Some(sink));
        state
    }

    pub fn status(&self) -> Value {
        let mut inner = self.inner.lock().unwrap();
        inner.status_json()
    }

    pub fn set_auto_pair_same_user(&self, enabled: bool) -> Value {
        let mut inner = self.inner.lock().unwrap();
        inner.auto_pair_same_user = enabled;
        inner.status_json()
    }

    #[cfg(test)]
    pub fn set_same_user_verifier_for_test(&self, verifier: SameUserVerifier) {
        let mut inner = self.inner.lock().unwrap();
        inner.same_user_verifier = Some(verifier);
    }

    pub fn current_or_default_port(&self) -> u16 {
        let inner = self.inner.lock().unwrap();
        inner.actual_port.unwrap_or(DEFAULT_PEER_PORT)
    }

    pub fn sync_serve_status_cache(&self, serve: &TailscaleServeStatus) {
        let mut inner = self.inner.lock().unwrap();
        if !inner.running {
            return;
        }
        let expected_port = inner.actual_port.unwrap_or(DEFAULT_PEER_PORT);
        let wss = if serve.active && serve.target_port == Some(expected_port) {
            serve.wss_url.clone()
        } else {
            None
        };
        inner.cached_serve_wss_url = wss.clone();
        if let Some(rec) = inner.pair_record.as_mut() {
            rec.wss_url = wss;
        }
    }

    pub async fn start_with_sink(
        &self,
        bind_mode: &str,
        port: u16,
        custom_bind: Option<&str>,
        sink: PeerEventSink,
    ) -> Result<Value, String> {
        let mode = match bind_mode.trim() {
            "" => "tailnet",
            other => other,
        };

        let (bind_ip, advertise_host, detected_host_name): (IpAddr, String, Option<String>) =
            match mode {
                "tailnet" => {
                    let info = tokio::task::spawn_blocking(detect_tailnet_info)
                        .await
                        .map_err(|e| format!("Tailscale 情報の取得に失敗しました: {e}"))?;
                    let ip_str = info.ipv4.clone().ok_or_else(|| {
                        "Tailscale の IPv4 アドレスが見つかりませんでした。Tailscale を起動・接続してから再試行するか、バインドモードを変更してください。"
                            .to_string()
                    })?;
                    let ip: IpAddr = ip_str
                        .parse()
                        .map_err(|e| format!("Tailscale IP アドレスの解析に失敗しました: {e}"))?;
                    let adv = info.recommended_host.unwrap_or_else(|| ip_str.clone());
                    (ip, adv, Some(info.host_name))
                }
                "all" => {
                    let info = tokio::task::spawn_blocking(detect_tailnet_info).await.ok();
                    let adv = info
                        .as_ref()
                        .and_then(|i| i.recommended_host.clone())
                        .unwrap_or_else(|| "127.0.0.1".to_string());
                    let hn = info.map(|i| i.host_name);
                    (IpAddr::V4(Ipv4Addr::UNSPECIFIED), adv, hn)
                }
                "loopback" => (
                    IpAddr::V4(Ipv4Addr::LOCALHOST),
                    "127.0.0.1".to_string(),
                    None,
                ),
                "custom" => {
                    let raw = custom_bind.map(str::trim).unwrap_or("");
                    if raw.is_empty() {
                        return Err("カスタムバインドアドレスを指定してください".to_string());
                    }
                    let ip: IpAddr = raw
                        .parse()
                        .map_err(|_| format!("有効な IP アドレスを指定してください: {raw}"))?;
                    (ip, ip.to_string(), None)
                }
                other => {
                    return Err(format!("不明なバインドモードです: {other}"));
                }
            };

        let status = self
            .start_bound_with_sink(mode, bind_ip, port, advertise_host, detected_host_name, sink)
            .await?;

        if mode == "tailnet" || mode == "all" {
            let expected_port = status["port"].as_u64().unwrap_or(DEFAULT_PEER_PORT as u64) as u16;
            if let Ok(Ok(serve)) = tokio::time::timeout(
                Duration::from_millis(1500),
                tokio::task::spawn_blocking(move || get_tailscale_serve_status(expected_port)),
            )
            .await
            {
                self.sync_serve_status_cache(&serve);
            }
        }

        Ok(self.status())
    }

    async fn start_bound_with_sink(
        &self,
        mode: &str,
        bind_ip: IpAddr,
        port: u16,
        advertise_host: String,
        detected_host_name: Option<String>,
        sink: PeerEventSink,
    ) -> Result<Value, String> {
        // Stop any existing listener first so rebinding the same port does not fail with EADDRINUSE.
        self.stop_internal().await;

        let addr = SocketAddr::new(bind_ip, port);
        let listener = TcpListener::bind(addr).await.map_err(|e| {
            format!("ポート {port} ({bind_ip}) で待ち受けを開始できませんでした: {e}")
        })?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("待ち受けアドレスの取得に失敗しました: {e}"))?;
        let actual_port = local_addr.port();

        // In "tailnet" mode, bind a best-effort auxiliary loopback listener on 127.0.0.1:<actual_port>
        // so `tailscale serve --bg --https=443 http://127.0.0.1:<port>` can proxy without exposing 0.0.0.0.
        let secondary_listener =
            bind_auxiliary_loopback_listener(mode, bind_ip, actual_port).await;
        let loopback_proxy_ready =
            secondary_listener.is_some() || bind_ip.is_loopback() || bind_ip.is_unspecified();

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

        let inner_arc = self.inner.clone();
        let accept_task = tokio::spawn(run_accept_loop(
            inner_arc,
            listener,
            secondary_listener,
            shutdown_rx,
        ));

        let status = {
            let mut inner = self.inner.lock().unwrap();
            if let Some(hn) = detected_host_name {
                if !hn.trim().is_empty() {
                    inner.host_name = hn;
                }
            }
            inner.running = true;
            inner.bind_addr = Some(bind_ip.to_string());
            inner.actual_port = Some(actual_port);
            inner.bind_mode = Some(mode.to_string());
            inner.advertise_host = Some(advertise_host);
            inner.loopback_proxy_ready = loopback_proxy_ready;
            inner.cached_serve_wss_url = None;
            inner.shutdown_tx = Some(shutdown_tx);
            inner.accept_task = Some(accept_task);
            inner.sink = Some(sink);
            inner.pair_record = None;
            inner.status_json()
        };

        Ok(status)
    }

    async fn stop_internal(&self) {
        let (shutdown_tx, accept_task, old_conns, emit_after) = {
            let mut inner = self.inner.lock().unwrap();
            let had_online = !inner.connections.is_empty();
            let shutdown_tx = inner.shutdown_tx.take();
            let accept_task = inner.accept_task.take();
            let old_conns: Vec<LiveHostConn> = inner.connections.drain().map(|(_, c)| c).collect();
            inner.running = false;
            inner.bind_addr = None;
            inner.actual_port = None;
            inner.bind_mode = None;
            inner.advertise_host = None;
            inner.loopback_proxy_ready = false;
            inner.cached_serve_wss_url = None;
            inner.pair_record = None;
            let emit_after = if had_online {
                inner.emit_clients_changed_payload()
            } else {
                None
            };
            (shutdown_tx, accept_task, old_conns, emit_after)
        };

        for conn in old_conns {
            let _ = conn.tx.send(HostOutMsg::Close);
        }
        if let Some(tx) = shutdown_tx {
            let _ = tx.send(());
        }
        if let Some(mut handle) = accept_task {
            let joined = tokio::time::timeout(Duration::from_secs(2), &mut handle).await;
            if joined.is_err() {
                handle.abort();
            }
        }
        if let Some((sink, payload)) = emit_after {
            sink("peer-host-clients-changed", payload);
        }
    }

    pub async fn stop(&self) -> Result<Value, String> {
        self.stop_internal().await;
        Ok(self.status())
    }

    fn pair_create_with_wss(&self, wss_override: Option<Option<String>>) -> Result<Value, String> {
        let mut inner = self.inner.lock().unwrap();
        if !inner.running {
            return Err(
                "リモートホストが起動していません。先にホストを有効にしてください。".to_string(),
            );
        }
        let port = inner.actual_port.unwrap_or(DEFAULT_PEER_PORT);
        let host_for_uri = match inner.bind_mode.as_deref() {
            Some("loopback") | Some("custom") => inner
                .bind_addr
                .clone()
                .unwrap_or_else(|| "127.0.0.1".to_string()),
            _ => inner
                .advertise_host
                .clone()
                .or_else(|| inner.bind_addr.clone())
                .unwrap_or_else(|| "127.0.0.1".to_string()),
        };
        let host_fmt = if host_for_uri.contains(':') && !host_for_uri.starts_with('[') {
            format!("[{host_for_uri}]")
        } else {
            host_for_uri.clone()
        };
        let ws_url = format!("ws://{host_fmt}:{port}/ws");
        let wss_url = match wss_override {
            Some(v) => {
                inner.cached_serve_wss_url = v.clone();
                v
            }
            None => inner.cached_serve_wss_url.clone(),
        };
        let host_name = inner.host_name.clone();
        let code = random_pair_code()?;
        let code_hash = sha256_hex(&code);
        let expires_at = now_ms() + PAIR_CODE_TTL_MS;
        let uri = build_pair_uri(&host_for_uri, port, &code, &host_name);
        inner.pair_record = Some(ActivePairCode {
            code_display: code.clone(),
            code_hash,
            expires_at,
            attempts: 0,
            uri: uri.clone(),
            ws_url: ws_url.clone(),
            wss_url: wss_url.clone(),
            host_name: host_name.clone(),
        });
        Ok(json!({
            "code": code,
            "expiresAt": expires_at,
            "uri": uri,
            "wsUrl": ws_url,
            "wssUrl": wss_url,
            "hostName": host_name,
        }))
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn pair_create(&self) -> Result<Value, String> {
        self.pair_create_with_wss(None)
    }

    pub async fn pair_create_async(&self) -> Result<Value, String> {
        let (running, port, loopback_proxy_ready) = {
            let inner = self.inner.lock().unwrap();
            (
                inner.running,
                inner.actual_port.unwrap_or(DEFAULT_PEER_PORT),
                inner.loopback_proxy_ready,
            )
        };
        if !running {
            return Err(
                "リモートホストが起動していません。先にホストを有効にしてください。".to_string(),
            );
        }
        let wss_override = if loopback_proxy_ready {
            match tokio::time::timeout(
                Duration::from_secs(2),
                tokio::task::spawn_blocking(move || get_tailscale_serve_status(port)),
            )
            .await
            {
                Ok(Ok(serve)) => {
                    if serve.active && serve.target_port == Some(port) {
                        Some(serve.wss_url)
                    } else {
                        Some(None)
                    }
                }
                _ => None,
            }
        } else {
            Some(None)
        };
        self.pair_create_with_wss(wss_override)
    }

    pub fn disconnect_device(&self, device_id: &str) -> Result<Value, String> {
        let device_id = device_id.trim();
        let (closed, emit_payload, status) = {
            let mut inner = self.inner.lock().unwrap();
            let closed = drain_matching_connections(&mut inner, device_id);
            let emit_payload = inner.emit_clients_changed_payload();
            let status = inner.status_json();
            (closed, emit_payload, status)
        };
        close_connections_with_reason(closed, "disconnected");
        if let Some((sink, payload)) = emit_payload {
            sink("peer-host-clients-changed", payload);
        }
        Ok(status)
    }

    pub fn revoke_device(&self, device_id: &str) -> Result<Value, String> {
        let device_id = device_id.trim();
        let (closed, emit_payload, status) = {
            let mut inner = self.inner.lock().unwrap();
            if !inner.store_path.as_os_str().is_empty() {
                let mut store = inner.load_store();
                if store.clients.remove(device_id).is_some() {
                    save_peer_host_store(&inner.store_path, &store)?;
                }
            }
            let closed = drain_matching_connections(&mut inner, device_id);
            let emit_payload = inner.emit_clients_changed_payload();
            let status = inner.status_json();
            (closed, emit_payload, status)
        };
        close_connections_with_reason(closed, "revoked");
        if let Some((sink, payload)) = emit_payload {
            sink("peer-host-clients-changed", payload);
        }
        Ok(status)
    }

    /// Sends to every paired phone that asked for this kind of notice. Blocking.
    fn notify_devices(&self, kind: &str, message: Value) {
        let targets: Vec<(String, PushTarget)> = {
            let inner = self.inner.lock().unwrap();
            if !inner.running {
                return;
            }
            let clients = inner.load_store().clients;
            clients
                .into_iter()
                .filter_map(|(id, rec)| rec.push.map(|target| (id, target)))
                .filter(|(_, target)| match kind {
                    "waiting" => target.waiting,
                    "finished" => target.finished,
                    _ => false,
                })
                .collect()
        };
        let mut message = message;
        message["hostId"] = json!(self.inner.lock().unwrap().ensure_host_id());
        for (device_id, target) in targets {
            match target.send(&message) {
                Ok(()) => {}
                Err(PushError::Gone) => forget_push(&self.inner, &device_id, &target),
                Err(PushError::Failed(reason)) => eprintln!("[push] {reason}"),
            }
        }
    }

    pub fn push_summary(&self, summary: Value) -> Result<(), String> {
        let frame = json!({
            "type": "state.summary",
            "summary": summary,
        });
        let raw = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        let senders: Vec<mpsc::UnboundedSender<HostOutMsg>> = {
            let mut inner = self.inner.lock().unwrap();
            inner.latest_summary = Some(summary);
            inner.connections.values().map(|c| c.tx.clone()).collect()
        };
        for tx in senders {
            let _ = tx.send(HostOutMsg::Text(raw.clone()));
        }
        Ok(())
    }

    pub fn push_chat_messages(
        &self,
        chat_id: &str,
        messages: Value,
        target_conn_id: Option<&str>,
    ) -> Result<(), String> {
        let frame = json!({
            "type": "chat.messages",
            "chatId": chat_id,
            "messages": messages,
        });
        let raw = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        let target = target_conn_id.map(str::trim).filter(|s| !s.is_empty());
        let senders: Vec<mpsc::UnboundedSender<HostOutMsg>> = {
            let inner = self.inner.lock().unwrap();
            if let Some(cid) = target {
                inner
                    .connections
                    .get(cid)
                    .map(|c| vec![c.tx.clone()])
                    .unwrap_or_default()
            } else {
                inner
                    .connections
                    .values()
                    .filter(|c| c.subscribed_chats.contains(chat_id))
                    .map(|c| c.tx.clone())
                    .collect()
            }
        };
        for tx in senders {
            let _ = tx.send(HostOutMsg::Text(raw.clone()));
        }
        Ok(())
    }

    pub fn push_avatars(
        &self,
        avatars: Value,
        frames: Value,
        target_conn_id: Option<&str>,
    ) -> Result<(), String> {
        let frame = json!({
            "type": "avatars.data",
            "avatars": avatars,
            "frames": frames,
        });
        let raw = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        let target = target_conn_id.map(str::trim).filter(|s| !s.is_empty());
        let senders: Vec<mpsc::UnboundedSender<HostOutMsg>> = {
            let mut inner = self.inner.lock().unwrap();
            inner.latest_avatars = Some((
                frame.get("avatars").cloned().unwrap_or(Value::Null),
                frame.get("frames").cloned().unwrap_or(Value::Null),
            ));
            if let Some(cid) = target {
                inner
                    .connections
                    .get(cid)
                    .map(|c| vec![c.tx.clone()])
                    .unwrap_or_default()
            } else {
                inner.connections.values().map(|c| c.tx.clone()).collect()
            }
        };
        for tx in senders {
            let _ = tx.send(HostOutMsg::Text(raw.clone()));
        }
        Ok(())
    }

    pub fn send_reply(&self, conn_id: &str, frame: Value) -> Result<(), String> {
        let raw = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        let tx = {
            let inner = self.inner.lock().unwrap();
            inner.connections.get(conn_id).map(|c| c.tx.clone())
        };
        if let Some(tx) = tx {
            let _ = tx.send(HostOutMsg::Text(raw));
        }
        Ok(())
    }
}

fn save_push(
    inner: &Arc<Mutex<PeerHostInner>>,
    device_id: &str,
    target: Option<PushTarget>,
) -> Result<(), String> {
    if let Some(target) = &target {
        target.validate().map_err(push_error_text)?;
    }
    let guard = inner.lock().unwrap();
    let mut store = guard.load_store();
    let Some(client) = store.clients.get_mut(device_id) else {
        return Err("ペアリングが見つかりません".into());
    };
    if client.push == target {
        return Ok(());
    }
    client.push = target;
    save_peer_host_store(&guard.store_path, &store)
}

/// Drops an expired subscription unless the phone has replaced it meanwhile.
fn forget_push(inner: &Arc<Mutex<PeerHostInner>>, device_id: &str, expired: &PushTarget) {
    let guard = inner.lock().unwrap();
    let mut store = guard.load_store();
    if let Some(client) = store.clients.get_mut(device_id) {
        if client.push.as_ref() == Some(expired) {
            client.push = None;
            let _ = save_peer_host_store(&guard.store_path, &store);
        }
    }
}

fn push_error_text(error: PushError) -> String {
    match error {
        PushError::Gone => "この端末の通知登録は期限切れです。通知を入れ直してください".into(),
        PushError::Failed(reason) => reason,
    }
}

/// Stores the subscription a phone sent.
fn register_push(
    inner: &Arc<Mutex<PeerHostInner>>,
    device_id: &str,
    frame: &Value,
) -> Result<PushTarget, String> {
    let target: PushTarget = serde_json::from_value(frame["target"].clone())
        .map_err(|_| "通知の登録内容が正しくありません".to_string())?;
    save_push(inner, device_id, Some(target.clone()))?;
    Ok(target)
}

/// A first notice, so the phone can tell whether delivery works. Blocking.
fn send_push_test(
    inner: &Arc<Mutex<PeerHostInner>>,
    device_id: &str,
    target: &PushTarget,
    text: &str,
) -> Result<(), String> {
    let title = inner.lock().unwrap().host_name.clone();
    let body = text.chars().take(200).collect::<String>();
    target
        .send(&json!({ "title": title, "body": body }))
        .map_err(|error| {
            if error == PushError::Gone {
                forget_push(inner, device_id, target);
            }
            push_error_text(error)
        })
}

fn drain_matching_connections(
    inner: &mut PeerHostInner,
    device_id: &str,
) -> Vec<LiveHostConn> {
    let matching_ids: Vec<String> = inner
        .connections
        .iter()
        .filter(|(_, c)| c.device_id == device_id)
        .map(|(cid, _)| cid.clone())
        .collect();
    let mut closed = Vec::with_capacity(matching_ids.len());
    for cid in matching_ids {
        if let Some(c) = inner.connections.remove(&cid) {
            closed.push(c);
        }
    }
    closed
}

fn close_connections_with_reason(closed: Vec<LiveHostConn>, reason: &str) {
    let kicked_raw = serde_json::to_string(&json!({
        "type": "kicked",
        "reason": reason,
    }))
    .ok();
    for c in closed {
        if let Some(ref raw) = kicked_raw {
            let _ = c.tx.send(HostOutMsg::Text(raw.clone()));
        }
        let _ = c.tx.send(HostOutMsg::Close);
    }
}

async fn bind_auxiliary_loopback_listener(
    mode: &str,
    bind_ip: IpAddr,
    actual_port: u16,
) -> Option<TcpListener> {
    if mode == "tailnet" && !bind_ip.is_loopback() {
        let loopback_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), actual_port);
        TcpListener::bind(loopback_addr).await.ok()
    } else {
        None
    }
}

async fn accept_optional(listener: Option<&TcpListener>) -> std::io::Result<(TcpStream, SocketAddr)> {
    match listener {
        Some(l) => l.accept().await,
        None => std::future::pending().await,
    }
}

async fn run_accept_loop(
    inner: Arc<Mutex<PeerHostInner>>,
    primary_listener: TcpListener,
    secondary_listener: Option<TcpListener>,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    let mut connections = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            _ = connections.join_next(), if !connections.is_empty() => {}
            _ = &mut shutdown_rx => {
                break;
            }
            accepted = primary_listener.accept() => {
                match accepted {
                    Ok((stream, addr)) => {
                        let inner_clone = inner.clone();
                        connections.spawn(async move {
                            handle_connection(inner_clone, stream, addr).await;
                        });
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            }
            accepted = accept_optional(secondary_listener.as_ref()) => {
                match accepted {
                    Ok((stream, addr)) => {
                        let inner_clone = inner.clone();
                        connections.spawn(async move {
                            handle_connection(inner_clone, stream, addr).await;
                        });
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            }
        }
    }
}

async fn send_cached_sync_frames<S>(
    ws: &mut S,
    cached_summary: Option<Value>,
    cached_avatars: Option<(Value, Value)>,
) -> bool
where
    S: SinkExt<Message> + Unpin,
{
    if let Some(summary) = cached_summary {
        let frame = json!({ "type": "state.summary", "summary": summary });
        if let Ok(raw) = serde_json::to_string(&frame) {
            if ws.send(Message::Text(raw.into())).await.is_err() {
                return false;
            }
        }
    }
    if let Some((avatars, frames)) = cached_avatars {
        let frame = json!({ "type": "avatars.data", "avatars": avatars, "frames": frames });
        if let Ok(raw) = serde_json::to_string(&frame) {
            if ws.send(Message::Text(raw.into())).await.is_err() {
                return false;
            }
        }
    }
    true
}

fn emit_peer_host_command(
    sink: &Option<PeerEventSink>,
    conn_id: &str,
    device_id: &str,
    device_name: &str,
    command: Value,
) {
    if let Some(s) = sink {
        s(
            "peer-host-command",
            json!({
                "connId": conn_id,
                "deviceId": device_id,
                "deviceName": device_name,
                "command": command,
            }),
        );
    }
}

async fn send_json_and_close<S>(ws: &mut S, payload: Value)
where
    S: SinkExt<Message> + Unpin,
{
    if let Ok(raw) = serde_json::to_string(&payload) {
        let _ = ws.send(Message::Text(raw.into())).await;
    }
    let _ = ws.send(Message::Close(None)).await;
}

async fn read_first_text_frame<S>(ws: &mut S) -> Option<String>
where
    S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
        + SinkExt<Message>
        + Unpin,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(AUTH_HANDSHAKE_TIMEOUT_SECS);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => return Some(txt.to_string()),
            Ok(Some(Ok(Message::Ping(p)))) => {
                let _ = ws.send(Message::Pong(p)).await;
            }
            Ok(Some(Ok(Message::Pong(_)))) => continue,
            _ => return None,
        }
    }
}

struct AuthSuccess {
    conn_id: String,
    device_id: String,
    device_name: String,
    auth_ok_frame: Value,
    cached_summary: Option<Value>,
    cached_avatars: Option<(Value, Value)>,
    out_rx: mpsc::UnboundedReceiver<HostOutMsg>,
    clients_changed: Option<(PeerEventSink, Value)>,
    sink: Option<PeerEventSink>,
}

fn issue_paired_device(
    guard: &mut PeerHostInner,
    host_id: &str,
    host_info: Value,
    device_name: String,
    now: u64,
) -> Result<AuthSuccess, String> {
    let device_id = random_token_url_safe(9)?;
    let token = random_token_url_safe(32)?;
    let token_hash = sha256_hex(&token);

    if !guard.store_path.as_os_str().is_empty() {
        let mut store = guard.load_store();
        if store.host_id.trim().is_empty() {
            store.host_id = host_id.to_string();
        }
        store.clients.insert(
            device_id.clone(),
            PeerHostClientRecord {
                name: device_name.clone(),
                token_hash,
                paired_at: now,
                last_seen: now,
                push: None,
            },
        );
        save_peer_host_store(&guard.store_path, &store)?;
    }

    let conn_id = guard.next_conn_id();
    let (out_tx, out_rx) = mpsc::unbounded_channel();
    guard.connections.insert(
        conn_id.clone(),
        LiveHostConn {
            device_id: device_id.clone(),
            device_name: device_name.clone(),
            tx: out_tx,
            owned_terms: Arc::new(crate::TerminalSessions::new()),
            terminal_output_slots: Arc::new(Semaphore::new(PTY_OUTPUT_QUEUE_CHUNKS)),
            subscribed_chats: HashSet::new(),
        },
    );

    let auth_ok_frame = json!({
        "type": "auth-ok",
        "protocolVersion": PEER_PROTOCOL_VERSION,
        "deviceId": device_id,
        "token": token,
        "host": host_info,
    });
    let cached_summary = guard.latest_summary.clone();
    let cached_avatars = guard.latest_avatars.clone();
    let clients_changed = guard.emit_clients_changed_payload();
    let sink = guard.sink.clone();

    Ok(AuthSuccess {
        conn_id,
        device_id,
        device_name,
        auth_ok_frame,
        cached_summary,
        cached_avatars,
        out_rx,
        clients_changed,
        sink,
    })
}

async fn authenticate_frame(
    inner: &Arc<Mutex<PeerHostInner>>,
    frame: &Value,
    remote_ip: IpAddr,
) -> Result<AuthSuccess, String> {
    let msg_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
    if msg_type != "auth" {
        return Err("認証フレームが必要です".to_string());
    }
    let role = frame.get("role").and_then(Value::as_str).unwrap_or("");

    if role == "tailnet-auto" {
        let (enabled, verifier) = {
            let guard = inner.lock().unwrap();
            (guard.auto_pair_same_user, guard.same_user_verifier.clone())
        };
        if !enabled {
            return Err(
                "このホストでは同一 Tailscale アカウント自動接続が無効です。6桁の接続コードを使用してください。"
                    .to_string(),
            );
        }
        let verified_name = tokio::task::spawn_blocking(move || match verifier {
            Some(v) => v(remote_ip),
            None => verify_same_tailnet_user_ip(remote_ip),
        })
        .await
        .map_err(|e| format!("Tailscale アカウント検証に失敗しました: {e}"))??;

        let Some(peer_ts_name) = verified_name else {
            return Err(
                "同じ Tailscale アカウントの端末として確認できませんでした。6桁の接続コードを使用してください。"
                    .to_string(),
            );
        };

        let raw_name = frame
            .get("deviceName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&peer_ts_name);
        let device_name: String = raw_name.chars().take(120).collect();

        let mut guard = inner.lock().unwrap();
        if !guard.running || !guard.auto_pair_same_user {
            return Err(
                "このホストでは同一 Tailscale アカウント自動接続が無効です。6桁の接続コードを使用してください。"
                    .to_string(),
            );
        }
        let host_id = guard.ensure_host_id();
        let host_name = guard.host_name.clone();
        let default_root = guard.default_root.clone();
        let host_info = host_info_json(&host_id, &host_name, &default_root);
        return issue_paired_device(&mut guard, &host_id, host_info, device_name, now_ms());
    }

    let mut guard = inner.lock().unwrap();
    if !guard.running {
        return Err("リモートホストは停止しています".into());
    }
    let host_id = guard.ensure_host_id();
    let host_name = guard.host_name.clone();
    let default_root = guard.default_root.clone();
    let host_info = host_info_json(&host_id, &host_name, &default_root);

    match role {
        "pair" => {
            let code = frame
                .get("code")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let raw_name = frame
                .get("deviceName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Remote AURQIS");
            let device_name: String = raw_name.chars().take(120).collect();

            let now = now_ms();
            let Some(rec) = guard.pair_record.as_mut() else {
                return Err(
                    "有効な接続コードがありません。ホスト側で新しいコードを発行してください。"
                        .to_string(),
                );
            };
            if now >= rec.expires_at {
                guard.pair_record = None;
                return Err(
                    "接続コードの有効期限が切れました。新しいコードを発行してください。"
                        .to_string(),
                );
            }
            rec.attempts += 1;
            let matched = ct_eq(&sha256_hex(code), &rec.code_hash);
            if !matched {
                let exceeded = rec.attempts >= MAX_PAIR_ATTEMPTS;
                if exceeded {
                    guard.pair_record = None;
                    return Err(
                        "接続コードの試行回数が上限に達しました。ホスト側で新しいコードを発行してください。"
                            .to_string(),
                    );
                }
                return Err("接続コードが正しくありません".to_string());
            }

            // Valid code: consume one-time pair record.
            guard.pair_record = None;

            issue_paired_device(&mut guard, &host_id, host_info, device_name, now)
        }
        "peer" => {
            let device_id = frame
                .get("deviceId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let token = frame
                .get("token")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if device_id.is_empty() || token.is_empty() {
                return Err("デバイス認証情報が不足しています".to_string());
            }

            let mut store = guard.load_store();
            let token_hash = sha256_hex(token);
            let device_name = {
                let Some(rec) = store.clients.get_mut(device_id) else {
                    return Err(
                        "デバイス認証に失敗しました。ホスト側で取り消された可能性があります。"
                            .to_string(),
                    );
                };
                if !ct_eq(&token_hash, &rec.token_hash) {
                    return Err(
                        "デバイス認証に失敗しました。トークンが無効です。".to_string(),
                    );
                }
                rec.last_seen = now_ms();
                rec.name.clone()
            };
            if !guard.store_path.as_os_str().is_empty() {
                let _ = save_peer_host_store(&guard.store_path, &store);
            }

            let conn_id = guard.next_conn_id();
            let (out_tx, out_rx) = mpsc::unbounded_channel();
            guard.connections.insert(
                conn_id.clone(),
                LiveHostConn {
                    device_id: device_id.to_string(),
                    device_name: device_name.clone(),
                    tx: out_tx,
                    owned_terms: Arc::new(crate::TerminalSessions::new()),
                    terminal_output_slots: Arc::new(Semaphore::new(PTY_OUTPUT_QUEUE_CHUNKS)),
                    subscribed_chats: HashSet::new(),
                },
            );

            let auth_ok_frame = json!({
                "type": "auth-ok",
                "protocolVersion": PEER_PROTOCOL_VERSION,
                "deviceId": device_id,
                "host": host_info,
            });
            let cached_summary = guard.latest_summary.clone();
            let cached_avatars = guard.latest_avatars.clone();
            let clients_changed = guard.emit_clients_changed_payload();
            let sink = guard.sink.clone();

            Ok(AuthSuccess {
                conn_id,
                device_id: device_id.to_string(),
                device_name,
                auth_ok_frame,
                cached_summary,
                cached_avatars,
                out_rx,
                clients_changed,
                sink,
            })
        }
        _ => Err("不正な認証ロールです".to_string()),
    }
}

fn is_discover_http_request(prefix: &str) -> bool {
    let first_line = prefix.lines().next().unwrap_or("");
    let is_discover_path = first_line.starts_with("GET /aurqis-discover ")
        || first_line.starts_with("GET /aurqis-discover?");
    if !is_discover_path {
        return false;
    }
    !prefix.to_ascii_lowercase().contains("upgrade: websocket")
}

async fn handle_connection(
    inner: Arc<Mutex<PeerHostInner>>,
    mut stream: TcpStream,
    remote_addr: SocketAddr,
) {
    // Peek incoming HTTP request line so lightweight Tailnet discovery probes
    // (`GET /aurqis-discover`) get an immediate JSON identity response without
    // interfering with standard WebSocket handshakes.
    let mut peek_buf = [0u8; 512];
    if let Ok(Ok(n)) = tokio::time::timeout(
        Duration::from_secs(DISCOVER_PEEK_TIMEOUT_SECS),
        stream.peek(&mut peek_buf),
    )
    .await
    {
        if n > 0 {
            let head = String::from_utf8_lossy(&peek_buf[..n]);
            if is_discover_http_request(&head) {
                let body = {
                    let mut guard = inner.lock().unwrap();
                    serde_json::to_string(&guard.discover_json()).unwrap_or_else(|_| "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
                return;
            }
        }
    }

    let ws = match tokio::time::timeout(
        Duration::from_secs(AUTH_HANDSHAKE_TIMEOUT_SECS),
        tokio_tungstenite::accept_async(stream),
    )
    .await
    {
        Ok(Ok(ws)) => ws,
        _ => return,
    };

    let mut ws = ws;
    let Some(first_text) = read_first_text_frame(&mut ws).await else {
        let _ = ws.send(Message::Close(None)).await;
        return;
    };

    let auth_frame: Value = match serde_json::from_str(&first_text) {
        Ok(v) => v,
        Err(_) => {
            send_json_and_close(
                &mut ws,
                json!({ "type": "auth-error", "reason": "不正な JSON フレームです" }),
            )
            .await;
            return;
        }
    };

    let auth = match authenticate_frame(&inner, &auth_frame, remote_addr.ip()).await {
        Ok(ok) => ok,
        Err(reason) => {
            send_json_and_close(
                &mut ws,
                json!({ "type": "auth-error", "reason": reason }),
            )
            .await;
            return;
        }
    };

    let AuthSuccess {
        conn_id,
        device_id,
        device_name,
        auth_ok_frame,
        cached_summary,
        cached_avatars,
        mut out_rx,
        clients_changed,
        sink,
    } = auth;

    if let Ok(raw) = serde_json::to_string(&auth_ok_frame) {
        if ws.send(Message::Text(raw.into())).await.is_err() {
            cleanup_connection(&inner, &conn_id);
            return;
        }
    }

    if let Some((s, payload)) = clients_changed {
        s("peer-host-clients-changed", payload);
    }

    // Immediately push cached summary & avatars if present.
    if !send_cached_sync_frames(&mut ws, cached_summary, cached_avatars).await {
        cleanup_connection(&inner, &conn_id);
        return;
    }

    // Notify Host React to send fresh summary & avatars to this newly connected client.
    emit_peer_host_command(
        &sink,
        &conn_id,
        &device_id,
        &device_name,
        json!({ "type": "sync" }),
    );

    let (mut ws_tx, mut ws_rx) = ws.split();
    let rpc_ctx = PeerRpcContext {
        host: inner.clone(),
        conn_id: conn_id.clone(),
        device_id: device_id.clone(),
    };
    let mut rpc_tasks = tokio::task::JoinSet::new();

    loop {
        tokio::select! {
            _ = rpc_tasks.join_next(), if !rpc_tasks.is_empty() => {}
            out = out_rx.recv() => {
                match out {
                    Some(HostOutMsg::Text(txt) | HostOutMsg::TerminalEvent { text: txt, .. }) => {
                        if ws_tx.send(Message::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(HostOutMsg::Close) | None => {
                        let _ = ws_tx.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        let Ok(frame) = serde_json::from_str::<Value>(txt.as_str()) else {
                            continue;
                        };
                        let msg_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
                        match msg_type {
                            "rpc.req" => {
                                let Some(id) = frame["id"].as_str().filter(|id| !id.is_empty()) else {
                                    continue;
                                };
                                let name = frame.get("cmd").filter(|name| name.is_string());
                                let Some(cmd) = name.and_then(|name| PeerRpcCommand::deserialize(name).ok()) else {
                                    rpc_ctx.respond(id, Err("許可されていない RPC コマンドです".into()));
                                    continue;
                                };
                                if rpc_tasks.len() >= MAX_ACTIVE_RPCS_PER_CONNECTION {
                                    rpc_ctx.respond(id, Err("RPC が混み合っています。もう一度お試しください".into()));
                                    continue;
                                }
                                let handler = {
                                    let guard = inner.lock().unwrap();
                                    if !guard.connections.contains_key(&conn_id) { break }
                                    guard.rpc_handler.clone()
                                };
                                let id = id.to_owned();
                                let args = frame.get("args").cloned().unwrap_or_else(|| json!({}));
                                let ctx = rpc_ctx.clone();
                                rpc_tasks.spawn(async move {
                                    let result = handler(ctx.clone(), cmd, args).await;
                                    ctx.respond(&id, result);
                                });
                            }
                            "ping" => {
                                let pong = json!({
                                    "type": "pong",
                                    "ts": frame.get("ts").cloned().unwrap_or(Value::Null),
                                });
                                if let Ok(raw) = serde_json::to_string(&pong) {
                                    if ws_tx.send(Message::Text(raw.into())).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            "pong" => {}
                            "push.subscribe" => {
                                let saved = register_push(&inner, &device_id, &frame);
                                let host = PeerHostState { inner: inner.clone() };
                                let (conn_id, device_id) = (conn_id.clone(), device_id.clone());
                                tokio::task::spawn_blocking(move || {
                                    let test = frame["test"] == true;
                                    let result = saved.and_then(|target| {
                                        if !test { return Ok(()) }
                                        let text = frame["testText"].as_str().unwrap_or("");
                                        send_push_test(&host.inner, &device_id, &target, text)
                                    });
                                    let _ = host.send_reply(&conn_id, json!({
                                        "type": "push.result",
                                        "ok": result.is_ok(),
                                        "test": test,
                                        "error": result.err(),
                                    }));
                                });
                            }
                            "push.unsubscribe" => {
                                let _ = save_push(&inner, &device_id, None);
                            }
                            "sync" => {
                                let (cached_summary, cached_avatars) = {
                                    let guard = inner.lock().unwrap();
                                    (guard.latest_summary.clone(), guard.latest_avatars.clone())
                                };
                                if !send_cached_sync_frames(&mut ws_tx, cached_summary, cached_avatars).await {
                                    break;
                                }
                                emit_peer_host_command(&sink, &conn_id, &device_id, &device_name, frame);
                            }
                            "chat.subscribe" => {
                                if let Some(chat_id) = frame.get("chatId").and_then(Value::as_str) {
                                    let mut guard = inner.lock().unwrap();
                                    if let Some(conn) = guard.connections.get_mut(&conn_id) {
                                        conn.subscribed_chats.insert(chat_id.to_string());
                                    }
                                }
                                emit_peer_host_command(&sink, &conn_id, &device_id, &device_name, frame);
                            }
                            "chat.unsubscribe" => {
                                if let Some(chat_id) = frame.get("chatId").and_then(Value::as_str) {
                                    let mut guard = inner.lock().unwrap();
                                    if let Some(conn) = guard.connections.get_mut(&conn_id) {
                                        conn.subscribed_chats.remove(chat_id);
                                    }
                                }
                                emit_peer_host_command(&sink, &conn_id, &device_id, &device_name, frame);
                            }
                            _ => {
                                emit_peer_host_command(&sink, &conn_id, &device_id, &device_name, frame);
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_tx.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                        break;
                    }
                    _ => {}
                }
            }
        }
    }

    cleanup_connection(&inner, &conn_id);
}

fn cleanup_connection(inner: &Arc<Mutex<PeerHostInner>>, conn_id: &str) {
    let (conn, emit_after) = {
        let mut guard = inner.lock().unwrap();
        let conn = guard.connections.remove(conn_id);
        let changed = conn
            .as_ref()
            .and_then(|_| guard.emit_clients_changed_payload());
        (conn, changed)
    };
    // Killing a shell may wait for it to exit. Release the host lock first.
    drop(conn);
    if let Some((sink, payload)) = emit_after {
        sink("peer-host-clients-changed", payload);
    }
}

pub fn tauri_event_sink(app: AppHandle) -> PeerEventSink {
    Arc::new(move |event: &str, payload: Value| {
        let _ = app.emit(event, payload);
    })
}

#[tauri::command]
pub async fn peer_tailnet_info() -> Value {
    let info = tokio::task::spawn_blocking(detect_tailnet_info)
        .await
        .unwrap_or_else(|_| detect_tailnet_info());
    serde_json::to_value(info).unwrap_or_else(|_| json!({}))
}

#[tauri::command]
pub async fn peer_tailscale_serve_status(
    state: State<'_, PeerHostState>,
) -> Result<Value, String> {
    let expected_port = state.current_or_default_port();
    let status = tokio::task::spawn_blocking(move || get_tailscale_serve_status(expected_port))
        .await
        .unwrap_or_else(|e| TailscaleServeStatus {
            available: false,
            active: false,
            https_url: None,
            wss_url: None,
            https_port: None,
            target_port: None,
            dns_name: None,
            error: Some(format!("Tailscale Serve 状態の確認に失敗しました: {e}")),
        });
    state.sync_serve_status_cache(&status);
    Ok(serde_json::to_value(status).unwrap_or_else(|_| json!({})))
}

#[tauri::command]
pub async fn peer_tailscale_serve_enable(
    state: State<'_, PeerHostState>,
    port: Option<u16>,
    https_port: Option<u16>,
) -> Result<Value, String> {
    let target_port = port
        .filter(|&p| p > 0)
        .unwrap_or_else(|| state.current_or_default_port());
    let serve_https_port = https_port.filter(|&p| p > 0).unwrap_or(443);
    let status = tokio::task::spawn_blocking(move || {
        enable_tailscale_serve(target_port, serve_https_port)
    })
    .await
    .map_err(|e| format!("Tailscale Serve の有効化に失敗しました: {e}"))??;
    state.sync_serve_status_cache(&status);
    serde_json::to_value(status).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn peer_tailscale_serve_disable(
    state: State<'_, PeerHostState>,
    https_port: Option<u16>,
) -> Result<Value, String> {
    let expected_port = state.current_or_default_port();
    let serve_https_port = https_port.filter(|&p| p > 0).unwrap_or(443);
    let status = tokio::task::spawn_blocking(move || {
        disable_tailscale_serve(serve_https_port, expected_port)
    })
    .await
    .map_err(|e| format!("Tailscale Serve の停止に失敗しました: {e}"))??;
    state.sync_serve_status_cache(&status);
    serde_json::to_value(status).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn peer_host_status(state: State<'_, PeerHostState>) -> Value {
    state.status()
}

#[tauri::command]
pub async fn peer_host_start(
    app: AppHandle,
    state: State<'_, PeerHostState>,
    bind_mode: Option<String>,
    port: Option<u16>,
    custom_bind: Option<String>,
    auto_pair_same_user: Option<bool>,
) -> Result<Value, String> {
    if let Some(enabled) = auto_pair_same_user {
        let _ = state.set_auto_pair_same_user(enabled);
    }
    let mode = bind_mode.unwrap_or_else(|| "tailnet".to_string());
    let port = port.filter(|&p| p > 0).unwrap_or(DEFAULT_PEER_PORT);
    state
        .start_with_sink(&mode, port, custom_bind.as_deref(), tauri_event_sink(app))
        .await
}

#[tauri::command]
pub fn peer_host_set_auto_pair(state: State<'_, PeerHostState>, enabled: bool) -> Value {
    state.set_auto_pair_same_user(enabled)
}

#[tauri::command]
pub async fn peer_host_stop(state: State<'_, PeerHostState>) -> Result<Value, String> {
    state.stop().await
}

#[tauri::command]
pub async fn peer_host_pair_create(state: State<'_, PeerHostState>) -> Result<Value, String> {
    state.pair_create_async().await
}

#[tauri::command]
pub fn peer_host_disconnect_device(
    state: State<'_, PeerHostState>,
    device_id: String,
) -> Result<Value, String> {
    state.disconnect_device(&device_id)
}

#[tauri::command]
pub fn peer_host_revoke_device(
    state: State<'_, PeerHostState>,
    device_id: String,
) -> Result<Value, String> {
    state.revoke_device(&device_id)
}

#[tauri::command]
pub fn peer_host_push_summary(
    state: State<'_, PeerHostState>,
    summary: Value,
) -> Result<(), String> {
    state.push_summary(summary)
}

#[tauri::command]
pub fn peer_host_push_chat_messages(
    state: State<'_, PeerHostState>,
    chat_id: String,
    messages: Value,
    target_conn_id: Option<String>,
) -> Result<(), String> {
    state.push_chat_messages(&chat_id, messages, target_conn_id.as_deref())
}

#[tauri::command]
pub fn peer_host_push_avatars(
    state: State<'_, PeerHostState>,
    avatars: Value,
    frames: Value,
    target_conn_id: Option<String>,
) -> Result<(), String> {
    state.push_avatars(avatars, frames, target_conn_id.as_deref())
}

#[tauri::command]
pub fn peer_host_send_reply(
    state: State<'_, PeerHostState>,
    conn_id: String,
    frame: Value,
) -> Result<(), String> {
    state.send_reply(&conn_id, frame)
}

/// Tells paired phones about a card or a finished thread, unless the user is
/// looking at this window already.
#[tauri::command]
pub async fn peer_host_notify_devices(
    app: AppHandle,
    state: State<'_, PeerHostState>,
    kind: String,
    chat_id: String,
    title: String,
    body: String,
) -> Result<(), String> {
    use tauri::Manager;
    if app.webview_windows().values().any(crate::in_front) {
        return Ok(());
    }
    let clip = |text: &str, max: usize| text.chars().take(max).collect::<String>();
    let message = json!({ "title": clip(&title, 80), "body": clip(&body, 240), "chatId": chat_id });
    let host = state.inner().clone();
    tokio::task::spawn_blocking(move || host.notify_devices(&kind, message))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static HOST_TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn make_temp_store(label: &str) -> (PathBuf, PathBuf) {
        let n = HOST_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "aurqis2-peer-host-test-{label}-{}-{n}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        let store = dir.join("peer-host-clients.json");
        (dir, store)
    }

    fn noop_sink() -> PeerEventSink {
        Arc::new(|_, _| {})
    }

    #[tokio::test]
    async fn pair_info_includes_ws_url_host_name_and_serve_wss_url() {
        let (dir, store) = make_temp_store("pair-info");
        let host = PeerHostState::new_for_test(store, "/tmp/root".to_string(), noop_sink());

        let status = host
            .start_with_sink("loopback", 0, None, noop_sink())
            .await
            .expect("start loopback");
        assert_eq!(status["running"], true);
        assert_eq!(status["loopbackProxyReady"], true);
        let port = status["port"].as_u64().unwrap() as u16;
        let expected_host_name = status["hostName"].as_str().unwrap().to_string();

        let pair = host.pair_create().expect("pair_create");
        let expected_ws = format!("ws://127.0.0.1:{port}/ws");
        assert_eq!(pair["wsUrl"], expected_ws);
        assert_eq!(pair["wssUrl"], Value::Null);
        assert_eq!(pair["hostName"], expected_host_name);
        assert!(pair["code"].as_str().unwrap().len() == 6);
        assert!(pair["uri"].as_str().unwrap().starts_with("aurqis://"));

        // status().pairInfo mirrors the same enriched fields
        let st_with_pair = host.status();
        assert_eq!(st_with_pair["pairInfo"], pair);

        // Syncing active TailscaleServeStatus populates wssUrl on both pairInfo and new pair_create
        let active_serve = TailscaleServeStatus {
            available: true,
            active: true,
            https_url: Some("https://mac-mini.tail123.ts.net".to_string()),
            wss_url: Some("wss://mac-mini.tail123.ts.net/ws".to_string()),
            https_port: Some(443),
            target_port: Some(port),
            dns_name: Some("mac-mini.tail123.ts.net".to_string()),
            error: None,
        };
        host.sync_serve_status_cache(&active_serve);
        assert_eq!(
            host.status()["pairInfo"]["wssUrl"],
            "wss://mac-mini.tail123.ts.net/ws"
        );
        let pair2 = host.pair_create().expect("pair_create with serve");
        assert_eq!(pair2["wssUrl"], "wss://mac-mini.tail123.ts.net/ws");

        // Disabling Serve clears wssUrl
        let inactive_serve = TailscaleServeStatus {
            available: true,
            active: false,
            https_url: None,
            wss_url: None,
            https_port: None,
            target_port: None,
            dns_name: Some("mac-mini.tail123.ts.net".to_string()),
            error: None,
        };
        host.sync_serve_status_cache(&inactive_serve);
        assert_eq!(host.status()["pairInfo"]["wssUrl"], Value::Null);

        host.stop().await.expect("stop host");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phone_push_subscription_is_checked_stored_and_removed() {
        let (dir, store) = make_temp_store("push");
        let host = PeerHostState::new_for_test(store.clone(), "/tmp/root".to_string(), noop_sink());
        let status = host.start_with_sink("loopback", 0, None, noop_sink()).await.unwrap();
        let port = status["port"].as_u64().unwrap();
        let code = host.pair_create().unwrap()["code"].as_str().unwrap().to_string();
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/ws")).await.unwrap();
        let send = |v: Value| Message::Text(v.to_string().into());
        ws.send(send(json!({ "type": "auth", "role": "pair", "code": code, "deviceName": "Phone" }))).await.unwrap();

        async fn until<S>(ws: &mut S, kind: &str) -> Value
        where S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Some(Ok(Message::Text(raw))) = ws.next().await {
                        let frame: Value = serde_json::from_str(&raw).unwrap();
                        if frame["type"] == kind { return frame }
                    }
                }
            }).await.unwrap_or_else(|_| panic!("no {kind}"))
        }
        until(&mut ws, "auth-ok").await;

        let bad = crate::push::tests::target("https://192.168.1.1/admin");
        ws.send(send(json!({ "type": "push.subscribe", "target": bad }))).await.unwrap();
        assert_eq!(until(&mut ws, "push.result").await["ok"], false);
        assert_eq!(host.status()["devices"][0]["push"], false);

        let good = crate::push::tests::target("https://web.push.apple.com/x");
        ws.send(send(json!({ "type": "push.subscribe", "target": good }))).await.unwrap();
        assert_eq!(until(&mut ws, "push.result").await["ok"], true);
        assert_eq!(host.status()["devices"][0]["push"], true);
        let device_id = host.status()["devices"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(load_peer_host_store(&store).clients[&device_id].push, Some(good.clone()));

        // A late "expired" answer for an older subscription must not remove the new one.
        forget_push(&host.inner, &device_id, &bad);
        assert_eq!(host.status()["devices"][0]["push"], true);
        forget_push(&host.inner, &device_id, &good);
        assert_eq!(host.status()["devices"][0]["push"], false);

        ws.send(send(json!({ "type": "push.subscribe", "target": good }))).await.unwrap();
        until(&mut ws, "push.result").await;
        ws.send(send(json!({ "type": "push.unsubscribe" }))).await.unwrap();
        ws.send(send(json!({ "type": "ping", "ts": 1 }))).await.unwrap();
        until(&mut ws, "pong").await;
        assert_eq!(host.status()["devices"][0]["push"], false);

        host.stop().await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_same_tailnet_user_ip_rejects_loopback() {
        let res = verify_same_tailnet_user_ip("127.0.0.1".parse().unwrap())
            .expect("loopback short-circuits without CLI call");
        assert_eq!(res, None);
    }

    #[tokio::test]
    async fn auxiliary_loopback_listener_respects_mode_and_port_conflicts() {
        let ts_ip: IpAddr = "100.64.0.10".parse().unwrap();
        let loopback_ip: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

        // Non-tailnet modes and loopback bind_ip do not bind a secondary listener
        assert!(bind_auxiliary_loopback_listener("custom", ts_ip, 0)
            .await
            .is_none());
        assert!(bind_auxiliary_loopback_listener("tailnet", loopback_ip, 0)
            .await
            .is_none());

        // Tailnet mode with non-loopback bind_ip binds secondary 127.0.0.1 listener
        let sec = bind_auxiliary_loopback_listener("tailnet", ts_ip, 0)
            .await
            .expect("secondary loopback bind succeeds on free port");
        let occupied_port = sec.local_addr().unwrap().port();

        // Port conflict returns None instead of failing startup
        assert!(bind_auxiliary_loopback_listener("tailnet", ts_ip, occupied_port)
            .await
            .is_none());
        drop(sec);
    }

    #[tokio::test]
    async fn dual_listener_accept_loop_accepts_both_and_shuts_down_cleanly() {
        let (dir, store) = make_temp_store("dual-accept");
        let host = PeerHostState::new_for_test(store, "/tmp/root".to_string(), noop_sink());

        let primary = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let secondary = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port1 = primary.local_addr().unwrap().port();
        let port2 = secondary.local_addr().unwrap().port();

        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let task = tokio::spawn(run_accept_loop(
            host.inner.clone(),
            primary,
            Some(secondary),
            shutdown_rx,
        ));
        {
            let mut inner = host.inner.lock().unwrap();
            inner.running = true;
            inner.actual_port = Some(port1);
            inner.bind_mode = Some("tailnet".to_string());
            inner.bind_addr = Some("100.64.0.10".to_string());
            inner.loopback_proxy_ready = true;
            inner.shutdown_tx = Some(shutdown_tx);
            inner.accept_task = Some(task);
        }

        // Pair through primary listener
        let p1 = host.pair_create().unwrap();
        let code1 = p1["code"].as_str().unwrap().to_string();
        let (mut ws1, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port1}/ws"))
            .await
            .expect("connect primary");
        ws1.send(Message::Text(
            json!({ "type": "auth", "role": "pair", "code": code1, "deviceName": "PrimaryPeer" })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let msg1 = ws1.next().await.unwrap().unwrap();
        let v1: Value = serde_json::from_str(msg1.to_text().unwrap()).unwrap();
        assert_eq!(v1["type"], "auth-ok");

        // Pair through secondary loopback listener
        let p2 = host.pair_create().unwrap();
        let code2 = p2["code"].as_str().unwrap().to_string();
        let (mut ws2, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port2}/ws"))
            .await
            .expect("connect secondary");
        ws2.send(Message::Text(
            json!({ "type": "auth", "role": "pair", "code": code2, "deviceName": "ServeMobile" })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let msg2 = ws2.next().await.unwrap().unwrap();
        let v2: Value = serde_json::from_str(msg2.to_text().unwrap()).unwrap();
        assert_eq!(v2["type"], "auth-ok");

        // Clean shutdown closes both listeners & connections
        let stopped = host.stop().await.unwrap();
        assert_eq!(stopped["running"], false);
        assert_eq!(stopped["loopbackProxyReady"], false);
        assert!(TcpStream::connect(format!("127.0.0.1:{port1}"))
            .await
            .is_err());
        assert!(TcpStream::connect(format!("127.0.0.1:{port2}"))
            .await
            .is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn disconnect_and_revoke_send_kicked_frame_before_close() {
        let (dir, store) = make_temp_store("kicked");
        let host = PeerHostState::new_for_test(store, "/tmp/root".to_string(), noop_sink());
        let st = host
            .start_with_sink("loopback", 0, None, noop_sink())
            .await
            .expect("start host");
        let port = st["port"].as_u64().unwrap() as u16;
        let ws_url = format!("ws://127.0.0.1:{port}/ws");

        let pair = host.pair_create().unwrap();
        let code = pair["code"].as_str().unwrap().to_string();

        // 1. Pair and verify disconnect_device sends kicked(disconnected) before Close
        let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .expect("connect ws");
        ws.send(Message::Text(
            json!({ "type": "auth", "role": "pair", "code": code, "deviceName": "iPhone" })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();

        let auth_raw = ws.next().await.unwrap().unwrap();
        let auth_ok: Value = serde_json::from_str(auth_raw.to_text().unwrap()).unwrap();
        assert_eq!(auth_ok["type"], "auth-ok");
        let device_id = auth_ok["deviceId"].as_str().unwrap().to_string();
        let token = auth_ok["token"].as_str().unwrap().to_string();

        host.disconnect_device(&device_id).expect("disconnect_device");

        let kicked_msg = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .expect("receive kicked before timeout")
            .unwrap()
            .unwrap();
        let kicked_json: Value = serde_json::from_str(kicked_msg.to_text().unwrap()).unwrap();
        assert_eq!(kicked_json["type"], "kicked");
        assert_eq!(kicked_json["reason"], "disconnected");

        let close_msg = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .expect("receive close after kicked")
            .unwrap()
            .unwrap();
        assert!(matches!(close_msg, Message::Close(_)));

        // 2. Reconnect with saved token and verify revoke_device sends kicked(revoked) before Close
        let (mut ws2, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .expect("reconnect ws");
        ws2.send(Message::Text(
            json!({ "type": "auth", "role": "peer", "deviceId": device_id, "token": token })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let auth2_raw = ws2.next().await.unwrap().unwrap();
        let auth2_ok: Value = serde_json::from_str(auth2_raw.to_text().unwrap()).unwrap();
        assert_eq!(auth2_ok["type"], "auth-ok");

        host.revoke_device(&device_id).expect("revoke_device");

        let revoked_msg = tokio::time::timeout(Duration::from_secs(2), ws2.next())
            .await
            .expect("receive kicked(revoked) before timeout")
            .unwrap()
            .unwrap();
        let revoked_json: Value = serde_json::from_str(revoked_msg.to_text().unwrap()).unwrap();
        assert_eq!(revoked_json["type"], "kicked");
        assert_eq!(revoked_json["reason"], "revoked");

        let close2_msg = tokio::time::timeout(Duration::from_secs(2), ws2.next())
            .await
            .expect("receive close after revoked")
            .unwrap()
            .unwrap();
        assert!(matches!(close2_msg, Message::Close(_)));

        // 3. Reconnect after revoke still returns auth-error
        let (mut ws3, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .expect("connect after revoke");
        ws3.send(Message::Text(
            json!({ "type": "auth", "role": "peer", "deviceId": device_id, "token": token })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let err_raw = ws3.next().await.unwrap().unwrap();
        let err_json: Value = serde_json::from_str(err_raw.to_text().unwrap()).unwrap();
        assert_eq!(err_json["type"], "auth-error");

        host.stop().await.expect("stop host");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
