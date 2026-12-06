//! Safe OS-level opening for external URIs (`mailto:`) and local file/folder
//! links clicked inside chat messages.

use serde_json::{json, Value};
use std::borrow::Cow;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const REVEAL_ONLY_EXTENSIONS: &[&str] = &[
    "app",
    "action",
    "workflow",
    "pkg",
    "mpkg",
    "dmg",
    "iso",
    "img",
    "command",
    "sh",
    "bash",
    "zsh",
    "fish",
    "csh",
    "ksh",
    "scpt",
    "applescript",
    "osa",
    "exe",
    "bat",
    "cmd",
    "com",
    "msi",
    "msp",
    "scr",
    "vbs",
    "vbe",
    "js",
    "jse",
    "mjs",
    "cjs",
    "wsf",
    "wsh",
    "ps1",
    "psm1",
    "psd1",
    "hta",
    "cpl",
    "msc",
    "jar",
    "jnlp",
    "py",
    "pyw",
    "rb",
    "pl",
    "php",
    "lnk",
    "url",
    "desktop",
    "run",
    "appimage",
    "bin",
    "out",
    "elf",
];

#[cfg(target_os = "windows")]
pub(crate) fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    }
}

/// Launch the OS handler for a validated URL, `mailto:` URI, or canonical local path.
/// When `reveal_only` is true, opens the containing file manager with the item
/// selected (instead of directly launching executables or scripts).
pub(crate) fn spawn_os_open(target: &OsStr, reveal_only: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        if reveal_only {
            c.arg("-R");
        }
        c.arg(target);
        c
    };

    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let target_str = strip_windows_verbatim_prefix(Path::new(target));
        if reveal_only {
            let mut c = Command::new("explorer");
            c.arg(format!("/select,{target_str}"));
            c
        } else {
            let mut c = Command::new("rundll32");
            c.args(["url.dll,FileProtocolHandler", &target_str]);
            c.creation_flags(0x0800_0000);
            c
        }
    };

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        if reveal_only {
            let p = Path::new(target);
            let dir = p.parent().unwrap_or(p);
            c.arg(dir);
        } else {
            c.arg(target);
        }
        c
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("リンクを開けませんでした: {e}"))?;
    Ok(())
}

/// Validate a `mailto:` URI before handing it to the OS launcher.
pub(crate) fn validate_mailto_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("メールアドレスが空です".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("不正な mailto URL です".to_string());
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '<' | '>' | '|' | '^' | '`')
    }) {
        return Err("mailto URL に使用できない文字が含まれています".to_string());
    }
    let Some(prefix) = trimmed.get(..7) else {
        return Err("mailto: の URL のみ開けます".to_string());
    };
    if !prefix.eq_ignore_ascii_case("mailto:") {
        return Err("mailto: の URL のみ開けます".to_string());
    }
    let rest = &trimmed[7..];
    let recipient = rest.split('?').next().unwrap_or("");
    let Some((local, domain)) = recipient.split_once('@') else {
        return Err("メールアドレスの形式が不正です".to_string());
    };
    if local.is_empty() || domain.is_empty() {
        return Err("メールアドレスの形式が不正です".to_string());
    }
    Ok(trimmed)
}

#[tauri::command]
pub(crate) async fn open_mailto(url: String) -> Result<(), String> {
    let valid = validate_mailto_url(&url)?.to_string();
    tauri::async_runtime::spawn_blocking(move || spawn_os_open(OsStr::new(&valid), false))
        .await
        .map_err(|e| format!("open_mailto task failed: {e}"))?
}

fn is_windows_drive_path(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

fn has_non_file_uri_scheme(s: &str) -> bool {
    if is_windows_drive_path(s) {
        return false;
    }
    if s.contains("://") {
        return true;
    }
    if let Some((before, after)) = s.split_once(':') {
        let valid_scheme = !before.is_empty()
            && before.as_bytes()[0].is_ascii_alphabetic()
            && before
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'));
        if valid_scheme {
            // Allow `file_or_doc:123` line-number suffixes, reject `javascript:...`, `data:...`, etc.
            let is_line_suffix = !after.is_empty()
                && after
                    .split('#')
                    .next()
                    .unwrap_or("")
                    .split(':')
                    .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()));
            if !is_line_suffix {
                return true;
            }
        }
    }
    false
}

