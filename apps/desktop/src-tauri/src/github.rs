//! GitHub integration backed by the user's local `git` and `gh` CLI.
//!
//! No custom OAuth or token storage is performed here: authentication and
//! credential helpers are delegated entirely to the existing `git` / `gh`
//! installation. All subprocess execution happens inside
//! `tauri::async_runtime::spawn_blocking` so the UI thread never blocks.

use crate::{gitlab, HostState};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use tauri::State;

/// Check whether `path` is an existing regular file (and executable on Unix).
fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Find a CLI on `PATH`, then in `extra` locations that GUI launches may omit from it.
pub(crate) fn resolve_cli(name: &str, extra: Vec<PathBuf>) -> Option<PathBuf> {
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    let on_path = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).map(|dir| dir.join(&file)).collect::<Vec<_>>())
        .unwrap_or_default();
    on_path.into_iter().chain(extra).find(|p| is_executable_file(p))
}

pub(crate) fn resolve_gh_bin() -> Option<PathBuf> {
    #[cfg(windows)]
    let extra = vec![PathBuf::from(r"C:\Program Files\GitHub CLI\gh.exe")];
    #[cfg(not(windows))]
    let extra = {
        let mut dirs = vec![PathBuf::from("/opt/homebrew/bin/gh"), PathBuf::from("/usr/local/bin/gh")];
        if let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
            dirs.push(PathBuf::from(home).join(".local/bin/gh"));
        }
        dirs
    };
    resolve_cli("gh", extra)
}

/// Build an augmented `PATH` for `git` / `gh` subprocesses so `git`'s
/// `gh auth git-credential` helper reliably resolves `gh` even under GUI launches.
pub(crate) fn augmented_path() -> String {
    #[cfg(unix)]
    {
        let mut prefixes = vec![
            "/opt/homebrew/bin".to_string(),
            "/usr/local/bin".to_string(),
        ];
        if let Ok(home) = std::env::var("HOME") {
            if !home.is_empty() {
                prefixes.push(format!("{home}/.local/bin"));
            }
        }
        let current = std::env::var("PATH").unwrap_or_default();
        if current.is_empty() {
            prefixes.join(":")
        } else {
            format!("{}:{current}", prefixes.join(":"))
        }
    }
    #[cfg(windows)]
    {
        let prefix = r"C:\Program Files\GitHub CLI";
        let current = std::env::var("PATH").unwrap_or_default();
        if current.is_empty() {
            prefix.to_string()
        } else {
            format!("{prefix};{current}")
        }
    }
}

fn configure_subprocess(cmd: &mut Command) {
    cmd.env("PATH", augmented_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

fn run_git_raw(cwd: Option<&str>, args: &[&str]) -> Result<Output, String> {
    let mut cmd = Command::new("git");
    if let Some(dir) = cwd {
        cmd.arg("-C").arg(dir);
    }
    cmd.args(args);
    configure_subprocess(&mut cmd);
    cmd.output()
        .map_err(|e| format!("git を起動できませんでした: {e}"))
}

fn run_git_checked(cwd: &str, args: &[&str]) -> Result<String, String> {
    let output = run_git_raw(Some(cwd), args)?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("git {} failed", args.first().copied().unwrap_or(""))
        };
        Err(msg)
    }
}

fn combine_output(output: &Output) -> String {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    match (stdout.trim().is_empty(), stderr.trim().is_empty()) {
        (true, true) => String::new(),
        (false, true) => stdout.trim().to_string(),
        (true, false) => stderr.trim().to_string(),
        (false, false) => format!("{}\n{}", stdout.trim(), stderr.trim()),
    }
}

fn run_git_combined(cwd: &str, args: &[&str]) -> Result<String, String> {
    let output = run_git_raw(Some(cwd), args)?;
    let combined = combine_output(&output);
    if output.status.success() {
        Ok(combined)
    } else {
        Err(if combined.is_empty() {
            format!("git {} failed", args.first().copied().unwrap_or(""))
        } else {
            combined
        })
    }
}

fn cli_name(bin: &Path) -> std::borrow::Cow<'_, str> {
    bin.file_stem().unwrap_or_default().to_string_lossy()
}

fn run_cli_raw(bin: &Path, cwd: Option<&str>, args: &[&str]) -> Result<Output, String> {
    let mut cmd = Command::new(bin);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.args(args);
    configure_subprocess(&mut cmd);
    cmd.output()
        .map_err(|e| format!("{} を起動できませんでした: {e}", cli_name(bin)))
}

pub(crate) fn run_cli_checked(bin: &Path, cwd: Option<&str>, args: &[&str]) -> Result<String, String> {
    let output = run_cli_raw(bin, cwd, args)?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("{} {} failed", cli_name(bin), args.first().copied().unwrap_or(""))
        };
        Err(msg)
    }
}

fn is_valid_slug_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && !seg.starts_with('-')
        && seg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Parse a GitHub remote URL into `(repo_slug, web_url)`, e.g.
