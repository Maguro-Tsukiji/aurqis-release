use crate::peer_host::tauri_event_sink;
use crate::peer_protocol::{
    list_tailnet_peers, local_hostname, now_ms, parse_pair_input, validate_peer_ws_url,
    PeerEventSink, DEFAULT_PEER_PORT,
};
use crate::ssh_tunnel::{self, SshTarget};
use crate::secrets::{
    load_peer_client_tokens, save_peer_client_tokens, PeerClientTokenRecord, PeerClientTokenStore,
};
use futures_util::{future::join_all, SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const CONNECT_TIMEOUT_SECS: u64 = 10;
/// ssh may go through jump hosts before the connection is up.
const SSH_CONNECT_TIMEOUT_SECS: u64 = 30;
const AUTH_REPLY_TIMEOUT_SECS: u64 = 10;
const DISCOVER_PROBE_TIMEOUT_MS: u64 = 700;
const PING_INTERVAL_SECS: u64 = 20;
const RPC_DISCONNECTED: &str = "リモート接続が切断されました";
const RECONNECT_BACKOFF_SECS: [u64; 4] = [2, 4, 8, 15];

type ClientWsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn peer_socket_config() -> Option<tokio_tungstenite::tungstenite::protocol::WebSocketConfig> {
    // Stored images may be 20 MiB before base64 encoding. Keep the message
    // limit but accept a single frame containing a full attachment response.
    let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
    Some(config.max_frame_size(Some(32 * 1024 * 1024)))
}

struct ConnectError {
    message: String,
    /// False when the same attempt would fail until the user changes something.
    retry: bool,
}

/// Opens the WebSocket of a validated peer URL, through ssh for `ssh://`.
async fn open_socket(url: &str) -> Result<ClientWsStream, ConnectError> {
    let timed_out = || ConnectError { message: "接続がタイムアウトしました".into(), retry: true };
    if !url.starts_with("ssh://") {
        return tokio::time::timeout(
            Duration::from_secs(CONNECT_TIMEOUT_SECS),
            tokio_tungstenite::connect_async_with_config(url, peer_socket_config(), false),
        )
        .await
        .map_err(|_| timed_out())?
        .map(|(ws, _)| ws)
        .map_err(|e| ConnectError { message: e.to_string(), retry: true });
    }
    let failed = |message| ConnectError { message, retry: true };
    let target = SshTarget::parse(url).map_err(failed)?;
    let (stream, log) = ssh_tunnel::open(&target).await.map_err(failed)?;
    let handshake = tokio_tungstenite::client_async_with_config(
        "ws://127.0.0.1/ws",
        MaybeTlsStream::Plain(stream),
        peer_socket_config(),
    );
    let error = match tokio::time::timeout(Duration::from_secs(SSH_CONNECT_TIMEOUT_SECS), handshake).await {
        Ok(Ok((ws, _))) => return Ok(ws),
        // Some SSH servers close the channel without a word when nothing listens there.
        Ok(Err(e)) => failed(format!("SSH の先の AURQIS に接続できませんでした。接続先で AURQIS の共有が有効か確認してください（{e}）")),
        Err(_) => timed_out(),
    };
    Err(log.failure().await.map(|(message, retry)| ConnectError { message, retry }).unwrap_or(error))
}

enum ClientOutMsg {
    Text(String),
    Close,
}

struct ManagedPeer {
    #[allow(dead_code)]
    url: String,
    status: String,
    error: Option<String>,
    host: Option<Value>,
    latest_summary: Option<Value>,
    latest_avatars: Option<(Value, Value)>,
    pending_rpcs: HashMap<String, oneshot::Sender<Result<Value, String>>>,
    tx: Option<mpsc::UnboundedSender<ClientOutMsg>>,
    cancel_tx: Option<watch::Sender<bool>>,
    task: Option<JoinHandle<()>>,
    generation: u64,
}

struct PeerClientInner {
    tokens_path: PathBuf,
    sink: Option<PeerEventSink>,
    peers: HashMap<String, ManagedPeer>,
    gen_counter: u64,
    rpc_counter: u64,
}

impl PeerClientInner {
    fn new() -> Self {
        Self {
            tokens_path: PathBuf::new(),
            sink: None,
            peers: HashMap::new(),
            gen_counter: 0,
            rpc_counter: 0,
        }
    }

    fn next_gen(&mut self) -> u64 {
        self.gen_counter += 1;
        self.gen_counter
    }

    fn load_tokens(&self) -> PeerClientTokenStore {
        if self.tokens_path.as_os_str().is_empty() {
            return PeerClientTokenStore::default();
        }
        load_peer_client_tokens(&self.tokens_path)
    }

    fn save_tokens(&self, store: &PeerClientTokenStore) -> Result<(), String> {
        if self.tokens_path.as_os_str().is_empty() {
            return Err("peer client tokens path not initialised".to_string());
        }
        save_peer_client_tokens(&self.tokens_path, store)
    }
}

fn build_status_event(
    peer_id: &str,
    status: &str,
    error: Option<&str>,
    host: Option<&Value>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("peerId".to_string(), json!(peer_id));
    obj.insert("status".to_string(), json!(status));
    if let Some(e) = error {
        obj.insert("error".to_string(), json!(e));
    }
    if let Some(h) = host {
        obj.insert("host".to_string(), h.clone());
    }
    Value::Object(obj)
}

#[derive(Clone)]
pub struct PeerClientState {
    inner: Arc<Mutex<PeerClientInner>>,
}

// Also remove the waiter if the calling task is cancelled before its timeout.
struct PendingRpc<'a> {
    client: &'a PeerClientState,
    peer_id: &'a str,
    id: String,
}

impl Drop for PendingRpc<'_> {
    fn drop(&mut self) {
        if let Some(peer) = self.client.inner.lock().unwrap().peers.get_mut(self.peer_id) {
            peer.pending_rpcs.remove(&self.id);
        }
    }
}

