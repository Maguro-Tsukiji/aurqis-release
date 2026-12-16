//! `aurqis2 serve`: AURQIS without a visible window, for servers that are used
//! from another AURQIS or a phone. `aurqis2 pair` asks the running server for a
//! new connection code.
//!
//! The window still exists, because the conversation logic runs in it. It stays
//! hidden on Windows and macOS. On Linux it is drawn to a private virtual
//! display, so the machine needs no desktop.

use crate::peer_host::PeerHostState;
use crate::peer_protocol::DEFAULT_PEER_PORT;
use serde_json::{json, Value};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const START_TIMEOUT: Duration = Duration::from_secs(90);
const PAIR_TIMEOUT: Duration = Duration::from_secs(10);
const USAGE: &str = "\
AURQIS

Usage:
  aurqis2                 Open the app
  aurqis2 serve [options] Run without a window, for use from another AURQIS or a phone
  aurqis2 pair            Print a new connection code for the running server

Options for serve:
  --bind <loopback|tailnet|all>  Who can connect (default: loopback, for SSH)
  --port <number>                Port to listen on (default: 18420)";

#[derive(Debug, Clone, PartialEq)]
pub struct Options {
    bind_mode: &'static str,
    port: u16,
}

#[derive(Debug, PartialEq)]
pub enum Command {
    App,
    Serve(Options),
    Pair,
    Help,
}

/// Only the first argument selects a command. Anything else opens the app, as
/// the operating system may pass arguments of its own.
pub fn parse(args: &[String]) -> Result<Command, String> {
    let Some((first, rest)) = args.split_first() else { return Ok(Command::App) };
    match first.as_str() {
        "serve" => {}
        "pair" if rest.is_empty() => return Ok(Command::Pair),
        "pair" => return Err(format!("unknown option: {}", rest[0])),
        "help" | "--help" | "-h" => return Ok(Command::Help),
        _ => return Ok(Command::App),
    }
    let mut options = Options { bind_mode: "loopback", port: DEFAULT_PEER_PORT };
    let mut rest = rest.iter();
    while let Some(arg) = rest.next() {
        let (name, inline) = match arg.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (arg.as_str(), None),
        };
        if matches!(name, "--help" | "-h") {
            return Ok(Command::Help);
        }
        if !matches!(name, "--bind" | "--port") {
            return Err(format!("unknown option: {arg}"));
        }
        let value = inline
            .or_else(|| rest.next().map(String::as_str))
            .ok_or_else(|| format!("{name} needs a value"))?;
        if name == "--port" {
            options.port = value.parse().ok().filter(|p| *p > 0).ok_or_else(|| format!("invalid port: {value}"))?;
        } else {
            options.bind_mode = match value {
                "loopback" => "loopback",
                "tailnet" => "tailnet",
                "all" => "all",
                _ => return Err(format!("invalid --bind value: {value}")),
            };
        }
    }
    Ok(Command::Serve(options))
}

static OPTIONS: OnceLock<Options> = OnceLock::new();
static REPORTED: AtomicBool = AtomicBool::new(false);

pub fn active() -> bool {
    OPTIONS.get().is_some()
}

/// Handles the command line. Returns only when the app has to start.
pub fn begin(identifier: &str) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = parse(&args);
    if command != Ok(Command::App) {
        attach_console();
    }
    // The same folder as Tauri's app_data_dir, which needs a running app.
    let data_dir = dirs::data_dir().map(|dir| dir.join(identifier));
    match command {
        Ok(Command::App) => {
            if hold_data_dir(data_dir.as_deref(), false).is_err() {
                rfd::MessageDialog::new()
                    .set_title("AURQIS")
                    .set_description("AURQIS は画面なし（aurqis2 serve）で動作中です。終了してから開いてください。\n\nAURQIS is running without a window (aurqis2 serve). Stop it before opening the app.")
                    .show();
                std::process::exit(1);
            }
        }
        Ok(Command::Help) => {
            println!("{USAGE}");
            std::process::exit(0);
        }
        Ok(Command::Pair) => {
            let result = data_dir
                .ok_or_else(|| "cannot find the data folder".to_string())
                .and_then(|dir| request_pair_code(&dir, PAIR_TIMEOUT));
            match result {
                Ok(info) => {
                    println!("{}", pair_text(&info));
                    std::process::exit(0);
                }
                Err(error) => fail(&error),
            }
        }
        Ok(Command::Serve(options)) => {
            if let Err(error) = hold_data_dir(data_dir.as_deref(), true) {
                fail(&format!("{error}. Close it first."));
            }
            #[cfg(target_os = "linux")]
            if let Err(error) = display::start() {
                fail(&error);
            }
            let _ = OPTIONS.set(options);
        }
        Err(error) => {
            eprintln!("aurqis2: {error}\n\n{USAGE}");
            std::process::exit(2);
        }
    }
}

