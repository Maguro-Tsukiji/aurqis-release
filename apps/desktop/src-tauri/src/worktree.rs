// Worktree status/diff/merge/discard/test/audit and git helpers (included by lib.rs).

#[tauri::command]
async fn worktree_status(
    state: State<'_, HostState>,
    session_id: String,
) -> Result<Value, String> {
    let info = state.worktrees.lock().unwrap().get(&session_id).cloned();
    worktree_status_for(info).await
}

async fn worktree_status_for(info: Option<WorktreeInfo>) -> Result<Value, String> {
    let Some(info) = info else {
        return Ok(json!({ "hasWorktree": false }));
    };
    tauri::async_runtime::spawn_blocking(move || {
        let status = run_git_checked(&info.path, &["status", "--porcelain=v1"])?;
        let files: Vec<String> = status
            .lines()
            .filter(|l| l.len() > 3)
            .map(|l| l[3..].trim().to_string())
            .collect();
        let stat = run_git_checked(&info.path, &["diff", "--stat", "HEAD"]).unwrap_or_default();
        let short = stat.trim().lines().last().map(str::trim).unwrap_or("");
        // Commits left on the branch by an earlier failed merge also count
        // as pending changes, even when the worktree itself is clean.
        let ahead = run_git_checked(&info.repo, &["rev-list", "--count", &format!("HEAD..{}", info.branch)])
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let file_changes = crate::project_files::worktree_changes(&info, ahead);
        Ok(json!({
            "fileChanges": file_changes,
            "hasWorktree": true,
            "path": info.path,
            "branch": info.branch,
            "provision": info.provision,
            "files": files,
            "stat": stat.trim(),
            "shortStat": short.trim(),
            "ahead": ahead,
            "hasChanges": !files.is_empty() || ahead > 0,
        }))
    })
    .await
    .map_err(|e| format!("worktree status task failed: {e}"))?
}

#[tauri::command]
async fn worktree_diff(
    state: State<'_, HostState>,
    session_id: String,
) -> Result<String, String> {
    let info = state.worktrees.lock().unwrap().get(&session_id).cloned();
    worktree_diff_for(info).await
}

async fn worktree_diff_for(info: Option<WorktreeInfo>) -> Result<String, String> {
    let info = info.ok_or("このセッションに worktree はありません")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut text = run_git_checked(&info.path, &["diff", "HEAD"])?;
        let untracked = run_git_checked(&info.path, &["ls-files", "--others", "--exclude-standard"])
            .unwrap_or_default();
        if !untracked.trim().is_empty() {
            text.push_str("\n--- 未追跡ファイル（diff には含まれません） ---\n");
            text.push_str(&untracked);
        }
        Ok(text)
    })
    .await
    .map_err(|e| format!("worktree diff task failed: {e}"))?
}