/// `("owner/repo", "https://github.com/owner/repo")`.
///
/// Supports:
/// - `https://github.com/owner/repo(.git)` (and `http://`)
/// - `git@github.com:owner/repo(.git)`
/// - `ssh://git@github.com/owner/repo(.git)`
pub(crate) fn parse_github_remote(remote_url: &str) -> Option<(String, String)> {
    let s = remote_url.trim();
    if s.is_empty() {
        return None;
    }

    let path_part = if let Some(rest) = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
    {
        let (authority, path) = rest.split_once('/')?;
        let host = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path
    } else if let Some(rest) = s.strip_prefix("ssh://") {
        let (authority, path) = rest.split_once('/')?;
        let host_port = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
        let host = host_port.split_once(':').map(|(h, _)| h).unwrap_or(host_port);
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path
    } else if let Some((lhs, path)) = s.split_once(':') {
        // SCP-like SSH syntax: git@github.com:owner/repo.git
        if lhs.contains('/') {
            return None;
        }
        let host = lhs.rsplit_once('@').map(|(_, h)| h).unwrap_or(lhs);
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path
    } else {
        return None;
    };

    let trimmed = path_part.trim_matches('/');
    let without_git = trimmed.strip_suffix(".git").unwrap_or(trimmed).trim_end_matches('/');
    let mut parts = without_git.split('/');
    let owner = parts.next()?;
    let repo = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if !is_valid_slug_segment(owner) || !is_valid_slug_segment(repo) {
        return None;
    }
    let slug = format!("{owner}/{repo}");
    let web_url = format!("https://github.com/{slug}");
    Some((slug, web_url))
}

/// Validate an external URL before handing it to the OS browser launcher.
/// Only `https://` and `http://` URLs with no whitespace, control characters,
/// or shell/HTML metacharacters (`"`, `<`, `>`, `|`, `^`, `` ` ``) are allowed.
pub(crate) fn validate_http_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("URL が空です".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("不正な URL です".to_string());
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '<' | '>' | '|' | '^' | '`')
    }) {
        return Err("URL に使用できない文字が含まれています".to_string());
    }
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "http:// または https:// の URL のみ開けます".to_string())?;
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() || host.starts_with('.') {
        return Err("URL のホスト名が不正です".to_string());
    }
    Ok(trimmed)
}

/// Validate a target folder name for cloning. Rejects empty strings, path
/// separators, `.` / `..`, `:`, null bytes, control characters, and leading `-`.
pub(crate) fn validate_folder_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("フォルダ名を入力してください".to_string());
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains("..") {
        return Err("フォルダ名に '.' や '..' は使用できません".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("フォルダ名は '-' で始められません".to_string());
    }
    if trimmed
        .chars()
        .any(|c| c == '/' || c == '\\' || c == ':' || c == '\0' || c.is_control())
    {
        return Err("フォルダ名に使用できない文字が含まれています".to_string());
    }
    Ok(trimmed.to_string())
}

/// Normalize and validate a repository clone specification into
/// `(clone_url, inferred_repo_name)`.
///
/// Accepts:
/// - `owner/repo` shorthand (strict `[A-Za-z0-9._-]+/[A-Za-z0-9._-]+`)
/// - `https://...` / `http://...`
/// - `git@...`
/// - `ssh://...`
pub(crate) fn normalize_clone_url(raw: &str) -> Result<(String, String), String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("リポジトリ URL または owner/repo を入力してください".to_string());
    }
    if s.starts_with('-') {
        return Err("リポジトリ URL は '-' で始められません".to_string());
    }
    if s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("リポジトリ URL に空白や制御文字を含めることはできません".to_string());
    }

    let validate_authority = |authority: &str| -> Result<(), String> {
        let host_port = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
        let host = host_port.split_once(':').map(|(h, _)| h).unwrap_or(host_port);
        if authority.is_empty()
            || authority.starts_with('-')
            || host.is_empty()
            || host.starts_with('-')
        {
            return Err("ホスト名が不正です".to_string());
        }
        Ok(())
    };

    let infer_from_path = |path: &str| -> Result<String, String> {
        let trimmed = path.trim_matches('/');
        let last = trimmed
            .rsplit('/')
            .next()
            .unwrap_or("")
            .strip_suffix(".git")
            .unwrap_or_else(|| trimmed.rsplit('/').next().unwrap_or(""));
        validate_folder_name(last)
            .map_err(|_| "リポジトリ URL からリポジトリ名を判別できません".to_string())
    };

    if let Some(rest) = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
    {
        let (host, path) = rest
            .split_once('/')
            .ok_or_else(|| "リポジトリのパスが含まれていません".to_string())?;
        validate_authority(host)?;
        let repo = infer_from_path(path)?;
        return Ok((s.to_string(), repo));
    }

    if let Some(rest) = s.strip_prefix("ssh://") {
        let (host, path) = rest
            .split_once('/')
            .ok_or_else(|| "SSH URL にリポジトリパスが含まれていません".to_string())?;
        validate_authority(host)?;
        let repo = infer_from_path(path)?;
        return Ok((s.to_string(), repo));
    }

    if let Some(rest) = s.strip_prefix("git@") {
        let (host, path) = rest
            .split_once(':')
            .ok_or_else(|| "SSH URL の形式が不正です（git@host:owner/repo）".to_string())?;
        if host.is_empty() || host.contains('/') || host.starts_with('-') {
            return Err("SSH URL のホスト名が不正です".to_string());
        }
        let repo = infer_from_path(path)?;
        return Ok((s.to_string(), repo));
    }

    // owner/repo shorthand
    if !s.contains("://") && !s.contains(':') {
        let mut parts = s.split('/');
        if let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) {
            let repo_clean = repo.strip_suffix(".git").unwrap_or(repo);
            if is_valid_slug_segment(owner) && is_valid_slug_segment(repo_clean) {
                let name = validate_folder_name(repo_clean)?;
                let url = format!("https://github.com/{owner}/{name}.git");
                return Ok((url, name));
            }
        }
    }

    Err("対応している形式は owner/repo、https://、http://、git@、ssh:// です".to_string())
}