fn fail(error: &str) -> ! {
    eprintln!("aurqis2: {error}");
    std::process::exit(1);
}

/// Windows release builds have no console of their own, so print to the one
/// they were started from. That also makes Ctrl+C reach this process. Output
/// that was redirected stays redirected.
fn attach_console() {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Console::{AttachConsole, GetStdHandle, SetStdHandle, ATTACH_PARENT_PROCESS, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE};
        let redirected = [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE].map(|id| (id, GetStdHandle(id)));
        AttachConsole(ATTACH_PARENT_PROCESS);
        for (id, handle) in redirected.into_iter().filter(|(_, handle)| !handle.is_null()) {
            SetStdHandle(id, handle);
        }
    }
}

/// The server and the app share one saved state, so they must not run together.
/// Several app windows may, as before: they hold the lock jointly.
fn lock_data_dir(data_dir: &Path, exclusive: bool) -> Result<Option<File>, String> {
    let _ = std::fs::create_dir_all(data_dir);
    let Ok(file) = OpenOptions::new().create(true).truncate(false).write(true).open(data_dir.join("running.lock")) else {
        return Ok(None); // No lock file, no protection; never a reason not to start.
    };
    let locked = if exclusive { file.try_lock() } else { file.try_lock_shared() };
    match locked {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Err("AURQIS is already running with the same data".to_string()),
        Err(std::fs::TryLockError::Error(_)) => Ok(None),
    }
}

/// Holds the lock until the process ends. Taken before any window exists, as a
/// window would load and save the shared state.
fn hold_data_dir(data_dir: Option<&Path>, exclusive: bool) -> Result<(), String> {
    if let Some(dir) = data_dir {
        std::mem::forget(lock_data_dir(dir, exclusive)?);
    }
    Ok(())
}

/// Runs in the app's setup.
pub fn setup(app: &AppHandle, data_dir: &Path) {
    if !active() {
        return;
    }
    let _ = std::fs::remove_file(request_path(data_dir));
    std::thread::spawn(|| {
        std::thread::sleep(START_TIMEOUT);
        if !REPORTED.load(Ordering::SeqCst) {
            fail("the server did not start in time");
        }
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        stop_signal().await;
        // Lets the window save what it still holds in memory.
        let _ = app.emit("serve-stopping", ());
        tokio::time::sleep(Duration::from_millis(800)).await;
        app.exit(0);
    });
}

async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = terminate.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            return;
        }
    }
    if tokio::signal::ctrl_c().await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// How to share in server mode, or null in the app.
#[tauri::command]
pub fn serve_options() -> Option<Value> {
    OPTIONS.get().map(|o| json!({ "bindMode": o.bind_mode, "port": o.port }))
}

/// The window reports that sharing started, or why it did not.
#[tauri::command]
pub async fn serve_report(app: AppHandle, error: Option<String>) -> Result<(), String> {
    if !active() || REPORTED.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    if let Some(error) = error {
        eprintln!("aurqis2: {error}");
        app.exit(1);
        return Ok(());
    }
    let host = app.state::<PeerHostState>().inner().clone();
    let status = host.status();
    println!("AURQIS is running on {}:{}", status["bindAddr"].as_str().unwrap_or("?"), status["port"]);
    if status["devices"].as_array().is_some_and(|d| !d.is_empty()) {
        println!("To connect another device, run: aurqis2 pair");
    } else {
        println!("{}", pair_text(&host.pair_create_async().await?));
    }
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if let Some(reply) = take_request(&data_dir) {
                let info = host.pair_create_async().await.unwrap_or_else(|error| json!({ "error": error }));
                let _ = crate::secrets::write_secret_file(&reply, info.to_string().as_bytes());
            }
        }
    });
    Ok(())
}