fn detect_default_branch(repo: &str) -> Option<String> {
    if let Ok(sym) = run_git_checked(repo, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
        let trimmed = sym.trim();
        if let Some(branch) = trimmed.strip_prefix("origin/") {
            if !branch.is_empty() {
                return Some(branch.to_string());
            }
        } else if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    for candidate in ["main", "master"] {
        if run_git_checked(
            repo,
            &["show-ref", "--verify", "--quiet", &format!("refs/heads/{candidate}")],
        )
        .is_ok()
        {
            return Some(candidate.to_string());
        }
    }
    None
}

#[tauri::command]
async fn worktree_merge(
    state: State<'_, HostState>,
    session_id: String,
    force: Option<bool>,
    require_branch: Option<String>,
) -> Result<Value, String> {
    let info = state
        .worktrees
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or("このセッションに worktree はありません")?;
    let sid = session_id.clone();
    let bypass_gate = force.unwrap_or(false);
    let result = tauri::async_runtime::spawn_blocking(move || {
        let current_branch = run_git_checked(&info.repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if let Some(raw_expected) = require_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let expected = if raw_expected.eq_ignore_ascii_case("auto") {
                detect_default_branch(&info.repo).unwrap_or_else(|| "main".to_string())
            } else {
                raw_expected.to_string()
            };
            if current_branch != expected {
                return Ok(json!({
                    "merged": false,
                    "blockedByBranch": true,
                    "currentBranch": current_branch,
                    "expectedBranch": expected,
                }));
            }
        }
        if !bypass_gate {
            let base = project_base(std::path::Path::new(&info.repo), std::path::Path::new(&info.path));
            let verify = verify_worktree_scripts(&base);
            if verify.has_checks && !verify.ok {
                return Ok(json!({
                    "merged": false,
                    "blockedByChecks": true,
                    "failedCheck": verify.failed_check,
                    "pm": verify.pm,
                    "tail": verify.tail,
                    "checks": verify.checks,
                }));
            }
        }
        // Check both ahead commits and remaining uncommitted edits so agent-made
        // commits never silently drop trailing working-tree changes on merge.
        let ahead = run_git_checked(&info.repo, &["rev-list", "--count", &format!("HEAD..{}", info.branch)])
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let status = run_git_checked(&info.path, &["status", "--porcelain=v1"])?;
        let has_uncommitted = !status.trim().is_empty();
        if ahead == 0 && !has_uncommitted {
            return Err("マージできる変更がありません".to_string());
        }
        if has_uncommitted {
            run_git_checked(&info.path, &["add", "-A"])?;
            run_git_checked(
                &info.path,
                &["commit", "-m", &format!("AURQIS attempt {sid}")],
            )?;
        }
        // Prefer rebase + fast-forward when the agent already produced clean
        // commits on the branch; fall back to a standard --no-ff merge otherwise.
        let mut merged_ff = false;
        if ahead > 0 && !has_uncommitted {
            if let Ok(repo_head) = run_git_checked(&info.repo, &["rev-parse", "HEAD"]) {
                let target = repo_head.trim();
                if !target.is_empty() && run_git_checked(&info.path, &["rebase", target]).is_ok() {
                    if run_git_checked(&info.repo, &["merge", "--ff-only", &info.branch]).is_ok() {
                        merged_ff = true;
                    }
                } else {
                    let _ = run_git_checked(&info.path, &["rebase", "--abort"]);
                }
            }
        }
        if !merged_ff {
            if let Err(e) = run_git_checked(
                &info.repo,
                &["merge", "--no-ff", "-m", &format!("Merge AURQIS attempt {sid}"), &info.branch],
            ) {
                // Never leave the user's repo mid-merge because of an attempt.
                let _ = run_git_checked(&info.repo, &["merge", "--abort"]);
                return Err(format!("マージに失敗したため中止しました: {e}"));
            }
        }
        let _ = run_git_checked(&info.repo, &["worktree", "remove", "--force", &info.path]);
        let _ = run_git_checked(&info.repo, &["branch", "-d", &info.branch]);
        Ok(json!({
            "merged": true,
            "branch": info.branch,
            "targetBranch": current_branch,
            "strategy": if merged_ff { "ff" } else { "no-ff" }
        }))
    })
    .await
    .map_err(|e| format!("worktree merge task failed: {e}"))??;
    if result.get("merged").and_then(Value::as_bool) == Some(true) {
        state.worktrees.lock().unwrap().remove(&session_id);
        state.persist_worktrees();
    }
    Ok(result)
}

#[tauri::command]
async fn worktree_discard(
    state: State<'_, HostState>,
    session_id: String,
) -> Result<Value, String> {
    let info = state
        .worktrees
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or("このセッションに worktree はありません")?;
    tauri::async_runtime::spawn_blocking(move || {
        if std::path::Path::new(&info.path).exists() {
            run_git_checked(&info.repo, &["worktree", "remove", "--force", &info.path])?;
        }
        run_git_checked(&info.repo, &["branch", "-D", &info.branch])?;
        Ok::<Value, String>(json!({ "discarded": true }))
    })
    .await
    .map_err(|e| format!("worktree discard task failed: {e}"))??;
    state.worktrees.lock().unwrap().remove(&session_id);
    state.persist_worktrees();
    Ok(json!({ "discarded": true }))
}

/// Copy a file or directory tree into place, never overwriting an
/// existing destination and never following symlinks (a link inside the
/// source must not pull files from outside the project into a worktree).
fn copy_into(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(src)?;
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    if meta.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_into(&entry.path(), &dst.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, dst).map(|_| ())
    }
}

/// Build a cross-platform command for invoking package managers (pnpm/npm/yarn/bun).
/// On Windows, package managers are `.cmd` shims so they run via `cmd /C` with
/// `CREATE_NO_WINDOW`. On macOS/Linux they are executed directly.
fn build_tool_command(wt: &std::path::Path, program: &str, args: &[&str]) -> std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("cmd");
        cmd.arg("/C").arg(program).args(args).current_dir(wt);
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = std::process::Command::new(program);
        cmd.args(args).current_dir(wt);
        cmd
    }
}

