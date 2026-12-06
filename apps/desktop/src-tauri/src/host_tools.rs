// Host-provided tool execution and scope checking (included by lib.rs).

#[tauri::command]
async fn tool_respond(
    state: State<'_, HostState>,
    session_id: String,
    call_id: String,
    ok: bool,
    output: Option<String>,
    error: Option<String>,
) -> Result<Value, String> {
    let process = state.process_for_session(&session_id)?;
    let operation_id = state.op_id();
    let mut params = json!({ "callId": call_id, "operationId": operation_id, "ok": ok });
    if let Some(output) = output {
        params["output"] = Value::String(output);
    }
    if let Some(error) = error {
        params["error"] = Value::String(error);
    }
    tauri::async_runtime::spawn_blocking(move || process.call("tool.respond", params))
        .await
        .map_err(|e| format!("tool.respond task failed: {e}"))?
}

/// Resolve a tool path against the session base WITHOUT confining
/// the result. The longest existing prefix is canonicalized (so
/// symlinks resolve to their real target), the non-existing tail is
/// appended.
fn resolve_tool_path(base: &std::path::Path, raw: &str) -> Result<PathBuf, String> {
    let canon_base = base
        .canonicalize()
        .map_err(|e| format!("working folder is not accessible: {e}"))?;
    let candidate = {
        let p = std::path::Path::new(raw);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            canon_base.join(p)
        }
    };
    let mut existing = candidate.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        match existing.file_name() {
            Some(name) => {
                tail.push(name.to_os_string());
                if !existing.pop() {
                    break;
                }
            }
            None => break,
        }
    }
    let mut resolved = existing
        .canonicalize()
        .map_err(|e| format!("path is not accessible: {e}"))?;
    for part in tail.iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

/// Resolve a tool path, confining the result to the base folder.
fn confine_path(base: &std::path::Path, raw: &str) -> Result<PathBuf, String> {
    let canon_base = base
        .canonicalize()
        .map_err(|e| format!("working folder is not accessible: {e}"))?;
    let resolved = resolve_tool_path(base, raw)?;
    if !resolved.starts_with(&canon_base) {
        return Err(format!("path escapes the working folder: {raw}"));
    }
    Ok(resolved)
}