impl PeerClientState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(PeerClientInner::new())),
        }
    }

    pub fn init(&self, tokens_path: PathBuf, sink: Option<PeerEventSink>) {
        let mut inner = self.inner.lock().unwrap();
        inner.tokens_path = tokens_path;
        if let Some(s) = sink {
            inner.sink = Some(s);
        }
    }

    #[cfg(test)]
    pub fn new_for_test(tokens_path: PathBuf, sink: PeerEventSink) -> Self {
        let state = Self::new();
        state.init(tokens_path, Some(sink));
        state
    }

    pub fn status(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        let tokens = inner.load_tokens();
        let mut all_ids: HashSet<String> = inner.peers.keys().cloned().collect();
        for k in tokens.peers.keys() {
            all_ids.insert(k.clone());
        }
        let mut ids: Vec<String> = all_ids.into_iter().collect();
        ids.sort();

        let mut out = Map::new();
        for id in ids {
            let has_token = tokens.peers.contains_key(&id);
            if let Some(p) = inner.peers.get(&id) {
                out.insert(
                    id,
                    json!({
                        "status": p.status,
                        "error": p.error,
                        "host": p.host,
                        "hasToken": has_token,
                    }),
                );
            } else {
                out.insert(
                    id,
                    json!({
                        "status": "off",
                        "error": Value::Null,
                        "host": Value::Null,
                        "hasToken": has_token,
                    }),
                );
            }
        }
        Value::Object(out)
    }

    pub fn cached_frames(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        let mut out = Map::new();
        for (id, p) in &inner.peers {
            if p.latest_summary.is_none() && p.latest_avatars.is_none() {
                continue;
            }
            let mut entry = Map::new();
            if let Some(summary) = &p.latest_summary {
                entry.insert("summary".to_string(), summary.clone());
            }
            if let Some((avatars, frames)) = &p.latest_avatars {
                entry.insert("avatars".to_string(), avatars.clone());
                entry.insert("frames".to_string(), frames.clone());
            }
            out.insert(id.clone(), Value::Object(entry));
        }
        Value::Object(out)
    }

    pub async fn pair_with_sink(
        &self,
        peer_id: &str,
        url: &str,
        code: &str,
        device_name: Option<&str>,
        sink: PeerEventSink,
    ) -> Result<Value, String> {
        let code = code.trim();
        if code.is_empty() {
            return Err("6桁の接続コードを入力してください".to_string());
        }
        let dev_name = device_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(local_hostname);
        let auth_req = json!({
            "type": "auth",
            "role": "pair",
            "code": code,
            "deviceName": dev_name,
        });
        self.complete_pair_handshake(peer_id, url, auth_req, sink)
            .await
    }

    pub async fn auto_pair_with_sink(
        &self,
        peer_id: &str,
        url: &str,
        device_name: Option<&str>,
        sink: PeerEventSink,
    ) -> Result<Value, String> {
        let dev_name = device_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(local_hostname);
        let auth_req = json!({
            "type": "auth",
            "role": "tailnet-auto",
            "deviceName": dev_name,
        });
        self.complete_pair_handshake(peer_id, url, auth_req, sink)
            .await
    }

    async fn complete_pair_handshake(
        &self,
        peer_id: &str,
        url: &str,
        auth_req: Value,
        sink: PeerEventSink,
    ) -> Result<Value, String> {
        let peer_id = peer_id.trim();
        if peer_id.is_empty() {
            return Err("peerId が空です".to_string());
        }
        let normalized_url = validate_peer_ws_url(url)?;

        let mut ws = open_socket(&normalized_url)
            .await
            .map_err(|e| format!("ホストへの接続に失敗しました: {}", e.message))?;

        let raw_req = serde_json::to_string(&auth_req).map_err(|e| e.to_string())?;
        ws.send(Message::Text(raw_req.into()))
            .await
            .map_err(|e| format!("認証要求の送信に失敗しました: {e}"))?;

        let reply = read_auth_reply(&mut ws).await?;
        let msg_type = reply.get("type").and_then(Value::as_str).unwrap_or("");
        if msg_type == "auth-error" {
            let reason = reply
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("ペアリングに失敗しました")
                .to_string();
            let _ = ws.send(Message::Close(None)).await;
            return Err(reason);
        }
        if msg_type != "auth-ok" {
            let _ = ws.send(Message::Close(None)).await;
            return Err("ホストから予期しない応答を受信しました".to_string());
        }

        let device_id = reply
            .get("deviceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "ホスト応答に deviceId が含まれていません".to_string())?
            .to_string();
        let token = reply
            .get("token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "ホスト応答に token が含まれていません".to_string())?
            .to_string();
        let host = reply.get("host").cloned().unwrap_or(Value::Null);

        // Persist client credentials (0o600 on Unix) and start persistent loop using the live WS.
        let (old_cancel, old_tx, old_task, gen, cancel_rx, out_rx) = {
            let mut inner = self.inner.lock().unwrap();
            let mut store = inner.load_tokens();
            store.peers.insert(
                peer_id.to_string(),
                PeerClientTokenRecord {
                    device_id: device_id.clone(),
                    token,
                },
            );
            inner.save_tokens(&store)?;
            inner.sink = Some(sink.clone());

            let (old_cancel, old_tx, old_task) = match inner.peers.remove(peer_id) {
                Some(old) => (old.cancel_tx, old.tx, old.task),
                None => (None, None, None),
            };

            let gen = inner.next_gen();
            let (cancel_tx, cancel_rx) = watch::channel(false);
            let (out_tx, out_rx) = mpsc::unbounded_channel();

            inner.peers.insert(
                peer_id.to_string(),
                ManagedPeer {
                    url: normalized_url.clone(),
                    status: "online".to_string(),
                    error: None,
                    host: Some(host.clone()),
                    latest_summary: None,
                    latest_avatars: None,
                    pending_rpcs: HashMap::new(),
                    tx: Some(out_tx),
                    cancel_tx: Some(cancel_tx),
                    task: None,
                    generation: gen,
                },
            );

            (old_cancel, old_tx, old_task, gen, cancel_rx, out_rx)
        };

        if let Some(c) = old_cancel {
            let _ = c.send(true);
        }
        if let Some(t) = old_tx {
            let _ = t.send(ClientOutMsg::Close);
        }
        if let Some(h) = old_task {
            h.abort();
        }

        sink(
            "peer-client-status",
            build_status_event(peer_id, "online", None, Some(&host)),
        );

        let task = tokio::spawn(run_peer_loop(
            self.inner.clone(),
            peer_id.to_string(),
            normalized_url.clone(),
            gen,
            sink,
            cancel_rx,
            Some((ws, out_rx)),
        ));
        {
            let mut inner = self.inner.lock().unwrap();
            if let Some(p) = inner.peers.get_mut(peer_id) {
                if p.generation == gen {
                    p.task = Some(task);
                } else {
                    task.abort();
                }
            } else {
                task.abort();
            }
        }

        Ok(json!({
            "peerId": peer_id,
            "url": normalized_url,
            "deviceId": device_id,
            "host": host,
        }))
    }

    pub async fn connect_with_sink(
        &self,
        peer_id: &str,
        url: &str,
        sink: PeerEventSink,
    ) -> Result<Value, String> {
        let peer_id = peer_id.trim();
        if peer_id.is_empty() {
            return Err("peerId が空です".to_string());
        }
        let normalized_url = validate_peer_ws_url(url)?;

        let (old_cancel, old_tx, old_task, gen, cancel_rx, existing_host) = {
            let mut inner = self.inner.lock().unwrap();
            let tokens = inner.load_tokens();
            if !tokens.peers.contains_key(peer_id) {
                return Err(
                    "このリモートマシンの認証トークンが見つかりません。再度ペアリングしてください。"
                        .to_string(),
                );
            }
            inner.sink = Some(sink.clone());

            let (old_cancel, old_tx, old_task, existing_host) = match inner.peers.remove(peer_id) {
                Some(old) => (old.cancel_tx, old.tx, old.task, old.host),
                None => (None, None, None, None),
            };

            let gen = inner.next_gen();
            let (cancel_tx, cancel_rx) = watch::channel(false);

            inner.peers.insert(
                peer_id.to_string(),
                ManagedPeer {
                    url: normalized_url.clone(),
                    status: "connecting".to_string(),
                    error: None,
                    host: existing_host.clone(),
                    latest_summary: None,
                    latest_avatars: None,
                    pending_rpcs: HashMap::new(),
                    tx: None,
                    cancel_tx: Some(cancel_tx),
                    task: None,
                    generation: gen,
                },
            );

            (old_cancel, old_tx, old_task, gen, cancel_rx, existing_host)
        };

        if let Some(c) = old_cancel {
            let _ = c.send(true);
        }
        if let Some(t) = old_tx {
            let _ = t.send(ClientOutMsg::Close);
        }
        if let Some(h) = old_task {
            h.abort();
        }

        sink(
            "peer-client-status",
            build_status_event(peer_id, "connecting", None, existing_host.as_ref()),
        );

        let task = tokio::spawn(run_peer_loop(
            self.inner.clone(),
            peer_id.to_string(),
            normalized_url,
            gen,
            sink,
            cancel_rx,
            None,
        ));
        {
            let mut inner = self.inner.lock().unwrap();
            if let Some(p) = inner.peers.get_mut(peer_id) {
                if p.generation == gen {
                    p.task = Some(task);
                } else {
                    task.abort();
                }
            } else {
                task.abort();
            }
        }

        Ok(json!({ "ok": true }))
    }

    pub fn disconnect(&self, peer_id: &str) -> Result<(), String> {
        let peer_id = peer_id.trim();
        let (cancel, tx, task, sink, host) = {
            let mut inner = self.inner.lock().unwrap();
            let sink = inner.sink.clone();
            let new_gen = inner.next_gen();
            if let Some(p) = inner.peers.get_mut(peer_id) {
                let cancel = p.cancel_tx.take();
                let tx = p.tx.take();
                p.pending_rpcs.clear();
                let task = p.task.take();
                p.status = "off".to_string();
                p.error = None;
                p.generation = new_gen;
                (cancel, tx, task, sink, p.host.clone())
            } else {
                (None, None, None, sink, None)
            }
        };

        if let Some(c) = cancel {
            let _ = c.send(true);
        }
        if let Some(t) = tx {
            let _ = t.send(ClientOutMsg::Close);
        }
        if let Some(h) = task {
            h.abort();
        }
        if let Some(s) = sink {
            s(
                "peer-client-status",
                build_status_event(peer_id, "off", None, host.as_ref()),
            );
        }
        Ok(())
    }

    pub fn remove(&self, peer_id: &str) -> Result<(), String> {
        let peer_id = peer_id.trim();
        let (cancel, tx, task, sink) = {
            let mut inner = self.inner.lock().unwrap();
            let sink = inner.sink.clone();
            let removed = inner.peers.remove(peer_id);
            if !inner.tokens_path.as_os_str().is_empty() {
                let mut store = inner.load_tokens();
                if store.peers.remove(peer_id).is_some() {
                    inner.save_tokens(&store)?;
                }
            }
            match removed {
                Some(p) => (p.cancel_tx, p.tx, p.task, sink),
                None => (None, None, None, sink),
            }
        };

        if let Some(c) = cancel {
            let _ = c.send(true);
        }
        if let Some(t) = tx {
            let _ = t.send(ClientOutMsg::Close);
        }
        if let Some(h) = task {
            h.abort();
        }
        if let Some(s) = sink {
            s(
                "peer-client-status",
                build_status_event(peer_id, "off", None, None),
            );
        }
        Ok(())
    }

    pub fn send(&self, peer_id: &str, frame: Value) -> Result<(), String> {
        let peer_id = peer_id.trim();
        let tx = {
            let inner = self.inner.lock().unwrap();
            inner.peers.get(peer_id).and_then(|p| p.tx.clone())
        }
        .ok_or_else(|| "リモートマシンに接続されていません".to_string())?;
        let raw = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        tx.send(ClientOutMsg::Text(raw))
            .map_err(|_| "リモートマシンへの送信に失敗しました".to_string())
    }

    pub(crate) async fn rpc(
        &self,
        peer_id: &str,
        cmd: &str,
        args: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, String> {
        let peer_id = peer_id.trim();
        let (waiter, rx) = {
            let mut inner = self.inner.lock().unwrap();
            inner.rpc_counter += 1;
            let id = format!("rpc-{}", inner.rpc_counter);
            let peer = inner
                .peers
                .get_mut(peer_id)
                .ok_or_else(|| "リモートマシンに接続されていません".to_string())?;
            let output = peer
                .tx
                .as_ref()
                .ok_or_else(|| "リモートマシンに接続されていません".to_string())?;
            let frame = json!({ "type": "rpc.req", "id": id, "cmd": cmd, "args": args });
            output
                .send(ClientOutMsg::Text(frame.to_string()))
                .map_err(|_| RPC_DISCONNECTED.to_string())?;
            let (tx, rx) = oneshot::channel();
            peer.pending_rpcs.insert(id.clone(), tx);
            (
                PendingRpc {
                    client: self,
                    peer_id,
                    id,
                },
                rx,
            )
        };
        let timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000).min(600_000));
        let result = tokio::time::timeout(timeout, rx).await;
        drop(waiter);
        result
            .map_err(|_| "リモート RPC がタイムアウトしました".to_string())?
            .map_err(|_| RPC_DISCONNECTED.to_string())?
    }
}

