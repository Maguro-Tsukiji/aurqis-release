use crate::windows_page_title::{Navigation, Snapshot};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    ffi::c_void,
    fs::File,
    io::{BufRead, BufReader, Read, Write},
    mem::ManuallyDrop,
    net::TcpListener,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle},
        process::CommandExt,
    },
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewWindow, WindowEvent};
use tokio::{
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{Request, Response},
        Message,
    },
};

extern "C" {
    fn aurqis_cef_subprocess() -> i32;
    fn aurqis_pane_worker(
        parent: *mut c_void,
        parent_pid: u32,
        page: *const u16,
        report: extern "C" fn(
            *mut c_void,
            *const u16,
            usize,
            *const u16,
            usize,
            *const u16,
            usize,
            i64,
        ),
        reply: extern "C" fn(*mut c_void, *const u8, usize),
        context: *mut c_void,
    ) -> i32;
    fn aurqis_pane_metadata_writer(process: *mut c_void, writer: *mut c_void) -> *mut c_void;
    fn aurqis_pane_container(parent: *mut c_void) -> *mut c_void;
    fn aurqis_pane_bounds(hwnd: *mut c_void, l: i32, t: i32, r: i32, b: i32, visible: bool)
        -> bool;
    fn aurqis_pane_destroy(hwnd: *mut c_void);
    fn aurqis_pane_job(process: *mut c_void) -> *mut c_void;
    fn aurqis_pane_kill(job: *mut c_void);
    fn aurqis_pane_drain_job(job: *mut c_void);
    fn aurqis_pane_release_job(job: *mut c_void);
}

const WORKER: &str = "--aurqis-underlay-worker";
const EVENT: &str = "windows-underlay-state";

extern "C" fn write_title(
    context: *mut c_void,
    title: *const u16,
    title_len: usize,
    url: *const u16,
    url_len: usize,
    original: *const u16,
    original_len: usize,
    committed: i64,
) {
    // The v1 worker supplies slices valid for this CEF UI-thread callback.
    let text = |ptr, len| String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(ptr, len) });
    if let Some(snapshot) = Snapshot::new(
        text(title, title_len),
        &text(url, url_len),
        &text(original, original_len),
        committed,
    ) {
        let pipe = unsafe { &mut *context.cast::<File>() };
        if let Ok(mut line) = serde_json::to_vec(&snapshot) {
            line.push(b'\n');
            let _ = pipe.write_all(&line);
        }
    }
}

// DevTools results share the metadata pipe. Titles never start with this key.
const DEVTOOLS_PREFIX: &str = "{\"devtools\":";

extern "C" fn write_devtools(context: *mut c_void, message: *const u8, len: usize) {
    let message = unsafe { std::slice::from_raw_parts(message, len) };
    if message.contains(&b'\n') {
        return; // Chromium escapes newlines in JSON. Never split one result into two lines.
    }
    let pipe = unsafe { &mut *context.cast::<File>() };
    let line = [DEVTOOLS_PREFIX.as_bytes(), message, b"}\n"].concat();
    let _ = pipe.write_all(&line);
}

/// Reads the first stdin line without buffering past it: the rest of the
/// stream carries DevTools calls for the native message loop.
fn bootstrap_line() -> std::io::Result<String> {
    let mut input =
        ManuallyDrop::new(unsafe { File::from_raw_handle(std::io::stdin().as_raw_handle()) });
    let mut line = Vec::new();
    let mut byte = [0u8];
    while input.read(&mut byte)? == 1 && byte[0] != b'\n' && line.len() < 64 * 1024 {
        line.push(byte[0]);
    }
    String::from_utf8(line).map_err(std::io::Error::other)
}

pub fn subprocess() -> Option<i32> {
    let code = unsafe { aurqis_cef_subprocess() };
    if code >= 0 {
        return Some(code);
    }
    if !std::env::args_os().skip(1).any(|arg| arg == WORKER) {
        return None;
    }
    // The capability never appears on the process command line. The parent
    // assigns our kill-on-close Job Object before releasing this bootstrap.
    let Ok(params) = bootstrap_line() else {
        return Some(1);
    };
    let Ok((parent, parent_pid, page, writer)) =
        serde_json::from_str::<(usize, u32, String, usize)>(&params)
    else {
        return Some(1);
    };
    let wide: Vec<_> = page.encode_utf16().chain(Some(0)).collect();
    let mut pipe = unsafe { File::from_raw_handle(writer as _) };
    Some(unsafe {
        aurqis_pane_worker(
            parent as _,
            parent_pid,
            wide.as_ptr(),
            write_title,
            write_devtools,
            (&mut pipe as *mut File).cast(),
        )
    })
}