/// Run a package manager inside the worktree with a hard timeout, so a
/// hung install can never wedge session creation forever.
fn run_install(wt: &std::path::Path, program: &str, args: &[&str]) -> Result<(), String> {
    let mut cmd = build_tool_command(wt, program, args);
    cmd.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{program} を起動できません: {e}"))?;
    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err(format!("exit {}", status.code().unwrap_or(-1)));
            }
            Ok(None) => {
                if start.elapsed() > std::time::Duration::from_secs(240) {
                    let _ = child.kill();
                    return Err("timeout".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// The project folder's mirror inside the worktree: the folder may sit
/// below the git root (rev-parse --show-prefix), and provisioning and
/// test runs must operate at that level, not the repo root.
fn project_base(repo: &std::path::Path, wt: &std::path::Path) -> std::path::PathBuf {
    let prefix = run_git_checked(&repo.to_string_lossy(), &["rev-parse", "--show-prefix"])
        .map(|s| s.trim().replace('\\', "/"))
        .unwrap_or_default();
    if prefix.is_empty() {
        wt.to_path_buf()
    } else {
        wt.join(&prefix)
    }
}

/// Prepare a fresh worktree so an agent can build immediately: copy the
/// project's .env files and any `.worktreeinclude` entries from the main
/// checkout, then install dependencies when a lockfile is present.
/// Junction/symlink sharing of node_modules is deliberately NOT done
/// (decided 2026-11-18): a shared tree would let one attempt mutate
/// every other attempt's environment mid-task. Returns a short human
/// note of what was done ("" when nothing applied). Never fails: any
/// problem is folded into the note and the session still starts.
fn provision_worktree(repo: &std::path::Path, wt: &std::path::Path) -> String {
    let prefix = run_git_checked(&repo.to_string_lossy(), &["rev-parse", "--show-prefix"])
        .map(|s| s.trim().replace('\\', "/"))
        .unwrap_or_default();
    let src_base = if prefix.is_empty() { repo.to_path_buf() } else { repo.join(&prefix) };
    let dst_base = if prefix.is_empty() { wt.to_path_buf() } else { wt.join(&prefix) };
    let mut parts: Vec<String> = Vec::new();
    let mut copied: Vec<String> = Vec::new();
    let stage = |rel: &str, copied: &mut Vec<String>| {
        let src = src_base.join(rel);
        let dst = dst_base.join(rel);
        if src.exists() && !dst.exists() && copy_into(&src, &dst).is_ok() {
            copied.push(rel.to_string());
        }
    };
    // .env files (templates excluded), as the old AURQIS did.
    if let Ok(entries) = std::fs::read_dir(&src_base) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let is_env = name == ".env" || name.starts_with(".env.");
            let is_template = [".example", ".sample", ".template"]
                .iter()
                .any(|s| name.ends_with(s));
            if is_env && !is_template && entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                stage(&name, &mut copied);
            }
        }
    }
    // .worktreeinclude (the Claude Code / Codex convention): literal
    // paths only, no globs, nothing outside the project folder.
    if let Ok(text) = std::fs::read_to_string(src_base.join(".worktreeinclude")) {
        for line in text.lines() {
            let rel = line.trim();
            if rel.is_empty() || rel.starts_with('#') {
                continue;
            }
            if rel.chars().any(|c| matches!(c, '*' | '?' | '['))
                || rel.starts_with('/')
                || rel.contains("..")
            {
                continue;
            }
            stage(rel, &mut copied);
        }
    }
    if !copied.is_empty() {
        let shown: Vec<&str> = copied.iter().take(6).map(|s| s.as_str()).collect();
        let mut label = format!("コピー: {}", shown.join(", "));
        if copied.len() > 6 {
            label.push_str(&format!(" ほか{}件", copied.len() - 6));
        }
        parts.push(label);
    }
    // Dependencies: a real per-worktree install, chosen by lockfile.
    if dst_base.join("package.json").exists() && !dst_base.join("node_modules").exists() {
        let attempts: &[(&str, &[&str])] = if dst_base.join("pnpm-lock.yaml").exists() {
            &[("pnpm", &["install", "--frozen-lockfile"])]
        } else if dst_base.join("package-lock.json").exists() {
            &[("npm", &["ci"]), ("npm", &["install"])]
        } else if dst_base.join("yarn.lock").exists() {
            &[("yarn", &["install", "--frozen-lockfile"])]
        } else if dst_base.join("bun.lockb").exists() || dst_base.join("bun.lock").exists() {
            &[("bun", &["install", "--frozen-lockfile"])]
        } else {
            &[]
        };
        if let Some((pm, _)) = attempts.first() {
            let pm = *pm;
            let mut done = false;
            for (_, args) in attempts {
                if run_install(&dst_base, pm, args).is_ok() {
                    done = true;
                    break;
                }
            }
            parts.push(if done {
                format!("{pm} install 完了")
            } else {
                format!("{pm} install 失敗（エージェント側で再試行できます）")
            });
        }
    }
    parts.join("／")
}

/// Drain one child stream into a shared buffer, keeping roughly the
/// last 60k characters so a chatty process cannot exhaust memory.
fn spawn_reader<R: std::io::Read + Send + 'static>(
    mut stream: R,
    buf: Arc<Mutex<String>>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&chunk[..n]);
                    let mut guard = buf.lock().unwrap();
                    guard.push_str(&text);
                    if guard.len() > 65536 {
                        let total = guard.chars().count();
                        *guard = guard.chars().skip(total.saturating_sub(60000)).collect();
                    }
                }
                Err(_) => break,
            }
        }
    })
}

/// Run a command in the worktree capturing combined output, with a hard
/// timeout. Ok((success, output)); Err only when the process cannot be
/// started or waited on at all.
fn run_captured(
    wt: &std::path::Path,
    program: &str,
    args: &[&str],
    timeout_secs: u64,
) -> Result<(bool, String), String> {
    let mut cmd = build_tool_command(wt, program, args);
    cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{program} を起動できません: {e}"))?;
    let buf = Arc::new(Mutex::new(String::new()));
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(spawn_reader(out, buf.clone()));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(spawn_reader(err, buf.clone()));
    }
    let start = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {
                if start.elapsed() > std::time::Duration::from_secs(timeout_secs) {
                    let _ = child.kill();
                    break Err(format!("timeout（{timeout_secs}秒）"));
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            Err(e) => break Err(e.to_string()),
        }
    };
    for reader in readers {
        let _ = reader.join();
    }
    let output = buf.lock().unwrap().clone();
    match status {
        Ok(status) => Ok((status.success(), output)),
        Err(reason) => Ok((false, format!("{output}\n[host] {reason}"))),
    }
}

struct WorktreeVerifyOutcome {
    has_checks: bool,
    has_typecheck: bool,
    ok: bool,
    pm: &'static str,
    failed_check: Option<String>,
    tail: String,
    checks: Vec<String>,
}

fn has_non_empty_script(pkg: &Value, name: &str) -> bool {
    pkg.get("scripts")
        .and_then(|s| s.get(name))
        .and_then(|t| t.as_str())
        .map(|t| !t.trim().is_empty())
        .unwrap_or(false)
}

fn detect_package_manager(base: &std::path::Path) -> &'static str {
    if base.join("pnpm-lock.yaml").exists() {
        "pnpm"
    } else if base.join("yarn.lock").exists() {
        "yarn"
    } else if base.join("bun.lockb").exists() || base.join("bun.lock").exists() {
        "bun"
    } else {
        "npm"
    }
}

fn tail_chars(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    text.chars().skip(total.saturating_sub(max_chars)).collect()
}