async fn read_auth_reply(ws: &mut ClientWsStream) -> Result<Value, String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(AUTH_REPLY_TIMEOUT_SECS);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err("ホストからの認証応答がタイムアウトしました".to_string());
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => {
                return serde_json::from_str::<Value>(txt.as_str())
                    .map_err(|_| "ホストから不正な JSON 応答を受信しました".to_string());
            }
            Ok(Some(Ok(Message::Ping(p)))) => {
                let _ = ws.send(Message::Pong(p)).await;
            }
            Ok(Some(Ok(Message::Pong(_)))) => continue,
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) => {
                return Err("認証完了前にホストが接続を閉じました".to_string());
            }
            Ok(Some(Err(e))) => {
                return Err(format!("認証応答の受信に失敗しました: {e}"));
            }
            Err(_) => {
                return Err("ホストからの認証応答がタイムアウトしました".to_string());
            }
            _ => continue,
        }
    }
}

fn update_status_if_current(
    inner: &Arc<Mutex<PeerClientInner>>,
    peer_id: &str,
    gen: u64,
    status: &str,
    error: Option<String>,
    host: Option<Value>,
    tx: Option<mpsc::UnboundedSender<ClientOutMsg>>,
) -> Option<Value> {
    let mut guard = inner.lock().unwrap();
    let entry = guard.peers.get_mut(peer_id)?;
    if entry.generation != gen {
        return None;
    }
    entry.status = status.to_string();
    entry.error = error.clone();
    if let Some(h) = host {
        entry.host = Some(h);
    }
    entry.tx = tx;
    if entry.tx.is_none() {
        // Dropping all senders wakes every RPC with RPC_DISCONNECTED.
        entry.pending_rpcs.clear();
    }
    Some(build_status_event(
        peer_id,
        status,
        error.as_deref(),
        entry.host.as_ref(),
    ))
}

async fn sleep_or_cancel(secs: u64, cancel_rx: &mut watch::Receiver<bool>) -> bool {
    if *cancel_rx.borrow() {
        return true;
    }
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_secs(secs)) => false,
        res = cancel_rx.changed() => {
            res.is_err() || *cancel_rx.borrow()
        }
    }
}

fn cache_incoming_frame_if_current(
    inner: &Arc<Mutex<PeerClientInner>>,
    peer_id: &str,
    gen: u64,
    frame: &Value,
) {
    let msg_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
    if msg_type != "state.summary" && msg_type != "avatars.data" {
        return;
    }
    let mut guard = inner.lock().unwrap();
    let Some(entry) = guard.peers.get_mut(peer_id) else {
        return;
    };
    if entry.generation != gen {
        return;
    }
    if msg_type == "state.summary" {
        if let Some(summary) = frame.get("summary").filter(|v| v.is_object()) {
            entry.latest_summary = Some(summary.clone());
        }
    } else if msg_type == "avatars.data" {
        let avatars = frame
            .get("avatars")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let frames = frame
            .get("frames")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        entry.latest_avatars = Some((avatars, frames));
    }
}

async fn run_authenticated_pump(
    ws: ClientWsStream,
    mut out_rx: mpsc::UnboundedReceiver<ClientOutMsg>,
    cancel_rx: &mut watch::Receiver<bool>,
    inner: &Arc<Mutex<PeerClientInner>>,
    peer_id: &str,
    gen: u64,
    sink: &PeerEventSink,
) -> (bool, Option<String>) {
    let (mut ws_tx, mut ws_rx) = ws.split();
    let mut ping_interval = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(PING_INTERVAL_SECS),
        Duration::from_secs(PING_INTERVAL_SECS),
    );
    ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        if *cancel_rx.borrow() {
            let _ = ws_tx.send(Message::Close(None)).await;
            return (true, None);
        }
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    let _ = ws_tx.send(Message::Close(None)).await;
                    return (true, None);
                }
            }
            _ = ping_interval.tick() => {
                let ping = json!({ "type": "ping", "ts": now_ms() });
                if let Ok(raw) = serde_json::to_string(&ping) {
                    if let Err(e) = ws_tx.send(Message::Text(raw.into())).await {
                        return (false, Some(format!("接続が切れました: {e}")));
                    }
                }
            }
            out = out_rx.recv() => {
                match out {
                    Some(ClientOutMsg::Text(txt)) => {
                        if let Err(e) = ws_tx.send(Message::Text(txt.into())).await {
                            return (false, Some(format!("送信エラー: {e}")));
                        }
                    }
                    Some(ClientOutMsg::Close) | None => {
                        let _ = ws_tx.send(Message::Close(None)).await;
                        return (true, None);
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
                            "rpc.res" => {
                                let Some(id) = frame["id"].as_str() else { continue };
                                let waiter = inner.lock().unwrap().peers.get_mut(peer_id)
                                    .filter(|p| p.generation == gen)
                                    .and_then(|p| p.pending_rpcs.remove(id));
                                if let Some(tx) = waiter {
                                    let result = if frame["ok"] == true {
                                        frame.get("result").cloned().ok_or_else(|| "RPC 応答に result がありません".to_string())
                                    } else {
                                        Err(frame["error"].as_str().unwrap_or("不正な RPC 応答です").to_string())
                                    };
                                    let _ = tx.send(result);
                                }
                            }
                            "rpc.event" => {
                                let current = inner.lock().unwrap().peers.get(peer_id)
                                    .is_some_and(|p| p.generation == gen);
                                if current {
                                    if let Some(event) = frame["event"].as_str() {
                                        sink("peer-client-rpc-event", json!({
                                            "peerId": peer_id, "event": event, "payload": frame["payload"]
                                        }));
                                    }
                                }
                            }
                            "pong" | "auth-ok" | "auth-error" => {}
                            "ping" => {
                                let pong = json!({
                                    "type": "pong",
                                    "ts": frame.get("ts").cloned().unwrap_or(Value::Null),
                                });
                                if let Ok(raw) = serde_json::to_string(&pong) {
                                    if let Err(e) = ws_tx.send(Message::Text(raw.into())).await {
                                        return (false, Some(format!("接続が切れました: {e}")));
                                    }
                                }
                            }
                            _ => {
                                cache_incoming_frame_if_current(inner, peer_id, gen, &frame);
                                sink(
                                    "peer-client-frame",
                                    json!({
                                        "peerId": peer_id,
                                        "frame": frame,
                                    }),
                                );
                            }
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        if let Err(e) = ws_tx.send(Message::Pong(p)).await {
                            return (false, Some(format!("接続が切れました: {e}")));
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => {
                        return (false, Some("ホストとの接続が切断されました".to_string()));
                    }
                    Some(Err(e)) => {
                        return (false, Some(format!("通信エラー: {e}")));
                    }
                    _ => {}
                }
            }
        }
    }
}