struct Job(usize);
impl Drop for Job {
    fn drop(&mut self) {
        unsafe { aurqis_pane_release_job(self.0 as _) }
    }
}

type Edges = [i32; 4];

struct Pane {
    container: usize,
    bounds: Edges,
    /// Feeds the thread that owns the worker's stdin. Dropping it closes stdin.
    control: Option<std::sync::mpsc::Sender<String>>,
    replies: HashMap<u64, oneshot::Sender<Value>>,
    next_call: u64,
    navigation: Navigation,
    commands: mpsc::UnboundedSender<String>,
    relay: tauri::async_runtime::JoinHandle<()>,
    job: Arc<Job>,
}
impl Pane {
    fn position(&self, visible: bool) -> Result<(), String> {
        let [l, t, r, b] = self.bounds;
        if unsafe { aurqis_pane_bounds(self.container as _, l, t, r, b, visible) } {
            Ok(())
        } else {
            Err("Cannot position Windows browser pane".into())
        }
    }

    fn stop(&mut self) {
        if self.control.is_none() {
            return;
        }
        let _ = self.position(false);
        self.control.take(); // EOF asks the worker to drain the SDK before quitting.
        self.replies.clear(); // Wakes callers that still wait for a DevTools result.
        let job = Arc::downgrade(&self.job);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(10)).await;
            if let Some(job) = job.upgrade() {
                unsafe { aurqis_pane_kill(job.0 as _) }
            }
        });
    }
}
impl Drop for Pane {
    fn drop(&mut self) {
        self.relay.abort();
        unsafe { aurqis_pane_destroy(self.container as _) }
    }
}

#[derive(Default)]
struct Host {
    panes: HashMap<u64, Pane>,
    visible: Option<u64>,
    exit: Option<Exit>,
}
#[derive(Copy, Clone)]
enum Exit {
    Window,
    Process(i32),
}

thread_local! { static HOST: RefCell<Host> = RefCell::default(); }

fn emit(app: &AppHandle, event: Value) {
    let _ = app.emit_to("main", EVENT, event);
}

fn stop_all() {
    HOST.with_borrow_mut(|host| {
        host.visible = None;
        for pane in host.panes.values_mut() {
            pane.stop();
        }
    });
}

pub fn main_page_started() {
    stop_all();
}

fn finished(app: &AppHandle, id: u64, status: String) {
    let (pane, exit) = HOST.with_borrow_mut(|host| {
        let pane = host.panes.remove(&id);
        if host.visible == Some(id) {
            host.visible = None;
        }
        let exit = if host.panes.is_empty() {
            host.exit.take()
        } else {
            None
        };
        (pane, exit)
    });
    let Some(pane) = pane else { return };
    if pane.control.is_some() {
        emit(
            app,
            json!({"version":1,"type":"pane.error","session":id,"message":status}),
        );
    }
    drop(pane);
    emit(app, json!({"version":1,"type":"pane.closed","session":id}));
    match exit {
        Some(Exit::Window) => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.close();
            }
        }
        Some(Exit::Process(code)) => app.exit(code),
        None => {}
    }
}

fn dispatch(
    app: &AppHandle,
    id: u64,
    job: &Arc<Job>,
    event: Value,
    disconnected: bool,
) -> Result<(), String> {
    let ui = app.clone();
    let source = job.clone();
    app.run_on_main_thread(move || {
        HOST.with_borrow_mut(|host| {
            let Some(pane) = host.panes.get_mut(&id) else {
                return;
            };
            if !Arc::ptr_eq(&source, &pane.job) || pane.control.is_none() {
                return;
            }
            let closed = event["type"] == "pane.closed";
            if !closed {
                emit(&ui, event);
            }
            if closed || disconnected {
                pane.stop();
                if host.visible == Some(id) {
                    host.visible = None;
                }
            }
        })
    })
    .map_err(|e| e.to_string())
}