/// Summarize `statusCheckRollup` from `gh pr list --json statusCheckRollup`
/// into `"fail"`, `"pending"`, `"pass"`, or `"none"`.
pub(crate) fn summarize_checks(rollup: Option<&Value>) -> &'static str {
    let Some(arr) = rollup.and_then(Value::as_array) else {
        return "none";
    };
    if arr.is_empty() {
        return "none";
    }

    let mut has_fail = false;
    let mut has_pending = false;
    let mut pass_count = 0usize;

    for item in arr {
        let token = item
            .get("conclusion")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| item.get("state").and_then(Value::as_str).filter(|s| !s.is_empty()))
            .or_else(|| item.get("status").and_then(Value::as_str).filter(|s| !s.is_empty()))
            .unwrap_or("")
            .to_ascii_uppercase();

        match token.as_str() {
            "FAILURE" | "ERROR" | "TIMED_OUT" | "ACTION_REQUIRED" | "CANCELLED"
            | "STARTUP_FAILURE" => {
                has_fail = true;
            }
            "IN_PROGRESS" | "QUEUED" | "PENDING" | "EXPECTED" | "WAITING" | "REQUESTED" => {
                has_pending = true;
            }
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => {
                pass_count += 1;
            }
            _ => {}
        }
    }

    if has_fail {
        "fail"
    } else if has_pending {
        "pending"
    } else if pass_count == arr.len() {
        "pass"
    } else {
        "none"
    }
}

pub(crate) fn truncate_chars(s: &str, max_chars: usize) -> String {
    if let Some((idx, _)) = s.char_indices().nth(max_chars) {
        s[..idx].to_string()
    } else {
        s.to_string()
    }
}

fn extract_pr_url(stdout: &str) -> Result<&str, String> {
    stdout
        .lines()
        .rev()
        .filter_map(|line| validate_http_url(line).ok())
        .find(|line| {
            let Ok(url) = url::Url::parse(line) else { return false };
            let mut parts = url.path().trim_end_matches('/').rsplit('/');
            let number = parts.next().unwrap_or("");
            parts.next() == Some("pull") && number.parse::<u64>().is_ok_and(|n| n > 0)
        })
        .ok_or_else(|| {
            "gh の出力から作成済み PR の URL を確認できませんでした。PR 一覧を確認してください".into()
        })
}

fn map_pr_list(raw_json: &str) -> Result<Vec<Value>, String> {
    let items: Vec<Value> =
        serde_json::from_str(raw_json).map_err(|e| format!("PR JSON parse error: {e}"))?;
    Ok(items
        .into_iter()
        .map(|item| {
            let checks = summarize_checks(item.get("statusCheckRollup"));
            let author = item
                .get("author")
                .and_then(|a| a.get("login"))
                .and_then(Value::as_str)
                .unwrap_or("");
            json!({
                "number": item.get("number").and_then(Value::as_u64).unwrap_or(0),
                "title": item.get("title").and_then(Value::as_str).unwrap_or(""),
                "state": item.get("state").and_then(Value::as_str).unwrap_or("OPEN"),
                "isDraft": item.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
                "author": author,
                "headRefName": item.get("headRefName").and_then(Value::as_str).unwrap_or(""),
                "baseRefName": item.get("baseRefName").and_then(Value::as_str).unwrap_or(""),
                "url": item.get("url").and_then(Value::as_str).unwrap_or(""),
                "updatedAt": item.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
                "checksState": checks,
            })
        })
        .collect())
}