async fn run_peer_loop(
    inner: Arc<Mutex<PeerClientInner>>,
    peer_id: String,
    url: String,
    gen: u64,
    sink: PeerEventSink,
    mut cancel_rx: watch::Receiver<bool>,
    mut initial_live: Option<(ClientWsStream, mpsc::UnboundedReceiver<ClientOutMsg>)>,
) {
    let mut backoff_idx: usize = 0;

    if let Some((ws, out_rx)) = initial_live.take() {
        let (cancelled, err_msg) =
            run_authenticated_pump(ws, out_rx, &mut cancel_rx, &inner, &peer_id, gen, &sink).await;
        if cancelled || *cancel_rx.borrow() {
            return;
        }
        if let Some(ev) =
            update_status_if_current(&inner, &peer_id, gen, "offline", err_msg, None, None)
        {
            sink("peer-client-status", ev);
        } else {
            return;
        }
        let delay = RECONNECT_BACKOFF_SECS[backoff_idx];
        backoff_idx = (backoff_idx + 1).min(RECONNECT_BACKOFF_SECS.len() - 1);
        if sleep_or_cancel(delay, &mut cancel_rx).await {
            return;
        }
    }

    loop {
        if *cancel_rx.borrow() {
            return;
        }

        let creds = {
            let guard = inner.lock().unwrap();
            let Some(p) = guard.peers.get(&peer_id) else {
                return;
            };
            if p.generation != gen {
                return;
            }
            guard.load_tokens().peers.get(&peer_id).cloned()
        };

        let Some(creds) = creds else {
            if let Some(ev) = update_status_if_current(
                &inner,
                &peer_id,
                gen,
                "auth-error",
                Some("認証トークンが見つかりません".to_string()),
                None,
                None,
            ) {
                sink("peer-client-status", ev);
            }
            return;
        };

        if let Some(ev) =
            update_status_if_current(&inner, &peer_id, gen, "connecting", None, None, None)
        {
            sink("peer-client-status", ev);
        } else {
            return;
        }

        let connect_result = tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    return;
                }
                continue;
            }
            res = open_socket(&url) => res,
        };

        let mut ws = match connect_result {
            Ok(ws) => ws,
            Err(e) => {
                let status = if e.retry { "offline" } else { "auth-error" };
                let message = Some(format!("接続失敗: {}", e.message));
                if let Some(ev) = update_status_if_current(&inner, &peer_id, gen, status, message, None, None) {
                    sink("peer-client-status", ev);
                } else {
                    return;
                }
                if !e.retry {
                    return;
                }
                let delay = RECONNECT_BACKOFF_SECS[backoff_idx];
                backoff_idx = (backoff_idx + 1).min(RECONNECT_BACKOFF_SECS.len() - 1);
                if sleep_or_cancel(delay, &mut cancel_rx).await {
                    return;
                }
                continue;
            }
        };

        let auth_req = json!({
            "type": "auth",
            "role": "peer",
            "deviceId": creds.device_id,
            "token": creds.token,
        });
        let raw_req = match serde_json::to_string(&auth_req) {
            Ok(r) => r,
            Err(_) => return,
        };
        if let Err(e) = ws.send(Message::Text(raw_req.into())).await {
            if let Some(ev) = update_status_if_current(
                &inner,
                &peer_id,
                gen,
                "offline",
                Some(format!("認証送信エラー: {e}")),
                None,
                None,
            ) {
                sink("peer-client-status", ev);
            } else {
                return;
            }
            let delay = RECONNECT_BACKOFF_SECS[backoff_idx];
            backoff_idx = (backoff_idx + 1).min(RECONNECT_BACKOFF_SECS.len() - 1);
            if sleep_or_cancel(delay, &mut cancel_rx).await {
                return;
            }
            continue;
        }

        let auth_reply = tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    let _ = ws.send(Message::Close(None)).await;
                    return;
                }
                continue;
            }
            res = read_auth_reply(&mut ws) => res,
        };

        match auth_reply {
            Ok(reply) => {
                let msg_type = reply.get("type").and_then(Value::as_str).unwrap_or("");
                if msg_type == "auth-error" {
                    let reason = reply
                        .get("reason")
                        .and_then(Value::as_str)
                        .unwrap_or("認証エラー")
                        .to_string();
                    let _ = ws.send(Message::Close(None)).await;
                    if let Some(ev) = update_status_if_current(
                        &inner,
                        &peer_id,
                        gen,
                        "auth-error",
                        Some(reason),
                        None,
                        None,
                    ) {
                        sink("peer-client-status", ev);
                    }
                    // Do NOT retry on auth-error (e.g. revoked device).
                    return;
                }
                if msg_type != "auth-ok" {
                    let _ = ws.send(Message::Close(None)).await;
                    if let Some(ev) = update_status_if_current(
                        &inner,
                        &peer_id,
                        gen,
                        "offline",
                        Some("予期しない認証応答を受信しました".to_string()),
                        None,
                        None,
                    ) {
                        sink("peer-client-status", ev);
                    } else {
                        return;
                    }
                    let delay = RECONNECT_BACKOFF_SECS[backoff_idx];
                    backoff_idx = (backoff_idx + 1).min(RECONNECT_BACKOFF_SECS.len() - 1);
                    if sleep_or_cancel(delay, &mut cancel_rx).await {
                        return;
                    }
                    continue;
                }

                let host = reply.get("host").cloned();
                let (out_tx, out_rx) = mpsc::unbounded_channel();
                backoff_idx = 0;

                if let Some(ev) = update_status_if_current(
                    &inner,
                    &peer_id,
                    gen,
                    "online",
                    None,
                    host,
                    Some(out_tx),
                ) {
                    sink("peer-client-status", ev);
                } else {
                    let _ = ws.send(Message::Close(None)).await;
                    return;
                }

                let (cancelled, err_msg) = run_authenticated_pump(
                    ws,
                    out_rx,
                    &mut cancel_rx,
                    &inner,
                    &peer_id,
                    gen,
                    &sink,
                )
                .await;
                if cancelled || *cancel_rx.borrow() {
                    return;
                }
                if let Some(ev) =
                    update_status_if_current(&inner, &peer_id, gen, "offline", err_msg, None, None)
                {
                    sink("peer-client-status", ev);
                } else {
                    return;
                }
                let delay = RECONNECT_BACKOFF_SECS[backoff_idx];
                backoff_idx = (backoff_idx + 1).min(RECONNECT_BACKOFF_SECS.len() - 1);
                if sleep_or_cancel(delay, &mut cancel_rx).await {
                    return;
                }
            }
            Err(err_msg) => {
                let _ = ws.send(Message::Close(None)).await;
                if let Some(ev) = update_status_if_current(
                    &inner,
                    &peer_id,
                    gen,
                    "offline",
                    Some(err_msg),
                    None,
                    None,
                ) {
                    sink("peer-client-status", ev);
                } else {
                    return;
                }
                let delay = RECONNECT_BACKOFF_SECS[backoff_idx];
                backoff_idx = (backoff_idx + 1).min(RECONNECT_BACKOFF_SECS.len() - 1);
                if sleep_or_cancel(delay, &mut cancel_rx).await {
                    return;
                }
            }
        }
    }
}