// Each local WebView2 has a single-use loopback capability. Its CEF page has
// no Tauri IPC. Only this worker's own lifecycle events can cross the relay.
async fn relay(
    id: u64,
    listener: TcpListener,
    path: String,
    mut commands: mpsc::UnboundedReceiver<String>,
    publish: impl Fn(Value) -> Result<(), String>,
) -> Result<(), String> {
    let listener = tokio::net::TcpListener::from_std(listener).map_err(|e| e.to_string())?;
    let mut socket = timeout(Duration::from_secs(30), async {
        loop {
            let (tcp, _) = listener.accept().await.map_err(|e| e.to_string())?;
            let check = |req: &Request, response: Response| {
                let origin = req.headers().get("origin").and_then(|h| h.to_str().ok());
                if req.uri().path() == path && matches!(origin, Some("null" | "file://")) {
                    Ok(response)
                } else {
                    Err(Response::builder().status(403).body(None).unwrap())
                }
            };
            if let Ok(Ok(socket)) =
                timeout(Duration::from_secs(2), accept_hdr_async(tcp, check)).await
            {
                return Ok::<_, String>(socket);
            }
        }
    })
    .await
    .map_err(|_| "Windows pane page did not connect".to_string())??;
    drop(listener);
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(data) => socket.send(Message::Text(data.into())).await.map_err(|e| e.to_string())?,
                None => return Ok(()),
            },
            received = socket.next() => match received {
                Some(Ok(Message::Text(data))) => {
                    let event: Value = serde_json::from_str(data.as_str()).map_err(|e| e.to_string())?;
                    if event["version"] != 1 || event["session"].as_u64() != Some(id) { continue; }
                    if matches!(event["type"].as_str(), Some("pane.ready" | "pane.error" | "pane.closed")) {
                        publish(event)?;
                    }
                }
                Some(Ok(Message::Close(_))) | None => return Err("Windows pane page disconnected".into()),
                Some(Err(e)) => return Err(e.to_string()),
                _ => {}
            }
        }
    }
}

fn start(window: &WebviewWindow, id: u64, bounds: Edges, legacy: bool) -> Result<Pane, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let page = exe
        .parent()
        .ok_or("Missing application directory")?
        .join("underlay-windows/index.html");
    if !page.is_file() {
        return Err(format!("Missing {}", page.display()));
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let mut token = [0u8; 32];
    getrandom::getrandom(&mut token).map_err(|e| e.to_string())?;
    let path = format!(
        "/{}",
        token.iter().map(|b| format!("{b:02x}")).collect::<String>()
    );
    let mut url = url::Url::from_file_path(page).map_err(|_| "Invalid local page path")?;
    url.set_fragment(Some(&format!(
        "ws://{}{path}",
        listener.local_addr().map_err(|e| e.to_string())?
    )));
    // v1 puts both its WebView2 and CEF profile under GetTempPathW(). Chromium
    // allows only one browser process per root cache. Never change the app's TMP.
    // Only the migrated default tab can reuse the v1 profile. The exclusive
    // lease also covers another app instance or a previous worker still draining.
    let legacy_lease = legacy
        .then(|| {
            std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .share_mode(0)
                .open(std::env::temp_dir().join("aurqis-underlay-default.lock"))
                .ok()
        })
        .flatten();
    let mut command = Command::new(&exe);
    let profile = if legacy_lease.is_none() {
        let dir = tempfile::Builder::new()
            .prefix("aurqis-pane-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        command.env("TMP", dir.path()).env("TEMP", dir.path());
        Some(dir)
    } else {
        None
    };
    let parent = window.hwnd().map_err(|e| e.to_string())?.0;
    let mut child = command
        .arg(WORKER)
        .current_dir(exe.parent().unwrap())
        .stdin(Stdio::piped())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .spawn()
        .map_err(|e| e.to_string())?;
    let raw_job = unsafe { aurqis_pane_job(child.as_raw_handle()) };
    if raw_job.is_null() {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Cannot isolate the Windows browser worker".into());
    }
    let job = Arc::new(Job(raw_job as usize));
    let (reader, writer) = std::io::pipe().map_err(|e| e.to_string())?;
    let child_writer =
        unsafe { aurqis_pane_metadata_writer(child.as_raw_handle(), writer.as_raw_handle()) };
    if child_writer.is_null() {
        return Err("Cannot attach Windows page metadata".into());
    }
    drop(writer);
    let container = unsafe { aurqis_pane_container(parent) };
    if container.is_null() {
        return Err("Cannot create Windows browser container".into());
    }
    let mut control = child.stdin.take().expect("worker stdin is piped");
    let init = json!([
        container as usize,
        std::process::id(),
        url.as_str(),
        child_writer as usize
    ]);
    if let Err(error) = writeln!(control, "{init}") {
        unsafe { aurqis_pane_destroy(container) };
        return Err(error.to_string());
    }
    let app = window.app_handle().clone();
    let (tx, rx) = mpsc::unbounded_channel();
    let relay_app = app.clone();
    let relay_job = job.clone();
    let relay = tauri::async_runtime::spawn(async move {
        let publish = |event| dispatch(&relay_app, id, &relay_job, event, false);
        if let Err(detail) = relay(id, listener, path, rx, publish).await {
            let error = json!({"version":1,"type":"pane.error","session":id,"message":detail});
            let _ = dispatch(&relay_app, id, &relay_job, error, true);
        }
    });
    // Writing from the UI thread could block on a worker that stopped reading.
    let (control_tx, control_rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        for call in control_rx {
            if writeln!(control, "{call}").is_err() {
                break;
            }
        }
    });
    let cleanup_job = job.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // This pipe has exactly one non-inheritable writer in the SDK worker.
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            if line.starts_with(DEVTOOLS_PREFIX) {
                deliver_reply(&app, id, &cleanup_job, &line);
                continue;
            }
            let Ok(sample) = serde_json::from_str::<Snapshot>(&line) else {
                continue;
            };
            let source = cleanup_job.clone();
            let ui = app.clone();
            let _ = app.run_on_main_thread(move || HOST.with_borrow_mut(|host| {
                let Some(pane) = host.panes.get_mut(&id) else { return };
                if !Arc::ptr_eq(&source, &pane.job) || pane.control.is_none() { return; }
                if let Some(navigation) = pane.navigation.accept(&sample) {
                    emit(&ui, json!({"version":1,"type":"pane.title","session":id,"navigation":navigation,"title":sample.title,"url":sample.url}));
                }
            }));
        }
        let status = match child.wait() {
            Ok(exit) => format!("Windows browser worker exited ({exit})"),
            Err(error) => error.to_string(),
        };
        // WebView2 and Chromium renderer processes can outlive their browser.
        // Wait for this job's handles to close before releasing/deleting its profile.
        unsafe { aurqis_pane_drain_job(cleanup_job.0 as _) };
        drop(legacy_lease);
        if let Some(dir) = profile {
            if let Err(error) = dir.close() {
                eprintln!("Windows pane profile cleanup: {}", error.kind());
            }
        }
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || finished(&ui, id, status));
    });
    Ok(Pane {
        container: container as _,
        bounds,
        control: Some(control_tx),
        replies: HashMap::new(),
        next_call: 1,
        navigation: Navigation::default(),
        commands: tx,
        relay,
        job,
    })
}