/// Path resolution for one tool call: confined to the working folder,
/// unless the user approved this call's out-of-scope access (v1.8).
fn tool_path(base: &std::path::Path, raw: &str, allow_out_of_scope: bool) -> Result<PathBuf, String> {
    if allow_out_of_scope {
        resolve_tool_path(base, raw)
    } else {
        confine_path(base, raw)
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let head: String = text.chars().take(max).collect();
    format!("{head}\n…(truncated, {} chars total)", text.chars().count())
}

fn tool_result(ok: bool, output: String) -> Value {
    json!({ "ok": ok, "output": output })
}

/// Scope check for one host-tool call (spec v1.8): resolves the call's
/// path argument against the session's working folder and reports
/// whether it lands outside, without any file IO beyond path
/// resolution. The frontend turns an outside result into a one-call
/// approval prompt; on approval the call runs via host_tool_exec with
/// allow_out_of_scope set. Unresolvable paths report outside=false so
/// the normal flow surfaces the real error.
#[tauri::command]
fn host_tool_scope(
    state: State<'_, HostState>,
    session_id: String,
    name: String,
    args: Value,
) -> Result<Value, String> {
    let info = state
        .session_tools
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or_else(|| "unknown session".to_string())?;
    let base = std::path::Path::new(&info.cwd).to_path_buf();
    let raw = match name.as_str() {
        "read_file" | "write_file" | "edit_file" => args
            .get("path")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        "list_dir" | "search_text" => Some(
            args.get("path")
                .and_then(|v| v.as_str())
                .unwrap_or(".")
                .to_string(),
        ),
        _ => None,
    };
    let Some(raw) = raw else {
        return Ok(json!({ "outside": false, "path": "" }));
    };
    let canon_base = match base.canonicalize() {
        Ok(b) => b,
        Err(_) => return Ok(json!({ "outside": false, "path": "" })),
    };
    match resolve_tool_path(&base, &raw) {
        Ok(resolved) => Ok(json!({
            "outside": !resolved.starts_with(&canon_base),
            "path": resolved.to_string_lossy(),
        })),
        Err(_) => Ok(json!({ "outside": false, "path": "" })),
    }
}

/// Execute one host-provided tool for a session (spec v1.7). Tool-level
/// failures come back as {ok: false, output: reason}; only an unknown
/// session is a command error.
#[tauri::command]
async fn host_tool_exec(
    state: State<'_, HostState>,
    session_id: String,
    name: String,
    args: Value,
    allow_out_of_scope: Option<bool>,
) -> Result<Value, String> {
    let allow_out = allow_out_of_scope.unwrap_or(false);
    let info = state
        .session_tools
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or_else(|| "unknown session".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let base = std::path::Path::new(&info.cwd).to_path_buf();
        let arg_str = |key: &str| args.get(key).and_then(|v| v.as_str()).map(|s| s.to_string());
        match name.as_str() {
            "read_file" => {
                let raw = match arg_str("path") { Some(p) => p, None => return tool_result(false, "path is required".into()) };
                let path = match tool_path(&base, &raw, allow_out) { Ok(p) => p, Err(e) => return tool_result(false, e) };
                match std::fs::read_to_string(&path) {
                    Ok(text) => tool_result(true, truncate_chars(&text, 100_000)),
                    Err(e) => tool_result(false, format!("cannot read {raw}: {e}")),
                }
            }
            "list_dir" => {
                let raw = arg_str("path").unwrap_or_else(|| ".".to_string());
                let path = match tool_path(&base, &raw, allow_out) { Ok(p) => p, Err(e) => return tool_result(false, e) };
                match std::fs::read_dir(&path) {
                    Ok(rd) => {
                        let mut names: Vec<String> = rd
                            .filter_map(|e| e.ok())
                            .map(|e| {
                                let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                                format!("{}{}", e.file_name().to_string_lossy(), if is_dir { "/" } else { "" })
                            })
                            .collect();
                        names.sort();
                        names.truncate(300);
                        tool_result(true, names.join("\n"))
                    }
                    Err(e) => tool_result(false, format!("cannot list {raw}: {e}")),
                }
            }
            "search_text" => {
                let query = match arg_str("query") { Some(q) if !q.is_empty() => q, _ => return tool_result(false, "query is required".into()) };
                let raw = arg_str("path").unwrap_or_else(|| ".".to_string());
                let root = match tool_path(&base, &raw, allow_out) { Ok(p) => p, Err(e) => return tool_result(false, e) };
                let canon_base = match base.canonicalize() { Ok(b) => b, Err(e) => return tool_result(false, e.to_string()) };
                let mut hits: Vec<String> = Vec::new();
                let mut stack = vec![root];
                while let Some(dir) = stack.pop() {
                    if hits.len() >= 100 { break; }
                    let rd = match std::fs::read_dir(&dir) { Ok(r) => r, Err(_) => continue };
                    for entry in rd.filter_map(|e| e.ok()) {
                        if hits.len() >= 100 { break; }
                        let p = entry.path();
                        let fname = entry.file_name().to_string_lossy().to_string();
                        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                        if is_dir {
                            if !matches!(fname.as_str(), ".git" | "node_modules" | "target" | "dist" | ".aurqis2") {
                                stack.push(p);
                            }
                            continue;
                        }
                        if entry.metadata().map(|m| m.len() > 1_000_000).unwrap_or(true) { continue; }
                        let text = match std::fs::read_to_string(&p) { Ok(t) => t, Err(_) => continue };
                        let rel = p.strip_prefix(&canon_base).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                        for (i, line) in text.lines().enumerate() {
                            if line.contains(&query) {
                                let shown: String = line.trim().chars().take(200).collect();
                                hits.push(format!("{rel}:{}: {shown}", i + 1));
                                if hits.len() >= 100 { break; }
                            }
                        }
                    }
                }
                if hits.is_empty() {
                    tool_result(true, "(no matches)".to_string())
                } else {
                    tool_result(true, hits.join("\n"))
                }
            }
            "write_file" => {
                if info.mode != "edit" { return tool_result(false, "this session is read-only".into()); }
                let raw = match arg_str("path") { Some(p) => p, None => return tool_result(false, "path is required".into()) };
                let content = match arg_str("content") { Some(c) => c, None => return tool_result(false, "content is required".into()) };
                let path = match tool_path(&base, &raw, allow_out) { Ok(p) => p, Err(e) => return tool_result(false, e) };
                if let Some(parent) = path.parent() {
                    if let Err(e) = std::fs::create_dir_all(parent) {
                        return tool_result(false, format!("cannot create folders for {raw}: {e}"));
                    }
                }
                match std::fs::write(&path, &content) {
                    Ok(()) => tool_result(true, format!("wrote {} bytes to {raw}", content.len())),
                    Err(e) => tool_result(false, format!("cannot write {raw}: {e}")),
                }
            }
            "edit_file" => {
                if info.mode != "edit" { return tool_result(false, "this session is read-only".into()); }
                let raw = match arg_str("path") { Some(p) => p, None => return tool_result(false, "path is required".into()) };
                let old_text = match arg_str("old_text").or_else(|| arg_str("oldText")) { Some(t) if !t.is_empty() => t, _ => return tool_result(false, "old_text is required".into()) };
                let new_text = match arg_str("new_text").or_else(|| arg_str("newText")) { Some(t) => t, None => return tool_result(false, "new_text is required".into()) };
                let path = match tool_path(&base, &raw, allow_out) { Ok(p) => p, Err(e) => return tool_result(false, e) };
                let text = match std::fs::read_to_string(&path) {
                    Ok(t) => t,
                    Err(e) => return tool_result(false, format!("cannot read {raw}: {e}")),
                };
                if !text.contains(&old_text) {
                    return tool_result(false, format!("old_text not found in {raw}"));
                }
                let replaced = text.replacen(&old_text, &new_text, 1);
                match std::fs::write(&path, replaced) {
                    Ok(()) => tool_result(true, format!("edited {raw}")),
                    Err(e) => tool_result(false, format!("cannot write {raw}: {e}")),
                }
            }
            "run_command" => {
                if info.exec == "none" { return tool_result(false, "commands are not allowed in this session".into()); }
                let command = match arg_str("command") { Some(c) if !c.trim().is_empty() => c, _ => return tool_result(false, "command is required".into()) };
                let timeout_sec = args.get("timeout_sec").and_then(|v| v.as_f64()).unwrap_or(120.0).clamp(1.0, 600.0);
                let mut cmd = if cfg!(windows) {
                    let mut c = std::process::Command::new("cmd");
                    c.arg("/C").arg(&command);
                    c
                } else {
                    let mut c = std::process::Command::new("sh");
                    c.arg("-c").arg(&command);
                    c
                };
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: host tool commands must not flash console windows
                }
                cmd.current_dir(&base)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());
                let mut child = match cmd.spawn() {
                    Ok(ch) => ch,
                    Err(e) => return tool_result(false, format!("cannot start command: {e}")),
                };
                let mut out_pipe = child.stdout.take();
                let mut err_pipe = child.stderr.take();
                let out_thread = std::thread::spawn(move || {
                    use std::io::Read;
                    let mut buf = Vec::new();
                    if let Some(p) = out_pipe.as_mut() { let _ = p.read_to_end(&mut buf); }
                    buf
                });
                let err_thread = std::thread::spawn(move || {
                    use std::io::Read;
                    let mut buf = Vec::new();
                    if let Some(p) = err_pipe.as_mut() { let _ = p.read_to_end(&mut buf); }
                    buf
                });
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs_f64(timeout_sec);
                let status = loop {
                    match child.try_wait() {
                        Ok(Some(s)) => break Some(s),
                        Ok(None) => {
                            if std::time::Instant::now() >= deadline {
                                let _ = child.kill();
                                break None;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(100));
                        }
                        Err(_) => break None,
                    }
                };
                let out = String::from_utf8_lossy(&out_thread.join().unwrap_or_default()).to_string();
                let err = String::from_utf8_lossy(&err_thread.join().unwrap_or_default()).to_string();
                let mut combined = out;
                if !err.trim().is_empty() {
                    combined.push_str("\n[stderr]\n");
                    combined.push_str(&err);
                }
                match status {
                    Some(s) => tool_result(s.success(), format!("[exit code: {}]\n{}", s.code().map(|c| c.to_string()).unwrap_or_else(|| "?".into()), truncate_chars(&combined, 32_000))),
                    None => tool_result(false, format!("[timed out after {}s; killed]\n{}", timeout_sec as u64, truncate_chars(&combined, 32_000))),
                }
            }
            _ => tool_result(false, format!("unknown tool: {name}")),
        }
    })
    .await
    .map_err(|e| format!("host tool task failed: {e}"))
}