pub async fn probe_aurqis_host(ip: &str, port: u16) -> Option<Value> {
    let target = format!("{ip}:{port}");
    let mut stream = tokio::time::timeout(
        Duration::from_millis(DISCOVER_PROBE_TIMEOUT_MS),
        TcpStream::connect(&target),
    )
    .await
    .ok()?
    .ok()?;

    let req = format!(
        "GET /aurqis-discover HTTP/1.1\r\nHost: {target}\r\nConnection: close\r\n\r\n"
    );
    tokio::time::timeout(
        Duration::from_millis(DISCOVER_PROBE_TIMEOUT_MS),
        stream.write_all(req.as_bytes()),
    )
    .await
    .ok()?
    .ok()?;

    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let read_res = tokio::time::timeout(Duration::from_millis(DISCOVER_PROBE_TIMEOUT_MS), async {
        loop {
            match stream.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.len() >= 16_384 {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    })
    .await;
    if read_res.is_err() && buf.is_empty() {
        return None;
    }

    let text = String::from_utf8_lossy(&buf);
    let (_, body) = text.split_once("\r\n\r\n")?;
    let parsed: Value = serde_json::from_str(body.trim()).ok()?;
    if parsed.get("app").and_then(Value::as_str) != Some("aurqis2") {
        return None;
    }
    Some(parsed)
}

#[tauri::command]
pub async fn peer_discover_tailnet(port: Option<u16>) -> Value {
    let port = port.filter(|&p| p > 0).unwrap_or(DEFAULT_PEER_PORT);
    let listed = tokio::task::spawn_blocking(list_tailnet_peers).await;
    let peers = match listed {
        Ok(Ok((_, peers))) => peers,
        Ok(Err(err)) => {
            return json!({
                "tailscaleAvailable": false,
                "error": err,
                "peers": [],
                "scannedCount": 0,
            });
        }
        Err(err) => {
            return json!({
                "tailscaleAvailable": false,
                "error": format!("Tailscale スキャンに失敗しました: {err}"),
                "peers": [],
                "scannedCount": 0,
            });
        }
    };

    let scanned_count = peers.len();
    let futs = peers.into_iter().map(|cand| async move {
        let info = probe_aurqis_host(&cand.ipv4, port).await?;
        let host_id = info
            .get("hostId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let host_name = info
            .get("hostName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cand.host_name)
            .to_string();
        let os = info
            .get("os")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cand.os)
            .to_string();
        let version = info
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let pairing_code_active = info
            .get("pairingCodeActive")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let auto_pair_same_user = info
            .get("autoPairSameUser")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let url = format!("ws://{}:{}/ws", cand.ipv4, port);
        Some(json!({
            "hostId": host_id,
            "hostName": host_name,
            "dnsName": cand.dns_name,
            "ipv4": cand.ipv4,
            "port": port,
            "url": url,
            "os": os,
            "version": version,
            "sameUser": cand.same_user,
            "pairingCodeActive": pairing_code_active,
            "autoPairSameUser": auto_pair_same_user,
        }))
    });

    let found: Vec<Value> = join_all(futs).await.into_iter().flatten().collect();
    json!({
        "tailscaleAvailable": true,
        "error": Value::Null,
        "peers": found,
        "scannedCount": scanned_count,
    })
}

#[tauri::command]
pub fn peer_parse_pair_input(raw: String) -> Result<Value, String> {
    let (url, code, name) = parse_pair_input(&raw)?;
    Ok(json!({
        "url": url,
        "code": code,
        "name": name,
    }))
}

#[tauri::command]
pub async fn peer_client_pair(
    app: AppHandle,
    state: State<'_, PeerClientState>,
    peer_id: String,
    url: String,
    code: String,
    device_name: Option<String>,
) -> Result<Value, String> {
    state
        .pair_with_sink(
            &peer_id,
            &url,
            &code,
            device_name.as_deref(),
            tauri_event_sink(app),
        )
        .await
}

#[tauri::command]
pub async fn peer_client_auto_pair(
    app: AppHandle,
    state: State<'_, PeerClientState>,
    peer_id: String,
    url: String,
    device_name: Option<String>,
) -> Result<Value, String> {
    state
        .auto_pair_with_sink(
            &peer_id,
            &url,
            device_name.as_deref(),
            tauri_event_sink(app),
        )
        .await
}

#[tauri::command]
pub async fn peer_client_connect(
    app: AppHandle,
    state: State<'_, PeerClientState>,
    peer_id: String,
    url: String,
) -> Result<Value, String> {
    state
        .connect_with_sink(&peer_id, &url, tauri_event_sink(app))
        .await
}

#[tauri::command]
pub fn peer_client_disconnect(
    state: State<'_, PeerClientState>,
    peer_id: String,
) -> Result<(), String> {
    state.disconnect(&peer_id)
}

#[tauri::command]
pub fn peer_client_remove(
    state: State<'_, PeerClientState>,
    peer_id: String,
) -> Result<(), String> {
    state.remove(&peer_id)
}

#[tauri::command]
pub fn peer_client_send(
    state: State<'_, PeerClientState>,
    peer_id: String,
    frame: Value,
) -> Result<(), String> {
    state.send(&peer_id, frame)
}

pub(crate) fn is_frontend_blocked_rpc(cmd: &str) -> bool {
    matches!(cmd, "decision_sync_export" | "decision_sync_import")
}

#[tauri::command]
pub async fn peer_client_rpc(
    state: State<'_, PeerClientState>,
    peer_id: String,
    cmd: String,
    args: Option<Value>,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    if is_frontend_blocked_rpc(cmd.as_str()) {
        return Err("許可されていない RPC コマンドです".into());
    }
    state
        .rpc(
            &peer_id,
            &cmd,
            args.unwrap_or_else(|| json!({})),
            timeout_ms,
        )
        .await
}

#[tauri::command]
pub fn peer_client_status(state: State<'_, PeerClientState>) -> Value {
    state.status()
}

#[tauri::command]
pub fn peer_client_cached_frames(state: State<'_, PeerClientState>) -> Value {
    state.cached_frames()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer_host::PeerHostState;
    use crate::peer_protocol::MAX_PAIR_ATTEMPTS;
    use crate::secrets::{load_peer_client_tokens, load_peer_host_store};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    fn make_temp_dir(label: &str) -> PathBuf {
        let n = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("aurqis2-peer-test-{label}-{pid}-{nanos}-{n}"));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    struct EventCollector {
        rx: mpsc::UnboundedReceiver<(String, Value)>,
    }

    impl EventCollector {
        fn new() -> (Self, PeerEventSink) {
            let (tx, rx) = mpsc::unbounded_channel();
            let sink: PeerEventSink = Arc::new(move |event: &str, payload: Value| {
                let _ = tx.send((event.to_string(), payload));
            });
            (Self { rx }, sink)
        }

        async fn wait_for<F>(&mut self, timeout_ms: u64, mut pred: F) -> (String, Value)
        where
            F: FnMut(&str, &Value) -> bool,
        {
            let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
            let mut seen = Vec::new();
            loop {
                let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                if rem.is_zero() {
                    panic!("timed out waiting for event; seen: {seen:?}");
                }
                match tokio::time::timeout(rem, self.rx.recv()).await {
                    Ok(Some((ev, val))) => {
                        if pred(&ev, &val) {
                            return (ev, val);
                        }
                        seen.push((ev, val));
                    }
                    Ok(None) => panic!("event channel closed; seen: {seen:?}"),
                    Err(_) => panic!("timed out waiting for event; seen: {seen:?}"),
                }
            }
        }
    }

    #[tokio::test]
    async fn authenticated_rpc_reads_host_diff_and_directories() {
        let dir = make_temp_dir("rpc-read");
        let repo = dir.join("repo");
        std::fs::create_dir(&repo).unwrap();
        crate::run_git_checked(repo.to_str().unwrap(), &["init"]).unwrap();
        std::fs::write(repo.join("tracked.txt"), "staged\n").unwrap();
        crate::run_git_checked(repo.to_str().unwrap(), &["add", "tracked.txt"]).unwrap();
        std::fs::write(repo.join("tracked.txt"), "unstaged\n").unwrap();
        std::fs::create_dir(dir.join(".hidden")).unwrap();

        let (host, client, _, _, _) = paired_rpc_host(&dir).await;
        let (status, diff, listing) = tokio::join!(
            client.rpc("peer", "git_status", json!({ "cwd": repo }), Some(3000)),
            client.rpc("peer", "git_diff", json!({ "cwd": repo }), Some(3000)),
            client.rpc("peer", "fs_list_dir", json!({ "path": dir }), Some(3000)),
        );
        assert!(status.unwrap().as_str().unwrap().contains("AM tracked.txt"));
        let diff = diff.unwrap();
        assert!(diff.as_str().unwrap().contains("+staged"));
        assert!(diff.as_str().unwrap().contains("+unstaged"));
        let listing = listing.unwrap();
        let listed_path = PathBuf::from(listing["path"].as_str().unwrap());
        assert_eq!(
            listed_path.canonicalize().unwrap(),
            dir.canonicalize().unwrap()
        );
        assert_eq!(
            listing["entries"],
            json!([{
                "name": "repo", "path": listed_path.join("repo"), "isDir": true, "isGitRepo": true
            }])
        );
        assert_eq!(listing["parent"], json!(listed_path.parent()));
        assert!(!listing["roots"].as_array().unwrap().is_empty());
        let hidden = client
            .rpc(
                "peer",
                "fs_list_dir",
                json!({ "path": dir, "showHidden": true }),
                Some(3000),
            )
            .await
            .unwrap();
        assert_eq!(hidden["entries"][0]["name"], ".hidden");
        for index in (0..502).rev() {
            std::fs::create_dir(repo.join(format!("folder-{index:03}"))).unwrap();
        }
        let capped = client
            .rpc("peer", "fs_list_dir", json!({ "path": repo }), None)
            .await
            .unwrap();
        assert_eq!(capped["entries"].as_array().unwrap().len(), 500);
        assert_eq!(capped["entries"][0]["name"], "folder-000");
        assert_eq!(capped["entries"][499]["name"], "folder-499");
        for cmd in [
            "adapter_credential_state",
            "set_adapter_credentials",
            "decision_cred_state",
            "mobile_relay_secret_get",
            "mobile_relay_secret_ensure",
            "host_tool_exec",
            "pick_file",
            "pick_folder",
            "open_folder",
            "open_url",
            "unknown",
        ] {
            assert_eq!(
                client
                    .rpc("peer", cmd, json!({}), Some(3000))
                    .await
                    .unwrap_err(),
                "許可されていない RPC コマンドです"
            );
        }
        assert!(client
            .rpc("peer", "git_status", json!({}), Some(3000))
            .await
            .is_err());
        client.disconnect("peer").unwrap();
        host.stop().await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn authenticated_review_requires_shared_cwd_and_current_discard_preview() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("project");
        std::fs::create_dir(&repo).unwrap();
        crate::run_git_checked(repo.to_str().unwrap(), &["init"]).unwrap();
        std::fs::write(repo.join("review.txt"), "initial\n").unwrap();
        let (host, client, _, _, _) = paired_rpc_host(tmp.path()).await;
        let snapshot = json!({"cwd": repo, "options": {}});
        for command in ["git_review_snapshot", "git_review_patch", "git_review_action"] {
            let options = match command {
                "git_review_patch" => json!({"path":"review.txt","section":"untracked"}),
                "git_review_action" => json!({"kind":"stage","path":"review.txt"}),
                _ => json!({}),
            };
            let error = client.rpc("peer", command, json!({"cwd":repo,"options":options}), None).await.unwrap_err();
            assert!(error.contains("shared by this host"));
        }
        host.push_summary(json!({"projects":[{"folder":repo}],"chats":[]})).unwrap();
        let listing = client.rpc("peer","git_review_snapshot",snapshot,None).await.unwrap();
        assert_eq!(listing["files"][0]["path"],"review.txt");
        let patch = client.rpc("peer","git_review_patch",json!({"cwd":repo,"options":{"path":"review.txt","section":"untracked"}}),None).await.unwrap();
        assert!(patch["patch"].as_str().unwrap().contains("+initial"));
        std::fs::write(repo.join("review.txt"), "new content\n").unwrap();
        let stale = json!({"cwd":repo,"options":{"kind":"discard","path":"review.txt","fingerprint":patch["fingerprint"]}});
        assert!(client.rpc("peer","git_review_action", stale, None).await.unwrap_err().contains("changed since review"));
        let stage = json!({"cwd":repo,"options":{"kind":"stage","path":"review.txt"}});
        client.rpc("peer","git_review_action", stage, None).await.unwrap();
        assert_eq!(crate::run_git_checked(repo.to_str().unwrap(), &["show",":review.txt"]).unwrap(),"new content\n");
        client.disconnect("peer").unwrap();
        host.stop().await.unwrap();
    }

    async fn paired_rpc_host(
        dir: &std::path::Path,
    ) -> (PeerHostState, PeerClientState, EventCollector, String, EventCollector) {
        let (host_events, host_sink) = EventCollector::new();
        let (events, client_sink) = EventCollector::new();
        let host = PeerHostState::new_for_test(
            dir.join("host.json"),
            dir.display().to_string(),
            host_sink.clone(),
        );
        let client = PeerClientState::new_for_test(dir.join("client.json"), client_sink.clone());
        let status = host
            .start_with_sink("loopback", 0, None, host_sink)
            .await
            .unwrap();
        let url = format!("ws://127.0.0.1:{}/ws", status["port"]);
        let pair = host.pair_create().unwrap();
        let device = client
            .pair_with_sink(
                "peer",
                &url,
                pair["code"].as_str().unwrap(),
                None,
                client_sink,
            )
            .await
            .unwrap();
        (
            host,
            client,
            events,
            device["deviceId"].as_str().unwrap().to_owned(),
            host_events,
        )
    }

    include!("peer_rpc_tests.rs");

    #[tokio::test]
    async fn remote_terminal_is_owned_by_one_connection_and_reaped_on_disconnect() {
        use base64::Engine;
        let dir = make_temp_dir("rpc-pty");
        let (host, first, mut first_events, first_device, _) = paired_rpc_host(&dir).await;
        let (mut second_events, sink) = EventCollector::new();
        let second = PeerClientState::new_for_test(dir.join("second.json"), sink.clone());
        let url = format!("ws://127.0.0.1:{}/ws", host.status()["port"]);
        let pair = host.pair_create().unwrap();
        let other = second
            .pair_with_sink("peer", &url, pair["code"].as_str().unwrap(), None, sink)
            .await
            .unwrap();
        let first_sessions = host.device_terminals(&first_device);
        let second_sessions = host.device_terminals(other["deviceId"].as_str().unwrap());
        let spawn = json!({ "cwd": dir, "cols": 80, "rows": 24 });
        let a = first
            .rpc("peer", "term_spawn", spawn.clone(), None)
            .await
            .unwrap();
        let b = second
            .rpc("peer", "term_spawn", spawn.clone(), None)
            .await
            .unwrap();
        let shell_a = first_sessions.entry(a.as_str().unwrap()).unwrap();
        let shell_b = second_sessions.entry(b.as_str().unwrap()).unwrap();

        let local = Arc::new(crate::TerminalSessions::new());
        let local_id = crate::spawn_pty_with_emitter(
            local.clone(),
            dir.display().to_string(),
            80,
            24,
            None,
            Arc::new(|_, _| {}),
        )
        .unwrap();
        for foreign in [a.as_str().unwrap(), local_id.as_str()] {
            for (cmd, args) in [
                ("term_write", json!({ "id": foreign, "data": "x" })),
                (
                    "term_resize",
                    json!({ "id": foreign, "cols": 40, "rows": 10 }),
                ),
                ("term_close", json!({ "id": foreign })),
            ] {
                assert_eq!(
                    second.rpc("peer", cmd, args, None).await.unwrap_err(),
                    "terminal not found"
                );
            }
        }
        async fn echo_on_host(
            client: &PeerClientState,
            events: &mut EventCollector,
            id: &Value,
            other_id: &Value,
        ) {
            #[cfg(windows)]
            let command = "Write-Output ('pty-' + 'verified')\r";
            #[cfg(not(windows))]
            let command = "printf '%s%s\\n' 'pty-' 'verified'\r";
            client
                .rpc(
                    "peer",
                    "term_write",
                    json!({ "id": id, "data": command }),
                    None,
                )
                .await
                .unwrap();
            let mut output = Vec::new();
            events
                .wait_for(15000, |ev, frame| {
                    if ev != "peer-client-rpc-event" || frame["event"] != "term-output" {
                        return false;
                    }
                    assert_ne!(frame["payload"]["id"], *other_id);
                    assert_eq!(frame["payload"]["id"], *id);
                    let data = frame["payload"]["data"].as_str().unwrap();
                    output.extend(
                        base64::engine::general_purpose::STANDARD
                            .decode(data)
                            .unwrap(),
                    );
                    String::from_utf8_lossy(&output).contains("pty-verified")
                })
                .await;
        }
        first
            .rpc(
                "peer",
                "term_resize",
                json!({ "id": a, "cols": 70, "rows": 18 }),
                None,
            )
            .await
            .unwrap();
        echo_on_host(&first, &mut first_events, &a, &b).await;
        first.disconnect("peer").unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while shell_a.child.lock().unwrap().try_wait().unwrap().is_none() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("disconnect must terminate the owner's shell");
        assert!(shell_b.child.lock().unwrap().try_wait().unwrap().is_none());
        echo_on_host(&second, &mut second_events, &b, &a).await;
        second
            .rpc("peer", "term_close", json!({ "id": b }), None)
            .await
            .unwrap();
        assert!(shell_b.child.lock().unwrap().try_wait().unwrap().is_some());
        drop(shell_b);
        second_events
            .wait_for(5000, |ev, frame| {
                ev == "peer-client-rpc-event"
                    && frame["event"] == "term-exit"
                    && frame["payload"]["id"] == b
            })
            .await;
        let natural = second
            .rpc("peer", "term_spawn", spawn.clone(), None)
            .await
            .unwrap();
        second
            .rpc(
                "peer",
                "term_write",
                json!({ "id": natural, "data": "exit\r" }),
                None,
            )
            .await
            .unwrap();
        second_events
            .wait_for(10000, |ev, frame| {
                ev == "peer-client-rpc-event"
                    && frame["event"] == "term-exit"
                    && frame["payload"]["id"] == natural
            })
            .await;
        assert!(second_sessions.entry(natural.as_str().unwrap()).is_err());
        let c = second.rpc("peer", "term_spawn", spawn, None).await.unwrap();
        let shell_c = second_sessions.entry(c.as_str().unwrap()).unwrap();
        host.stop().await.unwrap();
        assert!(shell_c.child.lock().unwrap().try_wait().unwrap().is_some());
        assert!(local
            .entry(&local_id)
            .unwrap()
            .child
            .lock()
            .unwrap()
            .try_wait()
            .unwrap()
            .is_none());
        local.close(&local_id).unwrap();
        second.disconnect("peer").unwrap();
        drop((shell_a, shell_c));
        // Windows releases a console's working directory shortly after it closes.
        for attempt in 0.. {
            match std::fs::remove_dir_all(&dir) {
                Ok(()) => break,
                Err(err) if attempt == 50 => panic!("{err}"),
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    }

    #[tokio::test]
    async fn rpc_timeout_and_connection_loss_release_waiters() {
        let dir = make_temp_dir("rpc-disconnect");
        let (host, client, mut events, device, _) = paired_rpc_host(&dir).await;
        host.set_rpc_handler(Arc::new(|ctx, cmd, args| {
            Box::pin(async move {
                if args["hold"] == true {
                    ctx.emit_event("started", args);
                    std::future::pending().await
                } else {
                    crate::peer_rpc::PeerRpcBackend::default().execute(ctx, cmd, args).await
                }
            })
        }));
        let err = client
            .rpc(
                "peer",
                "default_project_root",
                json!({ "hold": true }),
                Some(100),
            )
            .await
            .unwrap_err();
        assert!(err.contains("タイムアウト"));
        assert!(client.inner.lock().unwrap().peers["peer"]
            .pending_rpcs
            .is_empty());
        let waiting = {
            let client = client.clone();
            tokio::spawn(async move {
                client
                    .rpc(
                        "peer",
                        "default_project_root",
                        json!({ "hold": true, "request": 2 }),
                        None,
                    )
                    .await
            })
        };
        events
            .wait_for(3000, |name, data| {
                name == "peer-client-rpc-event"
                    && data["peerId"] == "peer"
                    && data["event"] == "started"
                    && data["payload"]["request"] == 2
            })
            .await;
        // A slow handler must not block other requests on the same socket.
        assert_eq!(
            client
                .rpc("peer", "default_project_root", json!({}), Some(3000))
                .await
                .unwrap(),
            crate::default_project_root()
        );
        host.disconnect_device(&device).unwrap();
        let result = tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.unwrap_err(), RPC_DISCONNECTED);
        assert_eq!(
            client
                .rpc("peer", "git_diff", json!({}), None)
                .await
                .unwrap_err(),
            "リモートマシンに接続されていません"
        );
        client.remove("peer").unwrap();
        host.stop().await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn full_peer_lifecycle_pair_push_subscribe_reconnect_and_revoke() {
        let dir = make_temp_dir("lifecycle");
        let host_store_path = dir.join("peer-host-clients.json");
        let client_tokens_path = dir.join("peer-client-tokens.json");

        let (mut host_events, host_sink) = EventCollector::new();
        let (mut client_events, client_sink) = EventCollector::new();

        let host = PeerHostState::new_for_test(
            host_store_path.clone(),
            "/tmp/host-root".to_string(),
            host_sink.clone(),
        );
        let client = PeerClientState::new_for_test(client_tokens_path.clone(), client_sink.clone());

        // Start host on ephemeral loopback port (127.0.0.1:0)
        let host_status = host
            .start_with_sink("loopback", 0, None, host_sink.clone())
            .await
            .expect("host start");
        assert_eq!(host_status["running"], true);
        let port = host_status["port"].as_u64().expect("ephemeral port") as u16;
        assert!(port > 0);
        let ws_url = format!("ws://127.0.0.1:{port}/ws");

        // 1. Pair with valid 6-digit code
        let pair_info = host.pair_create().expect("create pair code");
        let code = pair_info["code"].as_str().expect("pair code").to_string();
        assert_eq!(code.len(), 6);
        assert!(pair_info["uri"].as_str().unwrap().contains(&code));

        let pair_res = client
            .pair_with_sink(
                "peer-mac",
                &ws_url,
                &code,
                Some("Test Laptop"),
                client_sink.clone(),
            )
            .await
            .expect("pair succeeds");

        let device_id = pair_res["deviceId"].as_str().unwrap().to_string();
        assert!(!device_id.is_empty());
        assert_eq!(pair_res["url"], ws_url);
        assert_eq!(pair_res["host"]["defaultRoot"], "/tmp/host-root");

        // Verify persistence & 0o600 permissions on Unix
        let saved_host = load_peer_host_store(&host_store_path);
        let saved_client = load_peer_client_tokens(&client_tokens_path);
        let host_rec = saved_host.clients.get(&device_id).expect("host saved client");
        let client_rec = saved_client.peers.get("peer-mac").expect("client saved token");
        assert_eq!(host_rec.name, "Test Laptop");
        assert_eq!(client_rec.device_id, device_id);
        assert_ne!(host_rec.token_hash, client_rec.token, "host must store hash, not raw token");
        assert_eq!(
            host_rec.token_hash,
            crate::peer_protocol::sha256_hex(&client_rec.token)
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let host_mode = std::fs::metadata(&host_store_path).unwrap().permissions().mode() & 0o777;
            let client_mode = std::fs::metadata(&client_tokens_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(host_mode, 0o600);
            assert_eq!(client_mode, 0o600);
        }

        // Host should have emitted sync command for the newly authenticated connection
        let (_, sync_cmd) = host_events
            .wait_for(3000, |ev, val| {
                ev == "peer-host-command" && val["command"]["type"] == "sync"
            })
            .await;
        let conn_id = sync_cmd["connId"].as_str().unwrap().to_string();
        assert_eq!(sync_cmd["deviceId"], device_id);

        // Client should be online
        let (_, online_ev) = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-status"
                    && val["peerId"] == "peer-mac"
                    && val["status"] == "online"
            })
            .await;
        assert_eq!(online_ev["host"]["defaultRoot"], "/tmp/host-root");

        // 3. Host pushes state.summary -> Client receives peer-client-frame
        let summary = json!({ "chats": [{ "id": "chat-1", "title": "Remote Thread" }] });
        host.push_summary(summary.clone()).expect("push summary");
        let (_, summary_frame) = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-frame"
                    && val["peerId"] == "peer-mac"
                    && val["frame"]["type"] == "state.summary"
            })
            .await;
        assert_eq!(summary_frame["frame"]["summary"], summary);

        // 4. Client sends chat.subscribe + post -> Host emits peer-host-command and tracks subscription
        client
            .send("peer-mac", json!({ "type": "chat.subscribe", "chatId": "chat-1" }))
            .expect("send subscribe");
        client
            .send(
                "peer-mac",
                json!({ "type": "post", "chatId": "chat-1", "text": "hello remote" }),
            )
            .expect("send post");

        let (_, sub_ev) = host_events
            .wait_for(3000, |ev, val| {
                ev == "peer-host-command" && val["command"]["type"] == "chat.subscribe"
            })
            .await;
        assert_eq!(sub_ev["command"]["chatId"], "chat-1");

        let (_, post_ev) = host_events
            .wait_for(3000, |ev, val| {
                ev == "peer-host-command" && val["command"]["type"] == "post"
            })
            .await;
        assert_eq!(post_ev["command"]["text"], "hello remote");

        // Broadcast chat.messages (target_conn_id = None) -> delivered because subscribed
        let msgs = json!([{ "id": "m1", "text": "hello remote" }]);
        host.push_chat_messages("chat-1", msgs.clone(), None)
            .expect("push chat messages");
        let (_, msg_frame) = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-frame"
                    && val["peerId"] == "peer-mac"
                    && val["frame"]["type"] == "chat.messages"
                    && val["frame"]["chatId"] == "chat-1"
            })
            .await;
        assert_eq!(msg_frame["frame"]["messages"], msgs);

        // Direct reply via conn_id also works
        host.send_reply(&conn_id, json!({ "type": "pong.custom", "ok": true }))
            .expect("send reply");
        let (_, reply_frame) = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-frame" && val["frame"]["type"] == "pong.custom"
            })
            .await;
        assert_eq!(reply_frame["frame"]["ok"], true);

        // Push avatars -> Client receives avatars.data and caches them on PeerClientState
        host.push_avatars(
            json!({ "agent-1": "data:image/png;base64,AAAA" }),
            json!({ "agent-1": "circle" }),
            None,
        )
        .expect("push avatars");
        let (_, avatar_frame) = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-frame" && val["frame"]["type"] == "avatars.data"
            })
            .await;
        assert_eq!(avatar_frame["frame"]["frames"]["agent-1"], "circle");
        let cached = client.cached_frames();
        assert_eq!(
            cached["peer-mac"]["avatars"]["agent-1"],
            "data:image/png;base64,AAAA"
        );
        assert_eq!(cached["peer-mac"]["frames"]["agent-1"], "circle");

        // Explicit client sync receives cached avatars directly from host state
        client
            .send("peer-mac", json!({ "type": "sync" }))
            .expect("send sync");
        let (_, sync_avatars) = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-frame" && val["frame"]["type"] == "avatars.data"
            })
            .await;
        assert_eq!(
            sync_avatars["frame"]["avatars"]["agent-1"],
            "data:image/png;base64,AAAA"
        );

        // Host disconnect_device drops live connection but keeps pairing record
        let disc_status = host.disconnect_device(&device_id).expect("disconnect device");
        assert_eq!(disc_status["devices"].as_array().unwrap().len(), 1);
        assert_eq!(disc_status["devices"][0]["online"], false);

        // 5. Client disconnects & reconnects using saved token (no code) -> succeeds & receives cached summary
        client.disconnect("peer-mac").expect("disconnect");
        let _ = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-status" && val["status"] == "off"
            })
            .await;

        client
            .connect_with_sink("peer-mac", &ws_url, client_sink.clone())
            .await
            .expect("reconnect");
        let _ = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-status"
                    && val["peerId"] == "peer-mac"
                    && val["status"] == "online"
            })
            .await;
        // Cached summary is sent automatically right after auth-ok
        let (_, cached_frame) = client_events
            .wait_for(3000, |ev, val| {
                ev == "peer-client-frame"
                    && val["peerId"] == "peer-mac"
                    && val["frame"]["type"] == "state.summary"
            })
            .await;
        assert_eq!(cached_frame["frame"]["summary"], summary);

        // 6. Host revokes device -> client disconnected & subsequent reconnect gets auth-error
        let revoke_status = host.revoke_device(&device_id).expect("revoke device");
        assert!(revoke_status["devices"].as_array().unwrap().is_empty());

        // Client detects disconnect, retries once (or reconnects manually), and receives auth-error.
        // Force an immediate reconnect so the test does not have to wait for backoff!
        client.disconnect("peer-mac").expect("disconnect after revoke");
        client
            .connect_with_sink("peer-mac", &ws_url, client_sink.clone())
            .await
            .expect("attempt reconnect after revoke");

        let (_, auth_err_ev) = client_events
            .wait_for(5000, |ev, val| {
                ev == "peer-client-status"
                    && val["peerId"] == "peer-mac"
                    && val["status"] == "auth-error"
            })
            .await;
        assert!(auth_err_ev["error"].as_str().unwrap_or("").len() > 0);

        let status_map = client.status();
        assert_eq!(status_map["peer-mac"]["status"], "auth-error");

        // Cleanup
        client.remove("peer-mac").expect("remove peer");
        let after_remove = load_peer_client_tokens(&client_tokens_path);
        assert!(!after_remove.peers.contains_key("peer-mac"));
        host.stop().await.expect("host stop");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wrong_pair_code_rejected_and_max_attempts_invalidates_code() {
        let dir = make_temp_dir("bad-code");
        let host_store_path = dir.join("peer-host-clients.json");
        let client_tokens_path = dir.join("peer-client-tokens.json");

        let (_host_events, host_sink) = EventCollector::new();
        let (_client_events, client_sink) = EventCollector::new();

        let host = PeerHostState::new_for_test(
            host_store_path.clone(),
            "/tmp/host-root".to_string(),
            host_sink.clone(),
        );
        let client = PeerClientState::new_for_test(client_tokens_path.clone(), client_sink.clone());

        let host_status = host
            .start_with_sink("loopback", 0, None, host_sink.clone())
            .await
            .expect("host start");
        let port = host_status["port"].as_u64().unwrap() as u16;
        let ws_url = format!("ws://127.0.0.1:{port}/ws");

        let pair_info = host.pair_create().expect("create pair code");
        let real_code = pair_info["code"].as_str().unwrap().to_string();
        let wrong_code = if real_code == "000000" {
            "999999"
        } else {
            "000000"
        };

        // Exhaust MAX_PAIR_ATTEMPTS with wrong code
        for attempt in 1..=MAX_PAIR_ATTEMPTS {
            let err = client
                .pair_with_sink("peer-x", &ws_url, wrong_code, Some("Attacker"), client_sink.clone())
                .await
                .expect_err("wrong code must fail");
            if attempt < MAX_PAIR_ATTEMPTS {
                assert!(err.contains("正しくありません"), "unexpected err on attempt {attempt}: {err}");
            } else {
                assert!(err.contains("上限"), "unexpected err on final attempt: {err}");
            }
        }

        // Now even the real code must be rejected because the pair record was invalidated!
        let err_after = client
            .pair_with_sink("peer-x", &ws_url, &real_code, Some("Legit"), client_sink.clone())
            .await
            .expect_err("real code must be rejected after max attempts exceeded");
        assert!(err_after.contains("有効な接続コードがありません"), "unexpected err: {err_after}");

        // Status should also show pairInfo: null
        assert!(host.status()["pairInfo"].is_null());

        host.stop().await.expect("host stop");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn discover_endpoint_and_same_user_auto_pair() {
        let dir = make_temp_dir("discover-autopair");
        let host_store_path = dir.join("peer-host-clients.json");
        let client_tokens_path = dir.join("peer-client-tokens.json");

        let (_host_events, host_sink) = EventCollector::new();
        let (_client_events, client_sink) = EventCollector::new();

        let host = PeerHostState::new_for_test(
            host_store_path.clone(),
            "/tmp/host-root".to_string(),
            host_sink.clone(),
        );
        let client = PeerClientState::new_for_test(client_tokens_path.clone(), client_sink.clone());

        let host_status = host
            .start_with_sink("loopback", 0, None, host_sink.clone())
            .await
            .expect("host start");
        let port = host_status["port"].as_u64().unwrap() as u16;
        let ws_url = format!("ws://127.0.0.1:{port}/ws");

        // 1. HTTP /aurqis-discover returns identity with autoPairSameUser=false by default
        let probe1 = probe_aurqis_host("127.0.0.1", port)
            .await
            .expect("discover probe succeeds");
        assert_eq!(probe1["app"], "aurqis2");
        assert_eq!(probe1["pairingCodeActive"], false);
        assert_eq!(probe1["autoPairSameUser"], false);

        // 2. Auto-pair rejected while disabled on Host
        let err_disabled = client
            .auto_pair_with_sink("peer-auto", &ws_url, Some("MyMac"), client_sink.clone())
            .await
            .expect_err("auto pair must fail when disabled");
        assert!(err_disabled.contains("無効"), "unexpected err: {err_disabled}");

        // 3. Enable auto-pair, but verifier rejects (different user / loopback)
        let st_on = host.set_auto_pair_same_user(true);
        assert_eq!(st_on["autoPairSameUser"], true);
        let probe2 = probe_aurqis_host("127.0.0.1", port)
            .await
            .expect("discover probe after toggle");
        assert_eq!(probe2["autoPairSameUser"], true);

        host.set_same_user_verifier_for_test(Arc::new(|_ip| Ok(None)));
        let err_mismatch = client
            .auto_pair_with_sink("peer-auto", &ws_url, Some("OtherUser"), client_sink.clone())
            .await
            .expect_err("auto pair must fail when verifier returns None");
        assert!(
            err_mismatch.contains("同じ Tailscale アカウント"),
            "unexpected err: {err_mismatch}"
        );

        // 4. Verifier confirms same Tailscale user -> one-click pair succeeds and persists token
        host.set_same_user_verifier_for_test(Arc::new(|_ip| Ok(Some("my-macbook".to_string()))));
        let ok_res = client
            .auto_pair_with_sink("peer-auto", &ws_url, Some("MyMacBook"), client_sink.clone())
            .await
            .expect("auto pair should succeed for verified same user");
        let dev_id = ok_res["deviceId"].as_str().unwrap().to_string();
        assert!(!dev_id.is_empty());

        let saved_tokens = load_peer_client_tokens(&client_tokens_path);
        assert!(saved_tokens.peers.contains_key("peer-auto"));
        let saved_host = load_peer_host_store(&host_store_path);
        assert!(saved_host.clients.contains_key(&dev_id));

        // 5. Disconnect and reconnect with persisted token (normal token auth)
        client.disconnect("peer-auto").expect("disconnect");
        client
            .connect_with_sink("peer-auto", &ws_url, client_sink.clone())
            .await
            .expect("reconnect after auto-pair");

        client.disconnect("peer-auto").expect("final disconnect");
        host.stop().await.expect("host stop");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cached_frames_tracks_current_generation_avatars_and_summary() {
        let dir = make_temp_dir("cached-frames");
        let (events, sink) = (EventCollector::new().1, EventCollector::new().1);
        drop(events);
        let client = PeerClientState::new_for_test(dir.join("tokens.json"), sink);
        {
            let mut inner = client.inner.lock().unwrap();
            inner.peers.insert(
                "peer-1".to_string(),
                ManagedPeer {
                    url: "ws://127.0.0.1:18420/ws".to_string(),
                    status: "online".to_string(),
                    error: None,
                    host: None,
                    latest_summary: None,
                    latest_avatars: None,
                    tx: None,
                    cancel_tx: None,
                    task: None,
                    generation: 2,
                    pending_rpcs: HashMap::new(),
                },
            );
        }

        // Stale generation frames must be ignored.
        cache_incoming_frame_if_current(
            &client.inner,
            "peer-1",
            1,
            &json!({
                "type": "avatars.data",
                "avatars": { "claude-code": "data:image/png;base64,STALE" },
                "frames": {}
            }),
        );
        assert_eq!(client.cached_frames(), json!({}));

        // Current generation summary and avatars are captured cleanly.
        cache_incoming_frame_if_current(
            &client.inner,
            "peer-1",
            2,
            &json!({
                "type": "state.summary",
                "summary": { "projects": [], "chats": [], "agents": [] }
            }),
        );
        cache_incoming_frame_if_current(
            &client.inner,
            "peer-1",
            2,
            &json!({
                "type": "avatars.data",
                "avatars": { "claude-code": "data:image/png;base64,FRESH" },
                "frames": { "claude-code": { "scale": 1.2, "x": 0, "y": 0 } }
            }),
        );

        let cached = client.cached_frames();
        assert_eq!(
            cached["peer-1"]["avatars"]["claude-code"],
            "data:image/png;base64,FRESH"
        );
        assert_eq!(cached["peer-1"]["frames"]["claude-code"]["scale"], 1.2);
        assert!(cached["peer-1"]["summary"].is_object());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn decision_sync_rpc_roundtrip_and_frontend_guard() {
        assert!(is_frontend_blocked_rpc("decision_sync_export"));
        assert!(is_frontend_blocked_rpc("decision_sync_import"));
        assert!(!is_frontend_blocked_rpc("git_status"));

        let dir = make_temp_dir("decision-sync-rpc");
        let host_creds_path = dir.join("host-decision.json");
        let worktrees = Arc::new(Mutex::new(HashMap::new()));
        let synced_events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let synced_events_cb = synced_events.clone();

        let (host, client, _, _, _) = paired_rpc_host(&dir).await;
        host.set_rpc_handler(
            crate::peer_rpc::PeerRpcBackend::new(worktrees, dir.join("attachments"))
                .with_decision_sync(
                    host_creds_path.clone(),
                    Some(Arc::new(move |payload| {
                        synced_events_cb.lock().unwrap().push(payload);
                    })),
                )
                .handler(),
        );

        // 1. Push (import) decision credentials to host
        let import_res = client
            .rpc(
                "peer",
                "decision_sync_import",
                json!({
                    "selectedAdapter": "clef-flash",
                    "credentials": {
                        "clef-flash": {
                            "accountId": "acc-999",
                            "apiKey": "cf-live-secret"
                        }
                    },
                    "fromHostName": "WinPC"
                }),
                Some(5000),
            )
            .await
            .unwrap();
        assert_eq!(import_res["ok"], true);
        assert_eq!(import_res["selectedAdapter"], "clef-flash");
        assert_eq!(import_res["syncedKeys"], 2);
        assert_eq!(synced_events.lock().unwrap().len(), 1);
        assert_eq!(synced_events.lock().unwrap()[0]["fromHostName"], "WinPC");

        // 2. Pull (export) decision credentials back from host
        let export_res = client
            .rpc(
                "peer",
                "decision_sync_export",
                json!({ "adapterId": null }),
                Some(5000),
            )
            .await
            .unwrap();
        assert_eq!(export_res["selectedAdapter"], "clef-flash");
        assert_eq!(export_res["credentials"]["clef-flash"]["accountId"], "acc-999");
        assert_eq!(export_res["credentials"]["clef-flash"]["apiKey"], "cf-live-secret");

        client.disconnect("peer").unwrap();
        host.stop().await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