/// Run the project's `typecheck` and `test` scripts (whichever exist) in
/// the worktree so merge gates and change cards share one authoritative check.
fn verify_worktree_scripts(base: &std::path::Path) -> WorktreeVerifyOutcome {
    let Ok(pkg_text) = std::fs::read_to_string(base.join("package.json")) else {
        return WorktreeVerifyOutcome {
            has_checks: false,
            has_typecheck: false,
            ok: true,
            pm: "npm",
            failed_check: None,
            tail: String::new(),
            checks: Vec::new(),
        };
    };
    let pkg: Value = serde_json::from_str(&pkg_text).unwrap_or(Value::Null);
    let has_typecheck = has_non_empty_script(&pkg, "typecheck");
    let has_test = has_non_empty_script(&pkg, "test");
    let pm = detect_package_manager(base);
    if !has_typecheck && !has_test {
        return WorktreeVerifyOutcome {
            has_checks: false,
            has_typecheck: false,
            ok: true,
            pm,
            failed_check: None,
            tail: String::new(),
            checks: Vec::new(),
        };
    }
    let mut checks = Vec::new();
    let mut combined = String::new();
    if has_typecheck {
        checks.push("typecheck".to_string());
        let (ok, output) = run_captured(base, pm, &["run", "typecheck"], 300)
            .unwrap_or_else(|e| (false, e));
        combined.push_str(&format!("$ {pm} run typecheck\n{output}\n"));
        if !ok {
            return WorktreeVerifyOutcome {
                has_checks: true,
                has_typecheck,
                ok: false,
                pm,
                failed_check: Some("typecheck".to_string()),
                tail: tail_chars(&combined, 3000),
                checks,
            };
        }
    }
    if has_test {
        checks.push("test".to_string());
        let (ok, output) = run_captured(base, pm, &["run", "test"], 300)
            .unwrap_or_else(|e| (false, e));
        combined.push_str(&format!("$ {pm} run test\n{output}\n"));
        if !ok {
            return WorktreeVerifyOutcome {
                has_checks: true,
                has_typecheck,
                ok: false,
                pm,
                failed_check: Some("test".to_string()),
                tail: tail_chars(&combined, 3000),
                checks,
            };
        }
    }
    WorktreeVerifyOutcome {
        has_checks: true,
        has_typecheck,
        ok: true,
        pm,
        failed_check: None,
        tail: tail_chars(&combined, 3000),
        checks,
    }
}

#[tauri::command]
async fn worktree_test(
    state: State<'_, HostState>,
    session_id: String,
) -> Result<Value, String> {
    let info = state
        .worktrees
        .lock()
        .unwrap()
        .get(&session_id)
        .cloned()
        .ok_or("このセッションに worktree はありません")?;
    tauri::async_runtime::spawn_blocking(move || {
        let base = project_base(std::path::Path::new(&info.repo), std::path::Path::new(&info.path));
        let outcome = verify_worktree_scripts(&base);
        if !outcome.has_checks {
            return Ok(json!({ "hasTest": false, "hasTypecheck": false, "checks": [] }));
        }
        Ok(json!({
            "hasTest": true,
            "hasTypecheck": outcome.has_typecheck,
            "ok": outcome.ok,
            "pm": outcome.pm,
            "failedCheck": outcome.failed_check,
            "checks": outcome.checks,
            "tail": outcome.tail,
        }))
    })
    .await
    .map_err(|e| format!("worktree test task failed: {e}"))?
}

fn dir_epoch_secs(path: &std::path::Path) -> u64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.created().ok().or_else(|| m.modified().ok()))
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn worktrees_root_dir(state: &HostState) -> Option<PathBuf> {
    state
        .sessions_path
        .lock()
        .unwrap()
        .parent()
        .map(|p| p.join("worktrees"))
}

