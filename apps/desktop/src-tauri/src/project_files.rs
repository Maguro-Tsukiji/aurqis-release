// Read-only file browsing, rooted at the selected project on its owning host.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use std::{
    collections::VecDeque,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    time::{Duration, Instant},
};

const PAGE: usize = 300;
const MAX_FILE: u64 = 12 * 1024 * 1024;
const MAX_TEXT: usize = 1024 * 1024;
const MAX_SEARCH_DIRS: usize = 2_000;
const MAX_SEARCH_ENTRIES: usize = 25_000;
const MAX_SEARCH_TIME: Duration = Duration::from_secs(5);
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

fn git_folder_str(path: &Path) -> Result<String, String> {
    let raw = path.to_str().ok_or("Project path is not UTF-8")?;
    #[cfg(windows)]
    {
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            let bytes = stripped.as_bytes();
            if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' {
                return Ok(stripped.to_owned());
            }
        }
    }
    Ok(raw.to_owned())
}

fn project_root(raw: &str) -> Result<PathBuf, String> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err("Select an absolute project folder".into());
    }
    let root = path.canonicalize().map_err(|e| e.to_string())?;
    if !root.is_dir() {
        return Err("Project folder is unavailable".into());
    }
    Ok(root)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains(['\\', '\0'])
        && !name.eq_ignore_ascii_case(".git")
        && (!cfg!(windows) || !name.contains(':'))
        && matches!(
            Path::new(name).components().next(),
            Some(Component::Normal(_))
        )
}

fn components(relative: &str) -> Result<Vec<&str>, String> {
    if relative.is_empty() {
        return Ok(Vec::new());
    }
    let parts: Vec<_> = relative.split('/').collect();
    if parts.iter().any(|part| !valid_name(part)) {
        return Err("Invalid project-relative path".into());
    }
    Ok(parts)
}

#[cfg(unix)]
fn open_scoped(root: &Path, relative: &str) -> Result<fs::File, String> {
    use rustix::fs::{open, openat, Mode, OFlags};
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let mut fd = open(root, flags | OFlags::DIRECTORY, Mode::empty()).map_err(|e| e.to_string())?;
    for part in components(relative)? {
        fd = openat(&fd, part, flags, Mode::empty()).map_err(|e| e.to_string())?;
    }
    Ok(fd.into())
}

// Hold each directory without FILE_SHARE_DELETE while opening its children.
// Reject junctions and symlinks on the actual handle, including the final file.
#[cfg(windows)]
fn open_scoped(root: &Path, relative: &str) -> Result<(fs::File, Vec<fs::File>, PathBuf), String> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const OPEN_REPARSE_POINT: u32 = 0x00200000;
    const BACKUP_SEMANTICS: u32 = 0x02000000;
    const REPARSE_POINT: u32 = 0x400;
    let mut options = fs::OpenOptions::new();
    options
        .read(true)
        .share_mode(3)
        .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS);
    let mut ancestors = Vec::new();
    let mut path = root.to_owned();
    let mut file = options.open(&path).map_err(|e| e.to_string())?;
    for part in components(relative)? {
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_dir() || metadata.file_attributes() & REPARSE_POINT != 0 {
            return Err("Select a directory inside the project".into());
        }
        ancestors.push(file);
        path.push(part);
        file = options.open(&path).map_err(|e| e.to_string())?;
    }
    if file
        .metadata()
        .map_err(|e| e.to_string())?
        .file_attributes()
        & REPARSE_POINT
        != 0
    {
        return Err("Project links are not followed".into());
    }
    Ok((file, ancestors, path))
}

fn open_file(root: &Path, relative: &str) -> Result<fs::File, String> {
    #[cfg(unix)]
    let file = open_scoped(root, relative)?;
    #[cfg(windows)]
    let file = open_scoped(root, relative)?.0;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("Select a regular file".into());
    }
    Ok(file)
}

#[derive(Serialize)]
pub(crate) struct Entry {
    name: String,
    directory: bool,
}

#[derive(Serialize)]
pub(crate) struct Listing {
    entries: Vec<Entry>,
    total: usize,
}