fn map_issue_list(raw_json: &str) -> Result<Vec<Value>, String> {
    let items: Vec<Value> =
        serde_json::from_str(raw_json).map_err(|e| format!("Issue JSON parse error: {e}"))?;
    Ok(items
        .into_iter()
        .map(|item| {
            let author = item
                .get("author")
                .and_then(|a| a.get("login"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let labels: Vec<String> = item
                .get("labels")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|l| l.get("name").and_then(Value::as_str).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let body = truncate_chars(item.get("body").and_then(Value::as_str).unwrap_or(""), 1500);
            json!({
                "number": item.get("number").and_then(Value::as_u64).unwrap_or(0),
                "title": item.get("title").and_then(Value::as_str).unwrap_or(""),
                "state": item.get("state").and_then(Value::as_str).unwrap_or("OPEN"),
                "author": author,
                "labels": labels,
                "url": item.get("url").and_then(Value::as_str).unwrap_or(""),
                "updatedAt": item.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
                "body": body,
            })
        })
        .collect())
}

fn check_gh_authed(gh_bin: &Path) -> bool {
    run_cli_raw(gh_bin, None, &["auth", "status"])
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[tauri::command]
pub(crate) async fn open_url(url: String) -> Result<(), String> {
    let valid_url = validate_http_url(&url)?.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        crate::link_opener::spawn_os_open(std::ffi::OsStr::new(&valid_url), false)
    })
    .await
    .map_err(|e| format!("open_url task failed: {e}"))?
}

/// `origin`, or the first remote when there is no `origin`.
fn remote_url(cwd: &str) -> Option<String> {
    let url_of = |name: &str| {
        run_git_checked(cwd, &["remote", "get-url", name]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    };
    url_of("origin").or_else(|| {
        let remotes = run_git_checked(cwd, &["remote"]).ok()?;
        url_of(remotes.lines().map(str::trim).find(|l| !l.is_empty())?)
    })
}

/// Pull and merge requests are created from `origin`, where the branch is pushed.
fn gitlab_origin(cwd: &str) -> Option<gitlab::Project> {
    gitlab::parse_remote(&run_git_checked(cwd, &["remote", "get-url", "origin"]).ok()?)
}

fn require_gh() -> Result<PathBuf, String> {
    resolve_gh_bin().ok_or_else(|| "gh CLI が見つかりません。GitHub CLI をインストールしてください".to_string())
}

#[tauri::command]
pub(crate) async fn github_overview(cwd: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let gh_bin = resolve_gh_bin();
        let gh_available = gh_bin.is_some();
        let gh_authed = gh_bin.as_deref().map(check_gh_authed).unwrap_or(false);

        let is_git_repo = !cwd.trim().is_empty()
            && Path::new(&cwd).exists()
            && run_git_checked(&cwd, &["rev-parse", "--is-inside-work-tree"])
                .map(|s| s.trim() == "true")
                .unwrap_or(false);

        if !is_git_repo {
            return Ok(json!({
                "isGitRepo": false,
                "branch": Value::Null,
                "upstream": Value::Null,
                "ahead": 0,
                "behind": 0,
                "remoteUrl": Value::Null,
                "webUrl": Value::Null,
                "repoSlug": Value::Null,
                "ghAvailable": gh_available,
                "ghAuthed": gh_authed,
                "ghError": Value::Null,
                "prs": [],
                "issues": [],
            }));
        }

        let branch: Option<String> = match run_git_checked(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"]) {
            Ok(b) => {
                let trimmed = b.trim();
                if trimmed == "HEAD" || trimmed.is_empty() {
                    run_git_checked(&cwd, &["rev-parse", "--short", "HEAD"])
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                } else {
                    Some(trimmed.to_string())
                }
            }
            Err(_) => run_git_checked(&cwd, &["symbolic-ref", "--short", "HEAD"])
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        };

        let upstream: Option<String> = run_git_checked(
            &cwd,
            &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
        )
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

        let (behind, ahead): (u64, u64) = if upstream.is_some() {
            run_git_checked(&cwd, &["rev-list", "--left-right", "--count", "@{u}...HEAD"])
                .ok()
                .and_then(|s| {
                    let mut parts = s.split_whitespace();
                    let b = parts.next()?.parse::<u64>().ok()?;
                    let a = parts.next()?.parse::<u64>().ok()?;
                    Some((b, a))
                })
                .unwrap_or((0, 0))
        } else {
            (0, 0)
        };

        let remote_url = remote_url(&cwd);
        if let Some(project) = remote_url.as_deref().and_then(gitlab::parse_remote) {
            let glab = gitlab::resolve_glab();
            let authed = glab.as_deref().is_some_and(|bin| gitlab::authed(bin, &project));
            let (lists, error) = match glab.as_deref().filter(|_| authed).map(|bin| gitlab::lists(bin, &project)) {
                Some(Ok(lists)) => (lists, None),
                Some(Err(e)) => (Default::default(), Some(e)),
                None => Default::default(),
            };
            return Ok(json!({
                "forge": "gitlab", "isGitRepo": true, "branch": branch, "upstream": upstream, "ahead": ahead, "behind": behind,
                "remoteUrl": remote_url, "webUrl": project.web_url(), "repoSlug": project.path,
                "ghAvailable": glab.is_some(), "ghAuthed": authed, "ghError": error, "prs": lists.0, "issues": lists.1,
            }));
        }

        let (repo_slug, web_url) = match remote_url.as_deref().and_then(parse_github_remote) {
            Some((slug, web)) => (Some(slug), Some(web)),
            None => (None, None),
        };

        let mut prs: Vec<Value> = Vec::new();
        let mut issues: Vec<Value> = Vec::new();
        let mut gh_errors: Vec<String> = Vec::new();

        if gh_available && gh_authed && repo_slug.is_some() {
            if let Some(bin) = gh_bin.as_deref() {
                let cwd_ref = cwd.as_str();
                let (pr_res, issue_res) = std::thread::scope(|scope| {
                    let pr_handle = scope.spawn(|| {
                        run_cli_checked(
                            bin,
                            Some(cwd_ref),
                            &[
                                "pr",
                                "list",
                                "--limit",
                                "20",
                                "--state",
                                "open",
                                "--json",
                                "number,title,state,isDraft,author,headRefName,baseRefName,url,updatedAt,statusCheckRollup",
                            ],
                        )
                        .and_then(|raw| map_pr_list(&raw))
                    });
                    let issue_handle = scope.spawn(|| {
                        run_cli_checked(
                            bin,
                            Some(cwd_ref),
                            &[
                                "issue",
                                "list",
                                "--limit",
                                "20",
                                "--state",
                                "open",
                                "--json",
                                "number,title,state,author,labels,url,updatedAt,body",
                            ],
                        )
                        .and_then(|raw| map_issue_list(&raw))
                    });
                    (
                        pr_handle
                            .join()
                            .unwrap_or_else(|_| Err("pr list thread panicked".to_string())),
                        issue_handle
                            .join()
                            .unwrap_or_else(|_| Err("issue list thread panicked".to_string())),
                    )
                });

                match pr_res {
                    Ok(list) => prs = list,
                    Err(e) => gh_errors.push(truncate_chars(&e, 300)),
                }
                match issue_res {
                    Ok(list) => issues = list,
                    Err(e) => gh_errors.push(truncate_chars(&e, 300)),
                }
            }
        }

        let gh_error: Option<String> = if gh_errors.is_empty() {
            None
        } else {
            Some(gh_errors.join(" / "))
        };

        Ok(json!({
            "isGitRepo": true,
            "branch": branch,
            "upstream": upstream,
            "ahead": ahead,
            "behind": behind,
            "remoteUrl": remote_url,
            "webUrl": web_url,
            "repoSlug": repo_slug,
            "ghAvailable": gh_available,
            "ghAuthed": gh_authed,
            "ghError": gh_error,
            "prs": prs,
            "issues": issues,
        }))
    })
    .await
    .map_err(|e| format!("github_overview task failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn git_sync(cwd: String, action: String) -> Result<Value, String> {
    let action_norm = action.trim().to_string();
    if !matches!(action_norm.as_str(), "fetch" | "pull" | "push") {
        return Err(format!("不正な git_sync アクションです: {action}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let output = match action_norm.as_str() {
            "fetch" => run_git_combined(&cwd, &["fetch", "--prune"])?,
            "pull" => run_git_combined(&cwd, &["pull", "--ff-only"])?,
            "push" => {
                let has_upstream = run_git_checked(&cwd, &["rev-parse", "--abbrev-ref", "@{u}"])
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                if has_upstream {
                    run_git_combined(&cwd, &["push"])?
                } else {
                    run_git_combined(&cwd, &["push", "-u", "origin", "HEAD"])?
                }
            }
            _ => unreachable!(),
        };
        Ok(json!({ "ok": true, "output": output }))
    })
    .await
    .map_err(|e| format!("git_sync task failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn github_list_repos(query: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(gh_bin) = resolve_gh_bin() else {
            return Ok(json!({
                "ghAvailable": false,
                "ghAuthed": false,
                "repos": [],
                "error": Value::Null,
            }));
        };
        if !check_gh_authed(&gh_bin) {
            return Ok(json!({
                "ghAvailable": true,
                "ghAuthed": false,
                "repos": [],
                "error": Value::Null,
            }));
        }

        let raw = match run_cli_checked(
            &gh_bin,
            None,
            &[
                "repo",
                "list",
                "--limit",
                "50",
                "--json",
                "nameWithOwner,name,description,url,isPrivate,updatedAt",
            ],
        ) {
            Ok(r) => r,
            Err(e) => {
                return Ok(json!({
                    "ghAvailable": true,
                    "ghAuthed": true,
                    "repos": [],
                    "error": truncate_chars(&e, 400),
                }));
            }
        };

        let items: Vec<Value> = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(e) => {
                return Ok(json!({
                    "ghAvailable": true,
                    "ghAuthed": true,
                    "repos": [],
                    "error": format!("リポジトリ一覧の解析に失敗しました: {e}"),
                }));
            }
        };

        let needle = query
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_lowercase());

        let repos: Vec<Value> = items
            .into_iter()
            .filter_map(|item| {
                let name_with_owner = item
                    .get("nameWithOwner")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                let description = item
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let url = item.get("url").and_then(Value::as_str).unwrap_or("");
                let is_private = item
                    .get("isPrivate")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let updated_at = item
                    .get("updatedAt")
                    .and_then(Value::as_str)
                    .unwrap_or("");

                if let Some(ref q) = needle {
                    if !name_with_owner.to_lowercase().contains(q)
                        && !description.to_lowercase().contains(q)
                    {
                        return None;
                    }
                }

                Some(json!({
                    "nameWithOwner": name_with_owner,
                    "name": name,
                    "description": description,
                    "url": url,
                    "isPrivate": is_private,
                    "updatedAt": updated_at,
                }))
            })
            .collect();

        Ok(json!({
            "ghAvailable": true,
            "ghAuthed": true,
            "repos": repos,
            "error": Value::Null,
        }))
    })
    .await
    .map_err(|e| format!("github_list_repos task failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn github_clone_repo(
    repo_url: String,
    parent_dir: String,
    folder_name: Option<String>,
) -> Result<Value, String> {
    let (clone_url, inferred_name) = normalize_clone_url(&repo_url)?;
    let raw_name = folder_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&inferred_name);
    let name = validate_folder_name(raw_name)?;
    let parent_trimmed = parent_dir.trim().to_string();
    if parent_trimmed.is_empty() {
        return Err("保存先親フォルダを指定してください".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let parent_path = PathBuf::from(&parent_trimmed);
        std::fs::create_dir_all(&parent_path)
            .map_err(|e| format!("保存先フォルダを作成できませんでした: {e}"))?;
        let target = parent_path.join(&name);
        if target.exists() {
            return Err(format!(
                "同名のフォルダが既に存在します: {}",
                target.display()
            ));
        }

        let target_str = target.to_string_lossy().to_string();
        let output = run_git_raw(None, &["clone", "--", &clone_url, &target_str])?;
        if !output.status.success() {
            let err = combine_output(&output);
            return Err(if err.is_empty() {
                "git clone に失敗しました".to_string()
            } else {
                err
            });
        }

        Ok(json!({
            "path": target_str,
            "name": name,
        }))
    })
    .await
    .map_err(|e| format!("github_clone_repo task failed: {e}"))?
}

