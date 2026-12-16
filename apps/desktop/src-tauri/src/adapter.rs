//! Process-type adapter host: spawns an adapter process and speaks the
//! AURQIS2 Adapter Protocol over stdio JSON-RPC (one JSON object per line).
//! Host -> adapter: JSON-RPC requests using the spec's method names.
//! Adapter -> host: JSON-RPC responses, plus events as notifications with
//! method "event" whose params are the event object itself (spec v1.2, §2).

use serde_json::{json, Value};
use std::collections::HashMap;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};

pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;
pub type ExitHook = Arc<dyn Fn(&Arc<AdapterProcess>) + Send + Sync>;

pub struct AdapterProcess {
    _child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
    next_id: AtomicU64,
}

impl AdapterProcess {
    /// Kill the adapter process (e.g. so it respawns with fresh
    /// credentials). Sessions reattach via the resume path.
    pub fn shutdown(&self) {
        let _ = self._child.lock().unwrap().kill();
    }
}

impl AdapterProcess {
    #[allow(dead_code)]
    pub fn spawn(
        command: &str,
        args: &[String],
        cwd: &str,
        sink: EventSink,
        envs: &[(String, String)],
        stderr_log: Option<&std::path::Path>,
    ) -> Result<Arc<Self>, String> {
        Self::spawn_with_exit(command, args, cwd, sink, envs, stderr_log, None)
    }

    pub fn spawn_with_exit(
        command: &str,
        args: &[String],
        cwd: &str,
        sink: EventSink,
        envs: &[(String, String)],
        stderr_log: Option<&std::path::Path>,
        on_exit: Option<ExitHook>,
    ) -> Result<Arc<Self>, String> {
        // Adapter manifests say "python"; macOS ships only
        // python3 under that name, so resolve it on non-Windows.
        let command = if cfg!(not(windows)) && command == "python" { "python3" } else { command };
        let path_env = augmented_adapter_path();
        let resolved_command = resolve_adapter_command(command, &path_env);
        let mut cmd = Command::new(&resolved_command);
        cmd.args(args).current_dir(cwd);
        let has_explicit_path = envs.iter().any(|(k, _)| {
            #[cfg(windows)]
            { k.eq_ignore_ascii_case("PATH") }
            #[cfg(not(windows))]
            { k == "PATH" }
        });
        if !has_explicit_path {
            cmd.env("PATH", &path_env);
        }
        for (k, v) in envs {
            cmd.env(k, v);
        }
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: adapter processes must not flash console windows
        // Item 9: keep the adapter's stderr in a file instead of
        // discarding it -- adapter tracebacks (e.g. the item 79
        // restore bug) were invisible while this was Stdio::null().
        // One generation of rotation at spawn keeps the file
        // bounded; any failure falls back to discarding.
        let stderr_dest: Stdio = match stderr_log {
            Some(path) => {
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if std::fs::metadata(path).map(|m| m.len() > 5_000_000).unwrap_or(false) {
                    let _ = std::fs::rename(path, path.with_extension("log.1"));
                }
                match std::fs::OpenOptions::new().create(true).append(true).open(path) {
                    Ok(file) => Stdio::from(file),
                    Err(_) => Stdio::null(),
                }
            }
            None => Stdio::null(),
        };
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(stderr_dest)
            .spawn()
            .map_err(|e| format!("failed to spawn adapter '{command}': {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "adapter stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "adapter stdout unavailable".to_string())?;

        let adapter = Arc::new(AdapterProcess {
            _child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        });

        let reader_adapter = adapter.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(line) else {
                    continue;
                };
                let is_response = msg.get("id").is_some()
                    && (msg.get("result").is_some() || msg.get("error").is_some());
                if is_response {
                    if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                        let sender = reader_adapter
                            .pending
                            .lock()
                            .unwrap()
                            .remove(&id);
                        if let Some(sender) = sender {
                            let _ = sender.send(msg);
                        }
                    }
                } else if msg.get("method").and_then(Value::as_str) == Some("event") {
                    if let Some(event) = msg.get("params") {
                        sink(event.clone());
                    }
                }
            }
            // The adapter process exited (stdout closed): fail every pending
            // request at once by dropping its sender, so callers see a
            // disconnect immediately instead of waiting out the timeout.
            reader_adapter.pending.lock().unwrap().clear();
            if let Some(hook) = on_exit {
                hook(&reader_adapter);
            }
        });

        Ok(adapter)
    }

    /// Observe only. Never kill a live process or assume an observation failure means exit.
    pub fn is_running(&self) -> Result<bool, String> {
        self._child.lock().unwrap().try_wait()
            .map(|status| status.is_none())
            .map_err(|_| "adapter process status unavailable".to_string())
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let request = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "protocolVersion": "1",
            "params": params,
        });
        {
            let mut stdin = self.stdin.lock().unwrap();
            writeln!(stdin, "{request}").map_err(|e| format!("adapter write failed: {e}"))?;
            stdin
                .flush()
                .map_err(|e| format!("adapter flush failed: {e}"))?;
        }
        // session.send / session.resume may legitimately block for a
        // long time on queue-based adapters (e.g. muse-queue): they
        // answer only when the reply file lands (its own cap is 900 s).
        // The generic 180 s timeout dropped those turns as notify errors,
        // so the send-shaped methods get a cap above the adapter's own.
        let timeout = if method == "session.send" || method == "session.resume" {
            std::time::Duration::from_secs(960)
        } else {
            std::time::Duration::from_secs(180)
        };
        let response = rx.recv_timeout(timeout).map_err(|e| {
            if e == std::sync::mpsc::RecvTimeoutError::Disconnected {
                format!("adapter process exited while handling {method}")
            } else {
                format!("adapter response timeout for {method}: {e}")
            }
        })?;
        if let Some(error) = response.get("error") {
            let kind = error
                .get("data")
                .and_then(|d| d.get("errorKind"))
                .and_then(Value::as_str)
                .unwrap_or("protocol_error");
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("adapter error");
            return Err(format!("{kind}: {message}"));
        }
        Ok(response.get("result").cloned().unwrap_or(Value::Null))
    }
}