fn deliver_reply(app: &AppHandle, id: u64, job: &Arc<Job>, line: &str) {
    let Ok(mut message) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let reply = message["devtools"].take();
    let Some(call) = reply["id"].as_u64() else {
        return; // Protocol events are never requested.
    };
    let source = job.clone();
    let _ = app.run_on_main_thread(move || {
        HOST.with_borrow_mut(|host| {
            let Some(pane) = host.panes.get_mut(&id) else {
                return;
            };
            if Arc::ptr_eq(&source, &pane.job) {
                if let Some(waiting) = pane.replies.remove(&call) {
                    let _ = waiting.send(reply);
                }
            }
        })
    });
}

/// Sends one DevTools call to a pane and waits for its result.
pub async fn devtools(
    window: &WebviewWindow,
    session: u64,
    method: &'static str,
    params: Value,
    limit: Option<Duration>,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("Unexpected pane host".into());
    }
    let (tx, rx) = oneshot::channel();
    window
        .run_on_main_thread(move || {
            HOST.with_borrow_mut(|host| {
                let Some(pane) = host.panes.get_mut(&session) else {
                    return; // Dropping tx reports the missing pane.
                };
                let Some(control) = &pane.control else {
                    return;
                };
                let id = pane.next_call;
                pane.next_call += 1;
                let call = json!({"id": id, "method": method, "params": params});
                if control.send(call.to_string()).is_ok() {
                    pane.replies.insert(id, tx);
                }
            })
        })
        .map_err(|e| e.to_string())?;
    let reply = match limit {
        Some(limit) => timeout(limit, rx)
            .await
            .map_err(|_| "The browser page did not respond".to_string())?,
        None => rx.await,
    };
    let mut reply = reply.map_err(|_| "The browser tab is not available".to_string())?;
    if let Some(message) = reply["error"]["message"].as_str() {
        return Err(message.into());
    }
    Ok(reply["result"].take())
}

fn geometry(message: &Value) -> Result<Edges, String> {
    let number = |key: &str| {
        message[key]
            .as_f64()
            .ok_or_else(|| format!("Missing pane {key}"))
    };
    let (x, y, w, h, s) = (
        number("x")?,
        number("y")?,
        number("width")?,
        number("height")?,
        number("scale")?,
    );
    if w < 0.0 || h < 0.0 || s <= 0.0 {
        return Err("Invalid pane geometry".into());
    }
    let edges = [x * s, y * s, (x + w) * s, (y + h) * s];
    if edges.iter().any(|p| !(-1.0e8..=1.0e8).contains(p)) {
        return Err("Invalid pixel bounds".into());
    }
    Ok(edges.map(|p| p.round() as i32))
}