/// Failed checks of a pull request as (name, url), from `statusCheckRollup`.
fn failed_checks(rollup: &Value) -> Vec<(String, String)> {
    let text = |item: &Value, keys: [&str; 2]| {
        keys.iter().find_map(|k| item[*k].as_str().filter(|s| !s.is_empty())).unwrap_or("").to_string()
    };
    rollup.as_array().into_iter().flatten()
        .filter(|item| summarize_checks(Some(&Value::Array(vec![(*item).clone()]))) == "fail")
        .map(|item| (text(item, ["name", "context"]), text(item, ["detailsUrl", "targetUrl"])))
        .collect()
}

/// The job id in a GitHub Actions link (`.../actions/runs/<run>/job/<job>`).
fn actions_job_id(link: &str) -> Option<String> {
    let url = url::Url::parse(link).ok()?;
    let parts: Vec<&str> = url.path_segments()?.collect();
    let at = parts.iter().position(|p| *p == "job")?;
    let id = *parts.get(at + 1)?;
    (parts.contains(&"actions") && !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then(|| id.to_string())
}

/// The part of `gh run view --log-failed` leading up to the failure, without
/// its job/step/time columns. Post-job cleanup follows the last error line, so
/// the plain end of the log rarely says what went wrong.
fn tail_job_log(raw: &str) -> String {
    let mut lines: Vec<&str> = raw.lines()
        .map(|line| line.splitn(3, '\t').last().unwrap_or(line))
        .map(|line| match line.split_once(' ') {
            Some((time, rest)) if time.ends_with('Z') && time.contains('T') => rest,
            _ => line,
        })
        .collect();
    if let Some(error) = lines.iter().rposition(|line| line.starts_with("##[error]")) {
        lines.truncate(error + 1);
    }
    let text = lines[lines.len().saturating_sub(120)..].join("\n");
    let skip = text.chars().count().saturating_sub(8000);
    text.chars().skip(skip).collect::<String>().trim().to_string()
}

#[tauri::command]
pub(crate) async fn github_pr_failures(cwd: String, number: u64) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(project) = remote_url(&cwd).as_deref().and_then(gitlab::parse_remote) {
            return gitlab::failures(&project, number);
        }
        let gh_bin = require_gh()?;
        let raw = run_cli_checked(&gh_bin, Some(&cwd), &["pr", "view", &number.to_string(), "--json", "statusCheckRollup"])?;
        let pr: Value = serde_json::from_str(&raw).map_err(|e| format!("PR JSON parse error: {e}"))?;
        let mut logs = 0;
        Ok(failed_checks(&pr["statusCheckRollup"]).into_iter().map(|(name, url)| {
            // Each log is a separate download; the first few are enough to start on.
            let job = actions_job_id(&url).filter(|_| logs < 3);
            let log = job.and_then(|id| {
                logs += 1;
                run_cli_checked(&gh_bin, Some(&cwd), &["run", "view", "--job", &id, "--log-failed"]).ok()
            });
            json!({ "name": name, "url": url, "log": log.map(|l| tail_job_log(&l)).unwrap_or_default() })
        }).collect())
    })
    .await
    .map_err(|e| format!("github_pr_failures task failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn github_create_pr(
    cwd: String,
    title: String,
    body: String,
    draft: Option<bool>,
) -> Result<Value, String> {
    let title_trimmed = title.trim().to_string();
    if title_trimmed.is_empty() {
        return Err("PR タイトルを入力してください".to_string());
    }
    let is_draft = draft == Some(true);

    tauri::async_runtime::spawn_blocking(move || {
        let project = gitlab_origin(&cwd);
        if project.is_none() {
            require_gh()?;
        }

        let branch = run_git_checked(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"])?
            .trim()
            .to_string();
        if branch.is_empty() || branch == "HEAD" {
            return Err(
                "detached HEAD 状態では PR を作成できません。ブランチに切り替えてください"
                    .to_string(),
            );
        }
        if branch.starts_with('-') {
            return Err(format!("不正なブランチ名です: {branch}"));
        }

        run_git_combined(&cwd, &["push", "-u", "origin", "--", &branch])?;
        if let Some(project) = &project {
            return Ok(json!({ "url": gitlab::create(project, &branch, &title_trimmed, &body, is_draft)?, "branch": branch }));
        }

        let title_arg = format!("--title={title_trimmed}");
        let body_arg = format!("--body={body}");
        let mut args: Vec<&str> = vec!["pr", "create", &title_arg, &body_arg];
        if is_draft {
            args.push("--draft");
        }
        let stdout = run_cli_checked(&require_gh()?, Some(&cwd), &args)?;
        let pr_url = extract_pr_url(&stdout)?;
        Ok(json!({
            "url": pr_url,
            "branch": branch,
        }))
    })
    .await
    .map_err(|e| format!("github_create_pr task failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn worktree_create_pr(
    state: State<'_, HostState>,
    session_id: String,
    title: String,
    body: String,
    draft: Option<bool>,
) -> Result<Value, String> {
    let info = state.worktrees.lock().unwrap().get(&session_id).cloned();
    create_worktree_pr(info, title, body, draft).await
}

pub(crate) async fn create_worktree_pr(
    info: Option<crate::WorktreeInfo>,
    title: String,
    body: String,
    draft: Option<bool>,
) -> Result<Value, String> {
    let info = info.ok_or("このセッションに worktree はありません")?;
    let title_trimmed = title.trim().to_string();
    if title_trimmed.is_empty() {
        return Err("PR タイトルを入力してください".to_string());
    }
    let is_draft = draft == Some(true);

    tauri::async_runtime::spawn_blocking(move || {
        let project = gitlab_origin(&info.repo);
        if project.is_none() {
            require_gh()?;
        }

        if info.branch.is_empty() || info.branch.starts_with('-') {
            return Err(format!("不正なブランチ名です: {}", info.branch));
        }

        let count_ahead = || -> u64 {
            run_git_checked(
                &info.repo,
                &["rev-list", "--count", &format!("HEAD..{}", info.branch)],
            )
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0)
        };

        let status = run_git_checked(&info.path, &["status", "--porcelain=v1"])?;
        if !status.trim().is_empty() {
            run_git_checked(&info.path, &["add", "-A"])?;
            let msg_arg = format!("--message={title_trimmed}");
            run_git_checked(&info.path, &["commit", &msg_arg])?;
        }

        let ahead = count_ahead();
        if ahead == 0 {
            return Err("PRを作成できる変更がありません".to_string());
        }

        run_git_combined(&info.repo, &["push", "-u", "origin", "--", &info.branch])?;
        if let Some(project) = &project {
            return Ok(json!({ "url": gitlab::create(project, &info.branch, &title_trimmed, &body, is_draft)?, "branch": info.branch }));
        }

        let head_arg = format!("--head={}", info.branch);
        let title_arg = format!("--title={title_trimmed}");
        let body_arg = format!("--body={body}");
        let mut args: Vec<&str> = vec!["pr", "create", &head_arg, &title_arg, &body_arg];
        if is_draft {
            args.push("--draft");
        }
        let stdout = run_cli_checked(&require_gh()?, Some(&info.repo), &args)?;
        let pr_url = extract_pr_url(&stdout)?;

        Ok(json!({
            "url": pr_url,
            "branch": info.branch,
        }))
    })
    .await
    .map_err(|e| format!("worktree_create_pr task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_checks_cover_actions_and_commit_statuses() {
        let rollup = json!([
            {"name": "build", "conclusion": "SUCCESS", "detailsUrl": "https://x/1"},
            {"name": "test", "conclusion": "FAILURE", "detailsUrl": "https://github.com/o/r/actions/runs/12/job/34"},
            {"context": "ci/other", "state": "ERROR", "targetUrl": "https://ci.example/9"},
            {"name": "lint", "status": "IN_PROGRESS", "conclusion": ""}
        ]);
        assert_eq!(failed_checks(&rollup), [
            ("test".to_string(), "https://github.com/o/r/actions/runs/12/job/34".to_string()),
            ("ci/other".to_string(), "https://ci.example/9".to_string()),
        ]);
        assert!(failed_checks(&Value::Null).is_empty());
    }

    #[test]
    fn job_ids_only_come_from_actions_links() {
        assert_eq!(actions_job_id("https://github.com/o/r/actions/runs/12/job/34?pr=5").as_deref(), Some("34"));
        assert_eq!(actions_job_id("https://ci.example/job/34"), None);
        assert_eq!(actions_job_id("https://github.com/o/r/actions/runs/12/job/--web"), None);
    }

    #[test]
    fn job_log_keeps_the_end_without_columns() {
        let raw = (0..200).map(|n| format!("test\tRun tests\t2026-12-15T01:02:03.4567890Z line {n}\n")).collect::<String>();
        let tail = tail_job_log(&raw);
        assert!(tail.starts_with("line 80\n") && tail.ends_with("line 199"));
        assert_eq!(tail_job_log("plain words here"), "plain words here");
        let failed = "t\ts\t2026-12-15T01:02:03Z FAIL\nt\ts\t2026-12-15T01:02:04Z ##[error]exit code 1.\nt\ts\t2026-12-15T01:02:05Z Post job cleanup.\n";
        assert_eq!(tail_job_log(failed), "FAIL\n##[error]exit code 1.");
    }

    #[test]
    fn parse_github_remote_supports_https_and_ssh_variants() {
        assert_eq!(
            parse_github_remote("https://github.com/octocat/hello-world"),
            Some((
                "octocat/hello-world".to_string(),
                "https://github.com/octocat/hello-world".to_string()
            ))
        );
        assert_eq!(
            parse_github_remote("https://github.com/octocat/hello-world.git"),
            Some((
                "octocat/hello-world".to_string(),
                "https://github.com/octocat/hello-world".to_string()
            ))
        );
        assert_eq!(
            parse_github_remote("https://user@github.com/octocat/hello.world.git/"),
            Some((
                "octocat/hello.world".to_string(),
                "https://github.com/octocat/hello.world".to_string()
            ))
        );
        assert_eq!(
            parse_github_remote("git@github.com:octocat/hello-world.git"),
            Some((
                "octocat/hello-world".to_string(),
                "https://github.com/octocat/hello-world".to_string()
            ))
        );
        assert_eq!(
            parse_github_remote("git@github.com:octocat/hello-world"),
            Some((
                "octocat/hello-world".to_string(),
                "https://github.com/octocat/hello-world".to_string()
            ))
        );
        assert_eq!(
            parse_github_remote("ssh://git@github.com/octocat/hello-world.git"),
            Some((
                "octocat/hello-world".to_string(),
                "https://github.com/octocat/hello-world".to_string()
            ))
        );
        assert_eq!(
            parse_github_remote("ssh://git@github.com:22/octocat/hello-world"),
            Some((
                "octocat/hello-world".to_string(),
                "https://github.com/octocat/hello-world".to_string()
            ))
        );
    }

    #[test]
    fn parse_github_remote_rejects_non_github_and_malformed() {
        for bad in [
            "",
            "https://gitlab.com/octocat/hello-world.git",
            "https://github.com.evil.com/octocat/hello-world",
            "https://evil-github.com/octocat/hello-world",
            "git@gitlab.com:octocat/hello-world.git",
            "ssh://git@bitbucket.org/octocat/hello-world.git",
            "https://github.com/octocat",
            "https://github.com/octocat/hello/extra",
            "/Users/dev/repo",
        ] {
            assert_eq!(parse_github_remote(bad), None, "should reject {bad:?}");
        }
    }

    #[test]
    fn validate_http_url_accepts_http_https_and_rejects_unsafe() {
        assert_eq!(
            validate_http_url("https://github.com/octocat/hello-world/pull/1"),
            Ok("https://github.com/octocat/hello-world/pull/1")
        );
        assert_eq!(
            validate_http_url("  http://localhost:3000/test?a=1&b=2  "),
            Ok("http://localhost:3000/test?a=1&b=2")
        );
        assert_eq!(
            validate_http_url("http://[::1]:8080/test"),
            Ok("http://[::1]:8080/test")
        );
        for bad in [
            "",
            "   ",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "-flag",
            "https://github.com/a b",
            "https://github.com/a\nb",
            "https://github.com/a\tb",
            "https://",
            "https:///path",
            "https://github.com/\"bad",
            "https://github.com/a|calc",
            "https://github.com/a<b",
            "https://github.com/a>b",
            "https://github.com/a^b",
            "https://github.com/a`b",
        ] {
            assert!(validate_http_url(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn normalize_clone_url_handles_shorthand_https_ssh_and_rejects_bad() {
        assert_eq!(
            normalize_clone_url("octocat/hello-world"),
            Ok((
                "https://github.com/octocat/hello-world.git".to_string(),
                "hello-world".to_string()
            ))
        );
        assert_eq!(
            normalize_clone_url("octocat/next.js.git"),
            Ok((
                "https://github.com/octocat/next.js.git".to_string(),
                "next.js".to_string()
            ))
        );
        assert_eq!(
            normalize_clone_url("https://github.com/octocat/AURQIS2.git"),
            Ok((
                "https://github.com/octocat/AURQIS2.git".to_string(),
                "AURQIS2".to_string()
            ))
        );
        assert_eq!(
            normalize_clone_url("http://example.com/team/project"),
            Ok((
                "http://example.com/team/project".to_string(),
                "project".to_string()
            ))
        );
        assert_eq!(
            normalize_clone_url("git@github.com:octocat/AURQIS2.git"),
            Ok((
                "git@github.com:octocat/AURQIS2.git".to_string(),
                "AURQIS2".to_string()
            ))
        );
        assert_eq!(
            normalize_clone_url("ssh://git@github.com/octocat/AURQIS2.git"),
            Ok((
                "ssh://git@github.com/octocat/AURQIS2.git".to_string(),
                "AURQIS2".to_string()
            ))
        );

        for bad in [
            "",
            "   ",
            "--upload-pack=evil",
            "-oProxyCommand=evil",
            "octocat/hello world",
            "octocat/hello\nworld",
            "octocat/hello;rm",
            "octocat/..",
            "../secret",
            "file:///etc/passwd",
            "just-one-segment",
            "a/b/c",
            "https://github.com",
            "https://-bad/owner/repo",
            "ssh://-oProxyCommand=evil/owner/repo",
            "ssh://git@-oProxyCommand=evil/owner/repo",
            "git@-oProxyCommand=evil:owner/repo",
            "git@github.com",
        ] {
            assert!(normalize_clone_url(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn validate_folder_name_accepts_safe_and_rejects_traversal_or_flags() {
        assert_eq!(validate_folder_name("AURQIS2"), Ok("AURQIS2".to_string()));
        assert_eq!(validate_folder_name("  next.js  "), Ok("next.js".to_string()));
        assert_eq!(validate_folder_name("my_repo-1"), Ok("my_repo-1".to_string()));

        for bad in [
            "",
            "   ",
            ".",
            "..",
            "a..b",
            "a/b",
            "a\\b",
            "C:evil",
            "name:stream",
            "bad\0name",
            "-flag",
            "--config",
            "line\nbreak",
        ] {
            assert!(validate_folder_name(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn summarize_checks_classifies_pass_fail_pending_and_none() {
        assert_eq!(summarize_checks(None), "none");
        assert_eq!(summarize_checks(Some(&json!([]))), "none");
        assert_eq!(
            summarize_checks(Some(&json!([
                { "conclusion": "SUCCESS", "status": "COMPLETED" },
                { "conclusion": "NEUTRAL", "status": "COMPLETED" },
                { "conclusion": "SKIPPED", "status": "COMPLETED" },
                { "state": "SUCCESS" }
            ]))),
            "pass"
        );
        assert_eq!(
            summarize_checks(Some(&json!([
                { "conclusion": "SUCCESS", "status": "COMPLETED" },
                { "conclusion": "", "status": "IN_PROGRESS" }
            ]))),
            "pending"
        );
        assert_eq!(
            summarize_checks(Some(&json!([
                { "state": "EXPECTED" }
            ]))),
            "pending"
        );
        assert_eq!(
            summarize_checks(Some(&json!([
                { "status": "QUEUED" }
            ]))),
            "pending"
        );
        assert_eq!(
            summarize_checks(Some(&json!([
                { "conclusion": "SUCCESS", "status": "COMPLETED" },
                { "status": "IN_PROGRESS" },
                { "conclusion": "FAILURE", "status": "COMPLETED" }
            ]))),
            "fail"
        );
        assert_eq!(
            summarize_checks(Some(&json!([
                { "conclusion": "TIMED_OUT", "status": "COMPLETED" }
            ]))),
            "fail"
        );
        assert_eq!(
            summarize_checks(Some(&json!([
                { "conclusion": "CANCELLED", "status": "COMPLETED" }
            ]))),
            "fail"
        );
        assert_eq!(
            summarize_checks(Some(&json!([
                { "conclusion": "ACTION_REQUIRED", "status": "COMPLETED" }
            ]))),
            "fail"
        );
        assert_eq!(
            summarize_checks(Some(&json!([
                { "state": "ERROR" }
            ]))),
            "fail"
        );
    }

    #[test]
    fn truncate_chars_respects_utf8_boundaries() {
        assert_eq!(truncate_chars("あいうえお", 3), "あいう");
        assert_eq!(truncate_chars("abc", 10), "abc");
        assert_eq!(truncate_chars("🎉🚀✨", 2), "🎉🚀");
    }

    #[test]
    fn extract_pr_url_requires_an_http_pull_request_link() {
        let out = "Creating pull request for feat into main\nhttps://github.com/octocat/hello/pull/42\n";
        assert_eq!(extract_pr_url(out), Ok("https://github.com/octocat/hello/pull/42"));
        assert_eq!(
            extract_pr_url("  https://git.example.org/acme/app/pull/2  "),
            Ok("https://git.example.org/acme/app/pull/2")
        );
        for bad in [
            "", "PR created", "https://", "https://github.com/help",
            "file:///owner/repo/pull/2", "https://github.com/o/r/pull/abc",
        ] {
            assert!(extract_pr_url(bad).is_err(), "should reject {bad:?}");
        }
    }
}