/// Build an augmented `PATH` for adapter processes by keeping the current `PATH`
/// first and appending standard user/package-manager binary directories that GUI
/// launches (such as macOS `.app` bundles) often omit.
pub(crate) fn augmented_adapter_path() -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();

    let mut extras: Vec<PathBuf> = Vec::new();
    #[cfg(unix)]
    {
        extras.push(PathBuf::from("/opt/homebrew/bin"));
        extras.push(PathBuf::from("/usr/local/bin"));
        if let Ok(home) = std::env::var("HOME") {
            if !home.is_empty() {
                let h = PathBuf::from(&home);
                extras.push(h.join(".local").join("bin"));
                extras.push(h.join(".opencode").join("bin"));
                extras.push(h.join(".volta").join("bin"));
                extras.push(h.join(".npm-global").join("bin"));
                extras.push(h.join(".asdf").join("shims"));
            }
        }
    }
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.is_empty() {
                let h = PathBuf::from(&profile);
                extras.push(h.join(".local").join("bin"));
                extras.push(h.join(".opencode").join("bin"));
                extras.push(h.join(".volta").join("bin"));
            }
        }
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.is_empty() {
                extras.push(PathBuf::from(&appdata).join("npm"));
            }
        }
        if let Ok(local_appdata) = std::env::var("LOCALAPPDATA") {
            if !local_appdata.is_empty() {
                extras.push(PathBuf::from(&local_appdata).join("agy").join("bin"));
            }
        }
    }

    for dir in extras {
        if dir.is_dir() && !dirs.iter().any(|existing| existing == &dir) {
            dirs.push(dir);
        }
    }

    std::env::join_paths(&dirs).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

/// Resolve a bare adapter runtime command (`node`, `python`, `python3`, etc.)
/// against the augmented `PATH` so GUI launches find Homebrew / user-installed runtimes.
pub(crate) fn resolve_adapter_command(command: &str, path_env: &std::ffi::OsStr) -> PathBuf {
    let p = Path::new(command);
    if p.components().count() > 1 || p.is_absolute() {
        return p.to_path_buf();
    }
    #[cfg(windows)]
    let candidates_for = |dir: &Path| -> Vec<PathBuf> {
        if p.extension().is_some() {
            vec![dir.join(command)]
        } else {
            vec![
                dir.join(format!("{command}.exe")),
                dir.join(format!("{command}.cmd")),
                dir.join(format!("{command}.bat")),
                dir.join(command),
            ]
        }
    };
    #[cfg(not(windows))]
    let candidates_for = |dir: &Path| -> Vec<PathBuf> { vec![dir.join(command)] };

    for dir in std::env::split_paths(path_env) {
        for cand in candidates_for(&dir) {
            if cand.is_file() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if std::fs::metadata(&cand)
                        .map(|m| m.permissions().mode() & 0o111 != 0)
                        .unwrap_or(false)
                    {
                        return cand;
                    }
                }
                #[cfg(not(unix))]
                {
                    return cand;
                }
            }
        }
    }
    p.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn liveness_observes_live_and_exited_child_without_termination() {
        let script = "import sys,json\nfor line in sys.stdin:\n r=json.loads(line);print(json.dumps({'id':r['id'],'result':{'ok':True}}),flush=True)\n if r['method']=='finish':break\n";
        let cwd = std::env::temp_dir();
        let process = AdapterProcess::spawn("python", &["-u".into(), "-c".into(), script.into()], cwd.to_str().unwrap(), Arc::new(|_| {}), &[], None).unwrap();
        assert_eq!(process.call("ping", json!({})).unwrap(), json!({"ok":true}));
        assert!(process.is_running().unwrap());
        process.call("finish", json!({})).unwrap();
        for _ in 0..100 {
            if !process.is_running().unwrap() { return; }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("fixture did not exit naturally");
    }

    #[test]
    fn exit_hook_runs_when_child_exits() {
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        let script = "import sys,json\nfor line in sys.stdin:\n r=json.loads(line);print(json.dumps({'id':r['id'],'result':{'ok':True}}),flush=True)\n if r['method']=='finish':break\n";
        let cwd = std::env::temp_dir();
        let fired = Arc::new(AtomicBool::new(false));
        let fired_cb = fired.clone();
        let hook: ExitHook = Arc::new(move |_| {
            fired_cb.store(true, AtomicOrdering::SeqCst);
        });
        let process = AdapterProcess::spawn_with_exit(
            "python",
            &["-u".into(), "-c".into(), script.into()],
            cwd.to_str().unwrap(),
            Arc::new(|_| {}),
            &[],
            None,
            Some(hook),
        )
        .unwrap();
        process.call("finish", json!({})).unwrap();
        for _ in 0..100 {
            if fired.load(AtomicOrdering::SeqCst) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("exit hook did not fire");
    }
}
