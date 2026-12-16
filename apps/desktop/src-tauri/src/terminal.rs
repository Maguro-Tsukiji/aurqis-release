// Built-in PTY terminal commands (included by lib.rs).
struct TermEntry {
    master: Mutex<Box<dyn portable_pty::MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    // A blocked write must never hold the lock needed to terminate the shell.
    child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
}

impl TermEntry {
    fn stop(&self) -> Result<(), String> {
        let mut child = self.child.lock().unwrap();
        if child.try_wait().map_err(|e| e.to_string())?.is_none() {
            child.kill().map_err(|e| e.to_string())?;
            child.wait().map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

// The local desktop and each authenticated connection have separate registries.
// None permanently closes this owner, including spawns still opening their PTY.
struct TerminalSessions {
    entries: Mutex<Option<HashMap<String, Arc<TermEntry>>>>,
}

impl Drop for TerminalSessions {
    fn drop(&mut self) {
        self.close_all();
    }
}

impl TerminalSessions {
    fn new() -> Self {
        Self {
            entries: Mutex::new(Some(HashMap::new())),
        }
    }

    fn entry(&self, id: &str) -> Result<Arc<TermEntry>, String> {
        self.entries
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|map| map.get(id).cloned())
            .ok_or_else(|| "terminal not found".to_string())
    }

    fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let entry = self.entry(id)?;
        let mut writer = entry.writer.lock().unwrap();
        writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|e| e.to_string())
    }

    fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let entry = self.entry(id)?;
        let master = entry.master.lock().unwrap();
        master
            .resize(term_size(cols, rows))
            .map_err(|e| e.to_string())
    }

    fn close(&self, id: &str) -> Result<bool, String> {
        let entry = self
            .entries
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|map| map.remove(id));
        match entry {
            Some(entry) => entry.stop().map(|_| true),
            None => Ok(false),
        }
    }

    fn close_all(&self) {
        let entries = self.entries.lock().unwrap().take();
        if let Some(entries) = entries {
            for entry in entries.into_values() {
                let _ = entry.stop();
            }
        }
    }
}

// Reports a terminal's end once, whichever of the reader and the watcher sees it first.
struct TermExit {
    id: String,
    stream_key: Option<String>,
    emit: peer_protocol::PeerEventSink,
    sent: std::sync::atomic::AtomicBool,
}

impl TermExit {
    fn send(&self) {
        if !self.sent.swap(true, std::sync::atomic::Ordering::SeqCst) {
            (self.emit)(
                "term-exit",
                json!({ "id": self.id, "streamKey": self.stream_key }),
            );
        }
    }
}

// ConPTY keeps the output pipe open after the shell exits, so on Windows the
// reader never sees an end of file and the exit has to be polled for.
#[cfg(windows)]
fn watch_terminal_exit(
    owner: std::sync::Weak<TerminalSessions>,
    exit: Arc<TermExit>,
    output_count: Arc<std::sync::atomic::AtomicU64>,
) {
    use std::sync::atomic::Ordering;
    use std::time::Duration;
    let _ = std::thread::Builder::new()
        .name("terminal-exit".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_millis(250));
            let Some(sessions) = owner.upgrade() else { return };
            // Closed by the user or a disconnect: the reader reports that end.
            let Ok(entry) = sessions.entry(&exit.id) else { return };
            let running = matches!(entry.child.lock().unwrap().try_wait(), Ok(None));
            if running {
                continue;
            }
            drop(entry);
            // Let the last output reach the reader before the console is closed.
            for _ in 0..20 {
                let seen = output_count.load(Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(100));
                if output_count.load(Ordering::SeqCst) == seen {
                    break;
                }
            }
            let _ = sessions.close(&exit.id);
            exit.send();
            return;
        });
}

fn term_size(cols: u16, rows: u16) -> portable_pty::PtySize {
    portable_pty::PtySize {
        rows: rows.max(2),
        cols: cols.max(10),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn spawn_pty_with_emitter(
    sessions: Arc<TerminalSessions>,
    cwd: String,
    cols: u16,
    rows: u16,
    stream_key: Option<String>,
    emit: peer_protocol::PeerEventSink,
) -> Result<String, String> {
    use base64::Engine;
    use std::io::Read;

    if stream_key.as_ref().is_some_and(|key| key.len() > 128) {
        return Err("無効な端末ストリーム ID です".into());
    }
    let id = format!("term-{}", peer_protocol::random_token_url_safe(16)?);
    let pair = portable_pty::native_pty_system()
        .openpty(term_size(cols, rows))
        .map_err(|e| e.to_string())?;
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let (shell, arg) = ("powershell.exe", "-NoLogo");
    #[cfg(not(windows))]
    let (shell, arg) = (
        ["/bin/zsh", "/bin/bash", "/bin/sh"]
            .into_iter()
            .find(|path| std::path::Path::new(path).is_file())
            .unwrap_or("/bin/sh"),
        "-l",
    );
    let mut cmd = portable_pty::CommandBuilder::new(shell);
    cmd.arg(arg);
    if !cwd.is_empty() {
        cmd.cwd(cwd);
    }
    cmd.env("TERM", "xterm-256color");

    // Register atomically with disconnect. No child can start after close_all returns.
    {
        let mut guard = sessions.entries.lock().unwrap();
        let entries = guard.as_mut().ok_or("リモート接続が切断されました")?;
        let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        entries.insert(
            id.clone(),
            Arc::new(TermEntry {
                master: Mutex::new(pair.master),
                writer: Mutex::new(writer),
                child: Mutex::new(child),
            }),
        );
    }
    drop(pair.slave);

    let owner = Arc::downgrade(&sessions);
    let exit = Arc::new(TermExit {
        id: id.clone(),
        stream_key,
        emit,
        sent: std::sync::atomic::AtomicBool::new(false),
    });
    let output_count = Arc::new(std::sync::atomic::AtomicU64::new(0));
    #[cfg(windows)]
    watch_terminal_exit(owner.clone(), exit.clone(), output_count.clone());
    let started = std::thread::Builder::new()
        .name("terminal-output".into())
        .spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                        (exit.emit)(
                            "term-output",
                            json!({ "id": exit.id, "data": data, "streamKey": exit.stream_key }),
                        );
                        output_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            if let Some(owner) = owner.upgrade() {
                let _ = owner.close(&exit.id);
            }
            exit.send();
        });
    if let Err(err) = started {
        let _ = sessions.close(&id);
        return Err(err.to_string());
    }
    Ok(id)
}

#[tauri::command]
fn term_spawn(
    app: AppHandle,
    state: State<'_, HostState>,
    cwd: String,
    cols: u16,
    rows: u16,
    stream_key: Option<String>,
) -> Result<String, String> {
    spawn_pty_with_emitter(
        state.terms.clone(),
        cwd,
        cols,
        rows,
        stream_key,
        peer_host::tauri_event_sink(app),
    )
}

#[tauri::command]
fn term_write(state: State<'_, HostState>, id: String, data: String) -> Result<(), String> {
    state.terms.write(&id, &data)
}

#[tauri::command]
fn term_resize(
    state: State<'_, HostState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.terms.resize(&id, cols, rows)
}

#[tauri::command]
fn term_close(state: State<'_, HostState>, id: String) -> Result<(), String> {
    state.terms.close(&id).map(|_| ())
}