fn apply(window: &WebviewWindow, message: Value) -> Result<(), String> {
    if window.label() != "main" || message["version"] != 1 {
        return Err("Unexpected pane host or version".into());
    }
    let id = message["session"]
        .as_u64()
        .filter(|i| (1..=9_007_199_254_740_991).contains(i))
        .ok_or("Invalid session")?;
    let kind = message["type"].as_str().ok_or("Missing pane operation")?;
    if !matches!(
        kind,
        "pane.open" | "pane.resize" | "pane.navigate" | "pane.close"
    ) {
        return Err("Unsupported pane operation".into());
    }
    if matches!(kind, "pane.open" | "pane.navigate") {
        let url = url::Url::parse(message["url"].as_str().ok_or("Missing pane URL")?)
            .map_err(|e| e.to_string())?;
        if !matches!(url.scheme(), "https" | "http") {
            return Err("Expected HTTP(S) URL".into());
        }
    }
    let bounds = if matches!(kind, "pane.open" | "pane.resize") {
        Some(geometry(&message)?)
    } else {
        None
    };
    if kind == "pane.open" {
        if HOST.with_borrow(|h| h.exit.is_some()) {
            return Err("Windows pane is shutting down".into());
        }
        if HOST.with_borrow(|h| h.panes.contains_key(&id)) {
            return Ok(());
        }
        let pane = start(window, id, bounds.unwrap(), message["tabId"] == "default")?;
        HOST.with_borrow_mut(|host| host.panes.insert(id, pane));
    }
    HOST.with_borrow_mut(|host| {
        if !host.panes.get(&id).is_some_and(|p| p.control.is_some()) {
            return Ok(());
        }
        if let Some(edges) = bounds {
            let show = message["visible"].as_bool().unwrap_or(true)
                && edges[2] > edges[0]
                && edges[3] > edges[1];
            if show && host.visible != Some(id) {
                if let Some(old) = host.visible.and_then(|old| host.panes.get(&old)) {
                    if let Err(error) = old.position(false) {
                        // The new pane is still hidden. Release it if its open
                        // cannot be delivered, so a retry starts cleanly.
                        if kind == "pane.open" {
                            host.panes.get_mut(&id).unwrap().stop();
                        }
                        return Err(error);
                    }
                }
                host.visible = None;
            }
            let pane = host.panes.get_mut(&id).unwrap();
            pane.bounds = edges;
            if let Err(error) = pane.position(show) {
                pane.stop();
                return Err(error);
            }
            if show {
                host.visible = Some(id);
            } else if host.visible == Some(id) {
                host.visible = None;
            }
        }
        let pane = host.panes.get_mut(&id).unwrap();
        if kind == "pane.open" || kind == "pane.navigate" {
            let serial = message["navigation"].as_u64().unwrap_or(0);
            // CEF navigation-entry times are UTC microseconds since 1601.
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            let committed_after = 11_644_473_600_000_000 + now.as_micros() as i64;
            pane.navigation
                .begin(serial, message["url"].as_str().unwrap(), committed_after);
        }
        let sent = pane.commands.send(message.to_string());
        if kind == "pane.close" {
            pane.stop();
            if host.visible == Some(id) {
                host.visible = None;
            }
        } else if sent.is_err() {
            pane.stop();
            return Err("Windows pane page disconnected".into());
        }
        Ok(())
    })
}

#[tauri::command]
pub async fn windows_underlay(window: WebviewWindow, message: Value) -> Result<(), String> {
    let (tx, rx) = oneshot::channel();
    let main = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(apply(&main, message));
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "Windows pane UI thread stopped")?
}

pub fn on_event(event: &RunEvent) {
    let reason = match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { .. },
            ..
        } if label == "main" => Exit::Window,
        RunEvent::ExitRequested { code, .. } => Exit::Process(code.unwrap_or(0)),
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } if label == "main" => {
            stop_all();
            return;
        }
        RunEvent::Exit => {
            stop_all();
            return;
        }
        _ => return,
    };
    if HOST.with_borrow(|h| h.panes.is_empty()) {
        return;
    }
    match event {
        RunEvent::WindowEvent {
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => api.prevent_close(),
        RunEvent::ExitRequested { api, .. } => api.prevent_exit(),
        _ => {}
    }
    HOST.with_borrow_mut(|h| h.exit = Some(reason));
    stop_all();
}