fn pair_text(info: &Value) -> String {
    let text = |key: &str| info[key].as_str().unwrap_or("").to_string();
    let uri = text("uri");
    let loopback = uri.contains("://127.0.0.1");
    let mut lines = vec![format!("Connection code: {} (valid for a few minutes, one device)", text("code"))];
    if loopback {
        let port = uri.split("127.0.0.1:").nth(1).and_then(|s| s.split(['?', '/']).next()).unwrap_or("");
        let port = if port == DEFAULT_PEER_PORT.to_string() { String::new() } else { format!("/{port}") };
        lines.push(format!("Connect to:      ssh://<user>@<this server>{port}"));
    } else {
        lines.push(format!("Connect to:      {}", text("wsUrl")));
        lines.push(format!("Or paste:        {uri}"));
    }
    lines.join("\n")
}

// `aurqis2 pair` and the server talk through two files in the data folder,
// which only its owner can use. The request names the file for the answer.

fn request_path(data_dir: &Path) -> PathBuf {
    data_dir.join("serve-pair.request")
}

fn reply_path(data_dir: &Path, id: u32) -> PathBuf {
    data_dir.join(format!("serve-pair.{id}.json"))
}

fn take_request(data_dir: &Path) -> Option<PathBuf> {
    let path = request_path(data_dir);
    let id = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    Some(reply_path(data_dir, id.trim().parse().ok()?))
}

fn request_pair_code(data_dir: &Path, timeout: Duration) -> Result<Value, String> {
    let none = "no running server answered. Start one with: aurqis2 serve";
    if !data_dir.is_dir() {
        return Err(none.to_string());
    }
    let id = std::process::id();
    let reply = reply_path(data_dir, id);
    let _ = std::fs::remove_file(&reply);
    crate::secrets::write_secret_file(&request_path(data_dir), id.to_string().as_bytes())?;
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
        let Ok(raw) = std::fs::read_to_string(&reply) else { continue };
        let _ = std::fs::remove_file(&reply);
        let info: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        return match info["error"].as_str() {
            Some(error) => Err(error.to_string()),
            None => Ok(info),
        };
    }
    let _ = std::fs::remove_file(request_path(data_dir));
    Err(none.to_string())
}

/// One X authority entry that is valid for any display of this machine.
#[cfg(any(target_os = "linux", test))]
fn xauthority(cookie: &[u8; 16]) -> Vec<u8> {
    const FAMILY_WILD: u16 = 0xffff;
    let mut out = FAMILY_WILD.to_be_bytes().to_vec();
    for field in [&b""[..], b"", b"MIT-MAGIC-COOKIE-1", cookie] {
        out.extend((field.len() as u16).to_be_bytes());
        out.extend(field);
    }
    out
}