fn strip_query_and_fragment(s: &str) -> &str {
    s.split(['?', '#']).next().unwrap_or(s)
}

fn strip_trailing_line_col(s: &str) -> &str {
    let mut cur = s;
    for _ in 0..2 {
        let Some((head, tail)) = cur.rsplit_once(':') else {
            break;
        };
        if tail.is_empty() || !tail.bytes().all(|b| b.is_ascii_digit()) {
            break;
        }
        // Never strip a Windows drive letter prefix like "C:".
        if head.len() == 1 && head.as_bytes()[0].is_ascii_alphabetic() {
            break;
        }
        if head.is_empty() {
            break;
        }
        cur = head;
    }
    cur
}

fn should_reveal_local_path(canonical: &Path) -> Result<bool, String> {
    let meta = std::fs::metadata(canonical)
        .map_err(|e| format!("パスの情報を取得できませんでした: {e}"))?;
    if !meta.is_file() && !meta.is_dir() {
        return Err("ファイルまたはフォルダ以外は開けません".to_string());
    }
    if let Some(ext) = canonical.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if REVEAL_ONLY_EXTENSIONS.contains(&lower.as_str()) {
            return Ok(true);
        }
    }
    #[cfg(unix)]
    if meta.is_file() && canonical.extension().is_none() {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            return Ok(true);
        }
    }
    Ok(false)
}

fn expand_home_prefix(s: &str) -> Cow<'_, str> {
    if let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")) {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            let mut pb = PathBuf::from(home);
            pb.push(rest);
            return Cow::Owned(pb.to_string_lossy().into_owned());
        }
    }
    Cow::Borrowed(s)
}

/// Resolve a `file://` URI, absolute path, or `base_dir`-relative path to an
/// existing canonical path and return `(canonical_path, reveal_only)`.
pub(crate) fn resolve_safe_local_path(
    raw_path: &str,
    base_dir: Option<&str>,
) -> Result<(PathBuf, bool), String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("パスが空です".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c == '\0') {
        return Err("パスに使用できない制御文字が含まれています".to_string());
    }
    let expanded = expand_home_prefix(trimmed);
    let trimmed = expanded.as_ref();

    let is_file_uri = trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"));

    if is_file_uri {
        let parsed = url::Url::parse(trimmed)
            .map_err(|_| "file:// URL の形式が不正です".to_string())?;
        if parsed.scheme() != "file" {
            return Err("file:// URL のみ指定できます".to_string());
        }
        if let Some(host) = parsed.host_str() {
            if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
                return Err("リモートホストの file:// URL は開けません".to_string());
            }
        }
        let path_buf = parsed
            .to_file_path()
            .map_err(|()| "file:// URL をローカルパスに変換できません".to_string())?;
        let canonical = std::fs::canonicalize(&path_buf)
            .map_err(|_| "リンク先のファイルまたはフォルダが見つかりません".to_string())?;
        let reveal_only = should_reveal_local_path(&canonical)?;
        return Ok((canonical, reveal_only));
    }

    if has_non_file_uri_scheme(trimmed) {
        return Err("ローカルファイルパスのみ開けます".to_string());
    }

    let without_qf = strip_query_and_fragment(trimmed);
    let without_line = strip_trailing_line_col(without_qf);
    let mut candidates: Vec<&str> = Vec::new();
    for cand in [trimmed, without_qf, without_line] {
        if !cand.is_empty() && !candidates.contains(&cand) {
            candidates.push(cand);
        }
    }

    let clean_base = base_dir.map(str::trim).filter(|s| !s.is_empty());
    let mut missing_base_for_relative = false;

    for cand in candidates {
        if cand.starts_with('-') {
            continue;
        }
        let path_obj = Path::new(cand);
        let joined = if path_obj.is_absolute() || is_windows_drive_path(cand) {
            path_obj.to_path_buf()
        } else if let Some(base) = clean_base {
            Path::new(base).join(path_obj)
        } else {
            missing_base_for_relative = true;
            continue;
        };
        if let Ok(canonical) = std::fs::canonicalize(&joined) {
            let reveal_only = should_reveal_local_path(&canonical)?;
            return Ok((canonical, reveal_only));
        }
    }

    if missing_base_for_relative {
        Err("相対パスを開くためのプロジェクトフォルダが特定できません".to_string())
    } else {
        Err("リンク先のファイルまたはフォルダが見つかりません".to_string())
    }
}