fn entries_unsorted(root: &Path, relative: &str) -> Result<Vec<Entry>, String> {
    let mut found = Vec::new();
    #[cfg(unix)]
    {
        use rustix::fs::{statat, AtFlags, Dir, FileType};
        let file = open_scoped(root, relative)?;
        let dir = Dir::read_from(&file).map_err(|e| e.to_string())?;
        for child in dir {
            let child = child.map_err(|e| e.to_string())?;
            let Ok(name) = child.file_name().to_str() else {
                continue;
            };
            if !valid_name(name) {
                continue;
            }
            let kind = match child.file_type() {
                FileType::Unknown => {
                    match statat(&file, child.file_name(), AtFlags::SYMLINK_NOFOLLOW) {
                        Ok(stat) => FileType::from_raw_mode(stat.st_mode),
                        Err(_) => continue,
                    }
                }
                kind => kind,
            };
            if matches!(kind, FileType::Directory | FileType::RegularFile) {
                found.push(Entry {
                    name: name.into(),
                    directory: kind == FileType::Directory,
                });
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        let (_dir, _ancestors, path) = open_scoped(root, relative)?;
        for child in fs::read_dir(path).map_err(|e| e.to_string())? {
            let child = child.map_err(|e| e.to_string())?;
            let Ok(name) = child.file_name().into_string() else {
                continue;
            };
            if !valid_name(&name) {
                continue;
            }
            let Ok(md) = child.metadata() else { continue };
            if md.file_attributes() & 0x400 == 0 && (md.is_file() || md.is_dir()) {
                found.push(Entry {
                    name,
                    directory: md.is_dir(),
                });
            }
        }
    }
    Ok(found)
}

fn entries(root: &Path, relative: &str) -> Result<Vec<Entry>, String> {
    let mut found = entries_unsorted(root, relative)?;
    found.sort_by_cached_key(|entry| {
        (
            !entry.directory,
            entry.name.to_lowercase(),
            entry.name.clone(),
        )
    });
    Ok(found)
}

#[tauri::command]
pub(crate) async fn project_file_list(
    root: String,
    path: String,
    offset: Option<usize>,
) -> Result<Listing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = project_root(&root)?;
        let found = entries(&root, &path)?;
        Ok(Listing {
            total: found.len(),
            entries: found
                .into_iter()
                .skip(offset.unwrap_or(0))
                .take(PAGE)
                .collect(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn markdown(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "md" | "markdown" | "mdown"))
}

fn search(root: &Path, query: &str, documents: bool) -> Result<Vec<String>, String> {
    let query = query.to_lowercase();
    let words: Vec<_> = query.split_whitespace().collect();
    let mut matches = Vec::new();
    let mut dirs = VecDeque::from([String::new()]);
    let started = Instant::now();
    let mut visited_dirs = 0usize;
    let mut scanned_entries = 0usize;
    while let Some(relative) = dirs.pop_front() {
        if visited_dirs >= MAX_SEARCH_DIRS
            || scanned_entries >= MAX_SEARCH_ENTRIES
            || started.elapsed() >= MAX_SEARCH_TIME
        {
            break;
        }
        visited_dirs += 1;
        let found = match entries_unsorted(root, &relative) {
            Ok(found) => found,
            Err(error) if relative.is_empty() => return Err(error),
            Err(_) => continue, // A child may disappear or lack read permission.
        };
        for entry in found {
            scanned_entries += 1;
            if scanned_entries > MAX_SEARCH_ENTRIES {
                break;
            }
            let path = if relative.is_empty() {
                entry.name.clone()
            } else {
                format!("{relative}/{}", entry.name)
            };
            if entry.directory {
                if !matches!(
                    entry.name.as_str(),
                    "node_modules" | "target" | ".pnpm-store" | ".next" | "__pycache__" | ".venv"
                ) {
                    if entry.name.eq_ignore_ascii_case("docs") {
                        dirs.push_front(path)
                    } else {
                        dirs.push_back(path)
                    }
                }
            } else if !documents || markdown(&path) {
                let lower = path.to_lowercase();
                if words.iter().all(|w| lower.contains(w)) {
                    matches.push(path);
                    if matches.len() == 100 {
                        return Ok(matches);
                    }
                }
            }
        }
    }
    Ok(matches)
}

#[tauri::command]
pub(crate) async fn project_file_search(
    root: String,
    query: String,
    artifacts_only: Option<bool>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        search(
            &project_root(&root)?,
            &query,
            artifacts_only.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    kind: &'static str,
    mime: &'static str,
    content: String,
    truncated: bool,
}

fn read(root: &Path, relative: &str) -> Result<Preview, String> {
    if relative.is_empty() {
        return Err("Select a file".into());
    }
    let path = Path::new(relative);
    let file = open_file(root, relative)?;
    let mut buf = Vec::new();
    // Probe a small prefix before reading any binary or large text in full.
    let mut reader = std::io::BufReader::new(file);
    std::io::Read::by_ref(&mut reader)
        .take(4096)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    let media = if buf.starts_with(b"%PDF-") {
        Some(("pdf", "application/pdf"))
    } else if buf.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image", "image/png"))
    } else if buf.starts_with(b"\xff\xd8\xff") {
        Some(("image", "image/jpeg"))
    } else if buf.starts_with(b"GIF87a") || buf.starts_with(b"GIF89a") {
        Some(("image", "image/gif"))
    } else if buf.starts_with(b"RIFF") && buf.get(8..12) == Some(b"WEBP") {
        Some(("image", "image/webp"))
    } else if buf.starts_with(b"BM")
        && path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("bmp"))
    {
        Some(("image", "image/bmp"))
    } else if buf.get(4..12) == Some(b"ftypavif") || buf.get(4..12) == Some(b"ftypavis") {
        Some(("image", "image/avif"))
    } else if path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("svg"))
        && String::from_utf8_lossy(&buf).contains("<svg")
    {
        Some(("image", "image/svg+xml"))
    } else {
        None
    };
    if let Some((kind, mime)) = media {
        reader
            .take(MAX_FILE + 1 - buf.len() as u64)
            .read_to_end(&mut buf)
            .map_err(|e| e.to_string())?;
        if buf.len() as u64 > MAX_FILE {
            return Err("Media preview limit is 12 MiB".into());
        }
        return Ok(Preview {
            kind,
            mime,
            content: STANDARD.encode(buf),
            truncated: false,
        });
    }
    if buf.contains(&0) {
        return Err("No preview for this binary file".into());
    }
    reader
        .take((MAX_TEXT + 1 - buf.len()) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    let truncated = buf.len() > MAX_TEXT;
    buf.truncate(MAX_TEXT);
    let text = match std::str::from_utf8(&buf) {
        Ok(s) => s,
        Err(e) if truncated && e.error_len().is_none() => {
            std::str::from_utf8(&buf[..e.valid_up_to()]).unwrap()
        }
        Err(_) => return Err("No UTF-8 preview for this file".into()),
    };
    Ok(Preview {
        kind: if markdown(relative) {
            "markdown"
        } else {
            "code"
        },
        mime: "text/plain",
        content: text.trim_start_matches('\u{feff}').into(),
        truncated,
    })
}

#[tauri::command]
pub(crate) async fn project_file_read(root: String, path: String) -> Result<Preview, String> {
    tauri::async_runtime::spawn_blocking(move || read(&project_root(&root)?, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub(crate) struct FileChange {
    path: String,
    added: Option<usize>,
    deleted: Option<usize>,
    removed: bool,
}

// Capture per-file counts while the session worktree still exists. A merged
// or discarded change card can outlive the worktree that produced it.
pub(crate) fn worktree_changes(info: &crate::WorktreeInfo, ahead: u64) -> Vec<FileChange> {
    let base = if ahead > 0 {
        crate::run_git_checked(&info.repo, &["merge-base", "HEAD", &info.branch])
            .unwrap_or_default()
    } else {
        String::new()
    };
    let base = if base.trim().is_empty() {
        "HEAD"
    } else {
        base.trim()
    };
    change_counts(&info.path, base, &[])
}

fn change_counts(folder: &str, base: &str, paths: &[String]) -> Vec<FileChange> {
    let mut args = vec![
        "--literal-pathspecs",
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--numstat",
        "-z",
        base,
        "--",
    ];
    args.extend(paths.iter().map(String::as_str));
    let stats = crate::run_git_checked(folder, &args).unwrap_or_default();
    let root = Path::new(folder);
    let mut changes = Vec::new();
    for record in stats.split_terminator('\0') {
        let mut fields = record.splitn(3, '\t');
        if let (Some(a), Some(d), Some(path)) = (fields.next(), fields.next(), fields.next()) {
            changes.push(FileChange {
                path: path.into(),
                added: a.parse().ok(),
                deleted: d.parse().ok(),
                removed: fs::symlink_metadata(root.join(path)).is_err(),
            });
        }
    }
    let mut args = vec![
        "--literal-pathspecs",
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
    ];
    args.extend(paths.iter().map(String::as_str));
    let untracked = crate::run_git_checked(folder, &args).unwrap_or_default();
    // Bound aggregate I/O for an untracked build directory.
    let mut budget = 8 * 1024 * 1024;
    for path in untracked.split_terminator('\0') {
        let count = open_file(root, path).ok().and_then(|file| {
            let m = file.metadata().ok()?;
            if m.len() > budget || m.len() > MAX_TEXT as u64 {
                return None;
            }
            budget -= m.len();
            let mut bytes = Vec::new();
            file.take(m.len() + 1).read_to_end(&mut bytes).ok()?;
            if bytes.len() as u64 > m.len() || bytes.contains(&0) {
                return None;
            }
            std::str::from_utf8(&bytes).ok().map(|s| s.lines().count())
        });
        changes.push(FileChange {
            path: path.into(),
            added: count,
            deleted: count.map(|_| 0),
            removed: false,
        });
    }
    changes
}

// A direct (non-worktree) edit can also have current Git counts. Only query
// paths previously attributed to this chat, in small batches for Windows argv.
#[tauri::command]
pub(crate) async fn project_file_changes(
    root: String,
    paths: Vec<String>,
) -> Result<Vec<FileChange>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = project_root(&root)?;
        let folder = git_folder_str(&root)?;
        if paths.is_empty()
            || paths.len() > 64
            || paths.iter().any(|p| p.is_empty() || components(p).is_err())
        {
            return Err("Choose up to 64 project-relative files".into());
        }
        let base = if crate::run_git_checked(&folder, &["rev-parse", "--verify", "HEAD"]).is_ok() {
            "HEAD"
        } else {
            EMPTY_TREE
        };
        Ok(change_counts(&folder, base, &paths)
            .into_iter()
            .filter(|entry| paths.contains(&entry.path))
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counts_tracked_and_untracked_lines_with_literal_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let folder = root.to_str().unwrap();
        let git = |args: &[&str]| crate::run_git_checked(folder, args).unwrap();
        git(&["init", "-q"]);
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(root.join("nested/[a].md"), "one\ntwo\n").unwrap();
        git(&["add", "."]);
        git(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
            "commit",
            "-qm",
            "fixture",
        ]);
        fs::write(root.join("nested/[a].md"), "one\nthree\nfour\n").unwrap();
        fs::write(root.join("nested/new.md"), "a\nb").unwrap();
        fs::write(root.join("nested/a.md"), "unrelated").unwrap();
        let list = change_counts(
            root.join("nested").to_str().unwrap(),
            "HEAD",
            &["[a].md".into(), "new.md".into()],
        );
        assert_eq!(list.len(), 2);
        let tracked = list.iter().find(|f| f.path == "[a].md").unwrap();
        assert_eq!((tracked.added, tracked.deleted), (Some(2), Some(1)));
        let untracked = list.iter().find(|f| f.path == "new.md").unwrap();
        assert_eq!((untracked.added, untracked.deleted), (Some(2), Some(0)));
    }
    #[test]
    fn reads_formats_and_finds_documents_without_leaving_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir(root.join("docs")).unwrap();
        fs::write(root.join("docs/Plan.md"), "# Title\n").unwrap();
        fs::write(root.join("a.rs"), "fn main() {}").unwrap();
        fs::write(root.join("thing.pdf"), "%PDF-1.7\n").unwrap();
        fs::write(root.join("picture"), b"\x89PNG\r\n\x1a\n").unwrap();
        assert_eq!(search(&root, "plan DOCS", true).unwrap(), ["docs/Plan.md"]);
        assert_eq!(read(&root, "a.rs").unwrap().kind, "code");
        assert_eq!(read(&root, "docs/Plan.md").unwrap().kind, "markdown");
        assert_eq!(read(&root, "thing.pdf").unwrap().kind, "pdf");
        assert_eq!(read(&root, "picture").unwrap().kind, "image");
        assert!(read(&root, "docs/../a.rs").is_err());
        assert!(read(&root, "/etc/hosts").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(std::env::temp_dir(), root.join("outside")).unwrap();
            assert!(entries(&root, "outside").is_err());
        }
    }
}