/// Phase 0 janitor audit: inspect tracked worktrees and AppData/worktrees
/// directories, reporting stale entries, orphaned histories (no common ancestor
/// with repo HEAD), missing directories, and unregistered orphan folders.
#[tauri::command]
async fn worktree_audit(
    state: State<'_, HostState>,
    stale_days: Option<u64>,
) -> Result<Value, String> {
    let stale_days = stale_days.unwrap_or(3).max(1);
    let tracked: Vec<(String, WorktreeInfo)> = state
        .worktrees
        .lock()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let root = worktrees_root_dir(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let stale_secs = stale_days.saturating_mul(86_400);
        let mut items: Vec<Value> = Vec::new();
        let mut tracked_paths: HashSet<PathBuf> = HashSet::new();

        for (session_id, info) in &tracked {
            let wt_path = PathBuf::from(&info.path);
            let exists = wt_path.exists();
            if let Ok(canon) = std::fs::canonicalize(&wt_path) {
                tracked_paths.insert(canon);
            } else {
                tracked_paths.insert(wt_path.clone());
            }
            let created_at = if info.created_at > 0 {
                info.created_at
            } else if exists {
                dir_epoch_secs(&wt_path)
            } else {
                0
            };
            let age_secs = if created_at > 0 && now >= created_at { now - created_at } else { 0 };
            let age_days = age_secs / 86_400;
            let stale = created_at > 0 && age_secs >= stale_secs;

            let mut reasons: Vec<&str> = Vec::new();
            if !exists {
                reasons.push("missing_dir");
            }
            if stale {
                reasons.push("stale");
            }

            let mut files: Vec<String> = Vec::new();
            if exists {
                if let Ok(st) = run_git_checked(&info.path, &["status", "--porcelain=v1"]) {
                    files = st
                        .lines()
                        .filter(|l| l.len() > 3)
                        .map(|l| l[3..].trim().to_string())
                        .collect();
                }
            }

            let repo_exists = std::path::Path::new(&info.repo).exists();
            let mut orphaned_history = false;
            let mut ahead: u64 = 0;
            if repo_exists {
                let branch_exists = run_git_checked(&info.repo, &["rev-parse", "--verify", &info.branch]).is_ok();
                if branch_exists {
                    let has_common_ancestor =
                        run_git_checked(&info.repo, &["merge-base", "HEAD", &info.branch]).is_ok();
                    if !has_common_ancestor {
                        orphaned_history = true;
                        reasons.push("orphaned_history");
                    } else {
                        ahead = run_git_checked(
                            &info.repo,
                            &["rev-list", "--count", &format!("HEAD..{}", info.branch)],
                        )
                        .ok()
                        .and_then(|s| s.trim().parse::<u64>().ok())
                        .unwrap_or(0);
                    }
                }
            }

            items.push(json!({
                "kind": "tracked",
                "sessionId": session_id,
                "branch": info.branch,
                "repo": info.repo,
                "path": info.path,
                "exists": exists,
                "createdAt": created_at,
                "ageDays": age_days,
                "stale": stale,
                "orphanedHistory": orphaned_history,
                "uncommittedCount": files.len(),
                "files": files.into_iter().take(12).collect::<Vec<_>>(),
                "ahead": ahead,
                "reasons": reasons,
            }));
        }

        if let Some(root_dir) = root.filter(|p| p.is_dir()) {
            if let Ok(entries) = std::fs::read_dir(&root_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_dir() {
                        continue;
                    }
                    let key = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
                    if tracked_paths.contains(&key) {
                        continue;
                    }
                    let created_at = dir_epoch_secs(&path);
                    let age_secs = if created_at > 0 && now >= created_at { now - created_at } else { 0 };
                    let age_days = age_secs / 86_400;
                    let mut files: Vec<String> = Vec::new();
                    if path.join(".git").exists() {
                        if let Ok(st) = run_git_checked(&path.to_string_lossy(), &["status", "--porcelain=v1"]) {
                            files = st
                                .lines()
                                .filter(|l| l.len() > 3)
                                .map(|l| l[3..].trim().to_string())
                                .collect();
                        }
                    }
                    let name = entry.file_name().to_string_lossy().to_string();
                    items.push(json!({
                        "kind": "unregistered_dir",
                        "sessionId": Value::Null,
                        "branch": name,
                        "repo": "",
                        "path": path.to_string_lossy().to_string(),
                        "exists": true,
                        "createdAt": created_at,
                        "ageDays": age_days,
                        "stale": created_at > 0 && age_secs >= stale_secs,
                        "orphanedHistory": false,
                        "uncommittedCount": files.len(),
                        "files": files.into_iter().take(12).collect::<Vec<_>>(),
                        "ahead": 0,
                        "reasons": ["unregistered_dir"],
                    }));
                }
            }
        }

        Ok(json!({
            "staleDays": stale_days,
            "trackedTotal": tracked.len(),
            "items": items,
        }))
    })
    .await
    .map_err(|e| format!("worktree audit task failed: {e}"))?
}

/// Discard a tracked worktree or an unregistered orphan folder under AppData/worktrees.
#[tauri::command]
async fn worktree_janitor_discard(
    state: State<'_, HostState>,
    kind: String,
    session_id: Option<String>,
    path: Option<String>,
) -> Result<Value, String> {
    if kind == "tracked" {
        let sid = session_id.ok_or("sessionId が指定されていません")?;
        let info = state
            .worktrees
            .lock()
            .unwrap()
            .get(&sid)
            .cloned()
            .ok_or("対象の worktree が見つかりません")?;
        tauri::async_runtime::spawn_blocking(move || {
            let wt_path = std::path::Path::new(&info.path);
            if wt_path.exists() {
                let _ = run_git_checked(&info.repo, &["worktree", "remove", "--force", &info.path]);
                if wt_path.exists() {
                    let _ = std::fs::remove_dir_all(wt_path);
                }
            }
            let _ = run_git_checked(&info.repo, &["worktree", "prune"]);
            let _ = run_git_checked(&info.repo, &["branch", "-D", &info.branch]);
            Ok::<(), String>(())
        })
        .await
        .map_err(|e| format!("worktree janitor task failed: {e}"))??;
        state.worktrees.lock().unwrap().remove(&sid);
        state.persist_worktrees();
        return Ok(json!({ "discarded": true }));
    }
    if kind == "unregistered_dir" {
        let target_str = path.ok_or("path が指定されていません")?;
        let root = worktrees_root_dir(&state).ok_or("worktrees ディレクトリが特定できません")?;
        let tracked_paths: Vec<PathBuf> = state
            .worktrees
            .lock()
            .unwrap()
            .values()
            .map(|info| PathBuf::from(&info.path))
            .collect();
        tauri::async_runtime::spawn_blocking(move || {
            let canon_root = std::fs::canonicalize(&root)
                .map_err(|e| format!("worktrees ルートを開けません: {e}"))?;
            let target = PathBuf::from(&target_str);
            let canon_target = std::fs::canonicalize(&target)
                .map_err(|e| format!("対象ディレクトリが見つかりません: {e}"))?;
            if canon_target.parent() != Some(canon_root.as_path()) || !canon_target.is_dir() {
                return Err("AppData の worktrees 配下以外のパスは削除できません".to_string());
            }
            if tracked_paths
                .iter()
                .filter_map(|p| std::fs::canonicalize(p).ok())
                .any(|p| p == canon_target)
            {
                return Err("管理中の worktree は unregistered_dir として削除できません".to_string());
            }
            std::fs::remove_dir_all(&canon_target)
                .map_err(|e| format!("ディレクトリの削除に失敗しました: {e}"))?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|e| format!("worktree janitor task failed: {e}"))??;
        return Ok(json!({ "discarded": true }));
    }
    Err(format!("不明な janitor 種別です: {kind}"))
}

/// git that fails loudly: Err carries stderr on a non-zero exit, unlike
/// run_git which is for display panes and always succeeds with text.
fn run_git_checked(cwd: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(cwd).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = cmd
        .output()
        .map_err(|e| format!("git failed to start: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if err.is_empty() { format!("git {:?} failed", args.first().copied().unwrap_or("")) } else { err })
    }
}

fn run_git(cwd: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(cwd).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = cmd
        .output()
        .map_err(|e| format!("git failed to start: {e}"))?;
    let mut text = String::from_utf8_lossy(&output.stdout).to_string();
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).to_string();
        if !err.trim().is_empty() {
            text.push_str(&err);
        }
    }
    Ok(text)
}