#[tauri::command]
pub(crate) async fn open_local_path(
    path: String,
    base_dir: Option<String>,
    reveal: Option<bool>,
) -> Result<Value, String> {
    let (canonical, reveal_only) = resolve_safe_local_path(&path, base_dir.as_deref())?;
    let should_reveal = reveal.unwrap_or(false) || reveal_only;
    let display_path = canonical.to_string_lossy().into_owned();
    let mode = if should_reveal { "revealed" } else { "opened" };
    tauri::async_runtime::spawn_blocking(move || spawn_os_open(canonical.as_os_str(), should_reveal))
        .await
        .map_err(|e| format!("open_local_path task failed: {e}"))??;
    Ok(json!({ "path": display_path, "mode": mode }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn validate_mailto_url_accepts_addresses_and_rejects_unsafe() {
        assert_eq!(
            validate_mailto_url("mailto:user@example.com"),
            Ok("mailto:user@example.com")
        );
        assert_eq!(
            validate_mailto_url("  MAILTO:user+tag@example.com?subject=Hello  "),
            Ok("MAILTO:user+tag@example.com?subject=Hello")
        );
        for bad in [
            "",
            "   ",
            "-flag@example.com",
            "mailto:",
            "mailto:nouser",
            "mailto:@example.com",
            "mailto:user@",
            "mailto:user@example.com?body=a b",
            "mailto:user@example.com\"bad",
            "mailto:user@example.com|calc",
            "https://example.com",
        ] {
            assert!(validate_mailto_url(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn resolve_safe_local_path_handles_relative_line_suffix_file_uri_and_reveal_only() {
        let root = std::env::temp_dir().join(format!(
            "aurqis-link-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let sub = root.join("src");
        fs::create_dir_all(&sub).unwrap();
        let md_file = sub.join("notes.md");
        fs::write(&md_file, "# hello\n").unwrap();
        let script_file = sub.join("run.sh");
        fs::write(&script_file, "#!/bin/sh\necho hi\n").unwrap();
        let app_dir = root.join("Demo.app");
        fs::create_dir_all(&app_dir).unwrap();

        let canon_md = fs::canonicalize(&md_file).unwrap();
        let canon_sh = fs::canonicalize(&script_file).unwrap();
        let canon_app = fs::canonicalize(&app_dir).unwrap();
        let base = root.to_string_lossy().into_owned();

        // Relative path with #L10-L20 fragment opens directly.
        assert_eq!(
            resolve_safe_local_path("./src/notes.md#L10-L20", Some(&base)).unwrap(),
            (canon_md.clone(), false)
        );
        // Relative path with :line:col suffix opens directly.
        assert_eq!(
            resolve_safe_local_path("src/notes.md:12:4", Some(&base)).unwrap(),
            (canon_md.clone(), false)
        );
        // file:// URI opens the canonical file.
        let file_uri = format!("{}#L5", url::Url::from_file_path(&md_file).unwrap());
        assert_eq!(
            resolve_safe_local_path(&file_uri, None).unwrap(),
            (canon_md.clone(), false)
        );
        // Shell scripts and .app bundles must reveal instead of directly launching.
        assert_eq!(
            resolve_safe_local_path("src/run.sh", Some(&base)).unwrap(),
            (canon_sh, true)
        );
        assert_eq!(
            resolve_safe_local_path("Demo.app", Some(&base)).unwrap(),
            (canon_app, true)
        );

        // Relative path without base_dir fails cleanly.
        assert!(resolve_safe_local_path("src/notes.md", None).is_err());
        // Missing files, remote file:// hosts, and non-file schemes fail.
        assert!(resolve_safe_local_path("src/missing.md", Some(&base)).is_err());
        assert!(resolve_safe_local_path("file://evil.example/share/a.txt", None).is_err());
        assert!(resolve_safe_local_path("javascript:alert(1)", Some(&base)).is_err());
        assert!(resolve_safe_local_path("https://example.com", Some(&base)).is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