#[cfg(target_os = "linux")]
mod display {
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    /// Starts a virtual display that only this process can open. A display that
    /// happens to exist (such as one forwarded by SSH) would end with its session.
    pub fn start() -> Result<(), String> {
        let mut cookie = [0u8; 16];
        getrandom::getrandom(&mut cookie).map_err(|e| e.to_string())?;
        let base = std::env::var_os("XDG_RUNTIME_DIR").map(std::path::PathBuf::from).filter(|p| p.is_dir());
        let auth = base.unwrap_or_else(std::env::temp_dir).join(format!("aurqis2-{:016x}.xauth", u64::from_ne_bytes(cookie[..8].try_into().unwrap()) ^ std::process::id() as u64));
        crate::secrets::write_secret_file(&auth, &super::xauthority(&cookie))?;
        let mut server = Command::new("Xvfb")
            .args(["-displayfd", "1", "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-terminate", "-auth"])
            .arg(&auth)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            // Ctrl+C must reach AURQIS only: it still needs the display to save and quit.
            .process_group(0)
            .spawn()
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => "Xvfb is required. Install it with: sudo apt install xvfb (Debian, Ubuntu) or sudo dnf install xorg-x11-server-Xvfb (Fedora)".to_string(),
                _ => format!("cannot start Xvfb: {e}"),
            })?;
        let mut number = String::new();
        if let Some(stdout) = server.stdout.take() {
            let _ = BufReader::new(stdout).read_line(&mut number);
        }
        let number: u32 = number.trim().parse().map_err(|_| {
            let _ = server.kill();
            "Xvfb did not start".to_string()
        })?;
        // Still single-threaded here: nothing else reads the environment yet.
        std::env::set_var("DISPLAY", format!(":{number}"));
        std::env::set_var("XAUTHORITY", &auth);
        std::env::set_var("GDK_BACKEND", "x11");
        std::env::remove_var("WAYLAND_DISPLAY");
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(line: &str) -> Result<Command, String> {
        parse(&line.split_whitespace().map(str::to_string).collect::<Vec<_>>())
    }

    #[test]
    fn the_command_line_selects_a_mode() {
        let serve = |bind_mode, port| Ok(Command::Serve(Options { bind_mode, port }));
        assert_eq!(run(""), Ok(Command::App));
        assert_eq!(run("--some-os-flag serve"), Ok(Command::App));
        assert_eq!(run("pair"), Ok(Command::Pair));
        assert_eq!(run("--help"), Ok(Command::Help));
        // Reachable from this machine only, unless asked otherwise.
        assert_eq!(run("serve"), serve("loopback", DEFAULT_PEER_PORT));
        assert_eq!(run("serve --bind tailnet --port=9000"), serve("tailnet", 9000));
        for bad in ["serve --port 0", "serve --port", "serve --bind everyone", "serve --prot 1", "pair now"] {
            assert!(run(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_server_and_the_app_do_not_share_data() {
        let dir = tempfile::tempdir().unwrap();
        let app = lock_data_dir(dir.path(), false).unwrap();
        let second_app = lock_data_dir(dir.path(), false).unwrap();
        assert!(app.is_some() && second_app.is_some());
        assert!(lock_data_dir(dir.path(), true).is_err());
        drop((app, second_app));
        let server = lock_data_dir(dir.path(), true).unwrap();
        assert!(server.is_some());
        assert!(lock_data_dir(dir.path(), false).is_err());
    }

    #[test]
    fn pair_gets_its_answer_from_the_server() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_path_buf();
        let server = std::thread::spawn(move || loop {
            if let Some(reply) = take_request(&data) {
                crate::secrets::write_secret_file(&reply, br#"{"code":"123456"}"#).unwrap();
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        });
        assert_eq!(request_pair_code(dir.path(), Duration::from_secs(5)).unwrap()["code"], "123456");
        server.join().unwrap();
        assert!(request_pair_code(dir.path(), Duration::from_millis(150)).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "nothing is left behind");
    }

    #[test]
    fn pair_text_says_how_to_connect() {
        let local = pair_text(&json!({ "code": "123456", "uri": "aurqis://127.0.0.1:18420?code=123456", "wsUrl": "ws://127.0.0.1:18420/ws" }));
        assert!(local.contains("123456") && local.ends_with("ssh://<user>@<this server>"), "{local}");
        let other_port = pair_text(&json!({ "code": "1", "uri": "aurqis://127.0.0.1:9000?code=1" }));
        assert!(other_port.ends_with("<this server>/9000"), "{other_port}");
        let tailnet = pair_text(&json!({ "code": "1", "uri": "aurqis://box:18420?code=1", "wsUrl": "ws://box:18420/ws" }));
        assert!(tailnet.contains("ws://box:18420/ws") && !tailnet.contains("ssh://"), "{tailnet}");
    }

    #[test]
    fn xauthority_has_the_format_x_servers_read() {
        let entry = xauthority(&[7; 16]);
        assert_eq!(entry[..6], [0xff, 0xff, 0, 0, 0, 0]);
        assert_eq!(entry[6..8], [0, 18]);
        assert_eq!(&entry[8..26], b"MIT-MAGIC-COOKIE-1");
        assert_eq!(entry[26..28], [0, 16]);
        assert_eq!(entry[28..], [7; 16]);
    }
}