#[tauri::command]
async fn git_status(cwd: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_git(&cwd, &["status", "--porcelain=v1", "-b"])
    })
    .await
    .map_err(|e| format!("git status task failed: {e}"))?
}

#[tauri::command]
async fn git_diff(cwd: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let staged = run_git(&cwd, &["diff", "--cached"])?;
        let unstaged = run_git(&cwd, &["diff"])?;
        Ok(format!("{staged}{unstaged}"))
    })
    .await
    .map_err(|e| format!("git diff task failed: {e}"))?
}

/// True only when removing the worktree and its branch cannot lose work: no
/// uncommitted files, and nothing on the branch or on the worktree's own HEAD
/// (the agent may have detached it or switched branches) that the project's
/// HEAD lacks. Any git failure counts as "keep it".
fn worktree_is_disposable(info: &WorktreeInfo) -> bool {
    let merged = |dir: &str, range: &str| {
        run_git_checked(dir, &["rev-list", "--count", range]).is_ok_and(|n| n.trim() == "0")
    };
    let Ok(project_head) = run_git_checked(&info.repo, &["rev-parse", "HEAD"]) else { return false };
    run_git_checked(&info.path, &["status", "--porcelain=v1"]).is_ok_and(|s| s.trim().is_empty())
        && merged(&info.repo, &format!("HEAD..{}", info.branch))
        && merged(&info.path, &format!("{}..HEAD", project_head.trim()))
}

// ---------- Checkpoints ----------
// The worktree's files are recorded before every turn so a bad turn can be
// undone. Each checkpoint is a commit under refs/worktree/, a namespace git
// keeps private to this worktree and deletes together with it. The agent's
// branch and index are never touched while recording.

const CHECKPOINT_REFS: &str = "refs/worktree/aurqis/checkpoints";
const CHECKPOINT_LIMIT: usize = 30;

fn run_git_indexed(cwd: &str, index: &std::path::Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(cwd).args(args).env("GIT_INDEX_FILE", index);
    for role in ["AUTHOR", "COMMITTER"] {
        cmd.env(format!("GIT_{role}_NAME"), "AURQIS").env(format!("GIT_{role}_EMAIL"), "aurqis@localhost");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = cmd.output().map_err(|e| format!("git failed to start: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// Write every non-ignored file as a tree, through a throwaway copy of the
/// index (copying keeps git's stat cache, so unchanged files are not re-read).
fn snapshot_tree(path: &str) -> Result<(String, PathBuf), String> {
    let git_dir = PathBuf::from(run_git_checked(path, &["rev-parse", "--absolute-git-dir"])?.trim());
    let index = git_dir.join("aurqis-checkpoint-index");
    if git_dir.join("index").exists() {
        std::fs::copy(git_dir.join("index"), &index).map_err(|e| format!("cannot copy index: {e}"))?;
    }
    let tree = run_git_indexed(path, &index, &["add", "-A"])
        .and_then(|_| run_git_indexed(path, &index, &["write-tree"]));
    let _ = std::fs::remove_file(&index);
    tree.map(|tree| (tree, index))
}

/// Checkpoints as (id, kind, commit), oldest first. The id is the epoch
/// milliseconds at which it was taken.
fn list_checkpoints(path: &str) -> Result<Vec<(u64, String, String)>, String> {
    let out = run_git_checked(path, &["for-each-ref", "--format=%(refname:lstrip=4) %(objectname) %(contents:subject)", CHECKPOINT_REFS])?;
    let mut items: Vec<_> = out.lines().filter_map(|line| {
        let mut parts = line.splitn(3, ' ');
        let id = parts.next()?.parse().ok()?;
        let commit = parts.next()?.to_string();
        Some((id, parts.next().unwrap_or("turn").to_string(), commit))
    }).collect();
    items.sort();
    Ok(items)
}

fn create_checkpoint(path: &str, kind: &str) -> Result<u64, String> {
    let (tree, index) = snapshot_tree(path)?;
    let head = run_git_checked(path, &["rev-parse", "HEAD"])?.trim().to_string();
    let existing = list_checkpoints(path)?;
    if let Some((id, _, commit)) = existing.last() {
        let same = run_git_checked(path, &["rev-parse", &format!("{commit}^{{tree}}"), &format!("{commit}^")])
            .is_ok_and(|out| out.split_whitespace().eq([tree.as_str(), head.as_str()]));
        if same { return Ok(*id); }
    }
    let commit = run_git_indexed(path, &index, &["commit-tree", &tree, "-p", &head, "-m", kind])?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let id = now.max(existing.last().map_or(0, |(id, ..)| id + 1));
    run_git_checked(path, &["update-ref", &format!("{CHECKPOINT_REFS}/{id}"), &commit])?;
    for (old, ..) in existing.iter().take((existing.len() + 1).saturating_sub(CHECKPOINT_LIMIT)) {
        let _ = run_git_checked(path, &["update-ref", "-d", &format!("{CHECKPOINT_REFS}/{old}")]);
    }
    Ok(id)
}

fn checkpoint_commit(path: &str, id: u64) -> Result<String, String> {
    list_checkpoints(path)?
        .into_iter()
        .find(|(item, ..)| *item == id)
        .map(|(.., commit)| commit)
        .ok_or_else(|| "このチェックポイントは見つかりません".to_string())
}

/// Files that restoring `id` would change.
fn checkpoint_changes(path: &str, id: u64) -> Result<Vec<String>, String> {
    let commit = checkpoint_commit(path, id)?;
    let (tree, _) = snapshot_tree(path)?;
    let out = run_git_checked(path, &["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", &commit, &tree])?;
    Ok(out.lines().map(str::to_string).collect())
}

/// Put files and branch back to `id`. The present state is recorded first and
/// its id returned, so a restore can itself be undone (commits included).
fn restore_checkpoint(info: &WorktreeInfo, id: u64) -> Result<u64, String> {
    let path = info.path.as_str();
    let commit = checkpoint_commit(path, id)?;
    let current = run_git_checked(path, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    if current.trim() != info.branch {
        return Err(format!("作業ツリーが別のブランチ（{}）にあるため戻せません", current.trim()));
    }
    let undo = create_checkpoint(path, "restore")?;
    // Staging everything first lets read-tree delete files added since.
    run_git_checked(path, &["add", "-A"])?;
    run_git_checked(path, &["read-tree", "--reset", "-u", &commit])?;
    run_git_checked(path, &["reset", "-q", "--mixed", &format!("{commit}^")])?;
    Ok(undo)
}

impl HostState {
    /// Record the worktree before a turn. Never blocks the turn: a failure
    /// only means this turn cannot be undone.
    async fn checkpoint_before_turn(&self, session_id: &str) {
        let Some(info) = self.worktrees.lock().unwrap().get(session_id).cloned() else { return };
        let result = tauri::async_runtime::spawn_blocking(move || create_checkpoint(&info.path, "turn")).await;
        if let Ok(Err(err)) = result {
            eprintln!("[checkpoint] {session_id}: {err}");
        }
    }
}

#[tauri::command]
async fn worktree_checkpoints(state: State<'_, HostState>, session_id: String) -> Result<Value, String> {
    let info = state.worktrees.lock().unwrap().get(&session_id).cloned();
    let Some(info) = info else { return Ok(json!([])) };
    tauri::async_runtime::spawn_blocking(move || {
        let items = list_checkpoints(&info.path)?;
        Ok(items.into_iter().map(|(id, kind, _)| json!({ "id": id, "kind": kind })).collect())
    })
    .await
    .map_err(|e| format!("checkpoint task failed: {e}"))?
}

#[tauri::command]
async fn worktree_checkpoint_changes(
    state: State<'_, HostState>,
    session_id: String,
    id: u64,
) -> Result<Vec<String>, String> {
    let info = state.worktrees.lock().unwrap().get(&session_id).cloned()
        .ok_or("このセッションに worktree はありません")?;
    tauri::async_runtime::spawn_blocking(move || checkpoint_changes(&info.path, id))
        .await
        .map_err(|e| format!("checkpoint task failed: {e}"))?
}

#[tauri::command]
async fn worktree_restore(state: State<'_, HostState>, session_id: String, id: u64) -> Result<u64, String> {
    let info = state.worktrees.lock().unwrap().get(&session_id).cloned()
        .ok_or("このセッションに worktree はありません")?;
    let adapter_id = state.sessions.lock().unwrap().get(&session_id).cloned();
    if adapter_id.is_some_and(|adapter| state.has_active_turn_for_session(&adapter, &session_id)) {
        return Err("エージェントが応答中です。停止してから戻してください".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || restore_checkpoint(&info, id))
        .await
        .map_err(|e| format!("checkpoint task failed: {e}"))?
}

#[cfg(test)]
mod worktree_tests {
    use super::*;

    fn git(dir: &std::path::Path, args: &[&str]) -> String {
        run_git_checked(dir.to_str().unwrap(), args).unwrap()
    }

    fn commit(dir: &std::path::Path, name: &str, text: &str) {
        std::fs::write(dir.join(name), text).unwrap();
        git(dir, &["add", "-A"]);
        git(dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", name]);
    }

    struct Fixture { root: PathBuf, repo: PathBuf, info: WorktreeInfo }
    impl Drop for Fixture {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.root); }
    }

    fn fixture(name: &str) -> Fixture {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("aurqis-wt-{name}-{nanos}"));
        let (repo, wt) = (root.join("repo"), root.join("wt"));
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        commit(&repo, "a.txt", "a\n");
        git(&repo, &["worktree", "add", "-q", "-b", "aurqis2/s", wt.to_str().unwrap(), "HEAD"]);
        let info = WorktreeInfo {
            path: wt.to_string_lossy().into(), repo: repo.to_string_lossy().into(),
            branch: "aurqis2/s".into(), provision: String::new(), created_at: 0,
        };
        Fixture { root, repo, info }
    }

    #[test]
    fn untouched_or_merged_worktree_is_disposable() {
        let f = fixture("clean");
        assert!(worktree_is_disposable(&f.info));
        commit(std::path::Path::new(&f.info.path), "work.txt", "work\n");
        git(&f.repo, &["merge", "-q", "--ff-only", "aurqis2/s"]);
        assert!(worktree_is_disposable(&f.info));
    }

    #[test]
    fn uncommitted_changes_keep_the_worktree() {
        let f = fixture("dirty");
        std::fs::write(std::path::Path::new(&f.info.path).join("new.txt"), "x").unwrap();
        assert!(!worktree_is_disposable(&f.info));
    }

    #[test]
    fn unmerged_commits_keep_the_worktree() {
        let f = fixture("ahead");
        commit(std::path::Path::new(&f.info.path), "work.txt", "work\n");
        assert!(!worktree_is_disposable(&f.info));
    }

    #[test]
    fn detached_commits_keep_the_worktree() {
        let f = fixture("detached");
        let wt = std::path::Path::new(&f.info.path);
        git(wt, &["checkout", "-q", "--detach"]);
        commit(wt, "work.txt", "work\n");
        assert!(!worktree_is_disposable(&f.info));
    }

    #[test]
    fn git_failure_keeps_the_worktree() {
        let mut f = fixture("broken");
        f.info.branch = "aurqis2/missing".into();
        assert!(!worktree_is_disposable(&f.info));
    }

    fn read(f: &Fixture, name: &str) -> Option<String> {
        std::fs::read_to_string(std::path::Path::new(&f.info.path).join(name)).ok().map(|s| s.replace('\r', ""))
    }

    #[test]
    fn restore_brings_back_files_and_branch_and_can_be_undone() {
        let f = fixture("restore");
        let wt = std::path::Path::new(&f.info.path);
        std::fs::write(wt.join("draft.txt"), "draft\n").unwrap();
        let head = git(wt, &["rev-parse", "HEAD"]);
        let before = create_checkpoint(&f.info.path, "turn").unwrap();
        assert_eq!(git(wt, &["status", "--porcelain=v1"]).trim(), "?? draft.txt");

        std::fs::remove_file(wt.join("draft.txt")).unwrap();
        commit(wt, "a.txt", "broken\n");
        std::fs::write(wt.join("extra.txt"), "extra\n").unwrap();
        let mut changed = checkpoint_changes(&f.info.path, before).unwrap();
        changed.sort();
        assert_eq!(changed, ["a.txt", "draft.txt", "extra.txt"]);

        let undo = restore_checkpoint(&f.info, before).unwrap();
        assert_eq!(read(&f, "a.txt").as_deref(), Some("a\n"));
        assert_eq!(read(&f, "draft.txt").as_deref(), Some("draft\n"));
        assert_eq!(read(&f, "extra.txt"), None);
        assert_eq!(git(wt, &["rev-parse", "HEAD"]), head);
        assert_eq!(git(wt, &["status", "--porcelain=v1"]).trim(), "?? draft.txt");

        restore_checkpoint(&f.info, undo).unwrap();
        assert_eq!(read(&f, "a.txt").as_deref(), Some("broken\n"));
        assert_eq!(read(&f, "draft.txt"), None);
        assert_eq!(read(&f, "extra.txt").as_deref(), Some("extra\n"));
        assert_ne!(git(wt, &["rev-parse", "HEAD"]), head);
    }

    #[test]
    fn restore_leaves_ignored_files_alone() {
        let f = fixture("ignored");
        let wt = std::path::Path::new(&f.info.path);
        commit(wt, ".gitignore", ".env\n");
        let id = create_checkpoint(&f.info.path, "turn").unwrap();
        std::fs::write(wt.join(".env"), "KEY=1").unwrap();
        std::fs::write(wt.join("a.txt"), "changed\n").unwrap();
        restore_checkpoint(&f.info, id).unwrap();
        assert_eq!(read(&f, ".env").as_deref(), Some("KEY=1"));
        assert_eq!(read(&f, "a.txt").as_deref(), Some("a\n"));
    }

    #[test]
    fn checkpoints_skip_repeats_stay_private_and_are_capped() {
        let f = fixture("cap");
        let wt = std::path::Path::new(&f.info.path);
        let first = create_checkpoint(&f.info.path, "turn").unwrap();
        assert_eq!(create_checkpoint(&f.info.path, "turn").unwrap(), first);
        for n in 0..CHECKPOINT_LIMIT + 2 {
            std::fs::write(wt.join("a.txt"), format!("{n}\n")).unwrap();
            create_checkpoint(&f.info.path, "turn").unwrap();
        }
        let ids = list_checkpoints(&f.info.path).unwrap();
        assert_eq!(ids.len(), CHECKPOINT_LIMIT);
        assert!(ids.iter().all(|(id, ..)| *id != first));
        assert!(checkpoint_changes(&f.info.path, first).is_err());
        assert!(list_checkpoints(&f.info.repo).unwrap().is_empty());
        assert!(!git(&f.repo, &["log", "--all", "--format=%s"]).contains("turn"));
    }

    #[test]
    fn restore_refuses_another_branch() {
        let f = fixture("branch");
        let wt = std::path::Path::new(&f.info.path);
        let id = create_checkpoint(&f.info.path, "turn").unwrap();
        git(wt, &["checkout", "-q", "-b", "elsewhere"]);
        assert!(restore_checkpoint(&f.info, id).is_err());
    }
}
