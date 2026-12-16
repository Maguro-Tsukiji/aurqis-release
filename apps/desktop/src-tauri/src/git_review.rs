// Git review commands run against the selected host's repository, with literal file paths.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Component, Path},
    process::{Command, Output},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotOptions {
    base: Option<String>,
    #[serde(default)]
    compare: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Section {
    Staged,
    Unstaged,
    Untracked,
    Branch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PatchOptions {
    path: String,
    section: Section,
    base: Option<String>,
    #[serde(default)]
    ignore_whitespace: bool,
    context: Option<u32>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum ReviewAction {
    Push {
        commit: String,
        branch: String,
    },
    Stage {
        path: String,
    },
    Unstage {
        path: String,
    },
    Discard {
        path: String,
        fingerprint: String,
    },
    Commit {
        message: String,
        amend: bool,
        push: bool,
        revision: String,
    },
}

#[derive(Serialize, PartialEq)]
struct FileEntry {
    path: String,
    section: Section,
    status: String,
}

fn command(cwd: &str, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(cwd)
        .arg("--literal-pathspecs")
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn git(cwd: &str, args: &[&str]) -> Result<Output, String> {
    command(cwd, args).output().map_err(|e| e.to_string())
}

fn text(cwd: &str, args: &[&str]) -> Result<String, String> {
    let out = git(cwd, args)?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    String::from_utf8(out.stdout).map_err(|_| "Git output contains a non-UTF-8 path or file".into())
}

fn root(cwd: &str) -> Result<String, String> {
    if !Path::new(cwd).is_absolute() {
        return Err("Choose an absolute repository folder".into());
    }
    Ok(text(cwd, &["rev-parse", "--show-toplevel"])?
        .trim_end_matches(['\r', '\n'])
        .to_owned())
}

fn checked_path(path: &str) -> Result<(), String> {
    if path.is_empty()
        || path.contains(['\\', '\0'])
        || (cfg!(windows) && path.contains(':'))
        || path
            .split('/')
            .any(|c| c.is_empty() || c.eq_ignore_ascii_case(".git") || c == "." || c == "..")
        || Path::new(path)
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("Choose one repository-relative file".into());
    }
    Ok(())
}

fn status(root: &str, pathspec: &str) -> Result<Vec<FileEntry>, String> {
    let mut files = Vec::new();
    let records = text(
        root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--no-renames",
            "--",
            pathspec,
        ],
    )?;
    for record in records.split_terminator('\0') {
        let bytes = record.as_bytes();
        if bytes.len() < 4 {
            continue;
        }
        let path = &record[3..];
        if bytes.starts_with(b"?? ") {
            files.push(FileEntry {
                path: path.into(),
                section: Section::Untracked,
                status: "?".into(),
            });
        } else {
            for (code, section) in [(bytes[0], Section::Staged), (bytes[1], Section::Unstaged)] {
                if code != b' ' {
                    files.push(FileEntry {
                        path: path.into(),
                        section,
                        status: (code as char).to_string(),
                    });
                }
            }
        }
    }
    Ok(files)
}

fn branches(root: &str) -> Result<Vec<String>, String> {
    Ok(text(
        root,
        &[
            "for-each-ref",
            "--format=%(refname:short)",
            "refs/heads",
            "refs/remotes",
        ],
    )?
    .lines()
    .filter(|b| !b.ends_with("/HEAD"))
    .map(str::to_owned)
    .collect())
}

fn merge_base_with(root: &str, base: &str, available: Option<&[String]>) -> Result<String, String> {
    let owned;
    let list = match available {
        Some(list) => list,
        None => {
            owned = branches(root)?;
            &owned
        }
    };
    if base.starts_with('-') || !list.iter().any(|b| b == base) {
        return Err("Base branch is unavailable".into());
    }
    Ok(text(root, &["merge-base", base, "HEAD"])?.trim().to_owned())
}

fn merge_base(root: &str, base: &str) -> Result<String, String> {
    merge_base_with(root, base, None)
}

fn revision_with(root: &str, branch_ref: Option<&str>) -> Result<String, String> {
    let head = text(root, &["rev-parse", "--verify", "HEAD"]).unwrap_or_default();
    let owned_branch;
    let branch = match branch_ref {
        Some(b) => b,
        None => {
            owned_branch = text(root, &["symbolic-ref", "--quiet", "HEAD"]).unwrap_or_default();
            &owned_branch
        }
    };
    let index = git(
        root,
        &[
            "diff",
            "--cached",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            "-z",
            "--",
        ],
    )?;
    if !index.status.success() {
        return Err(String::from_utf8_lossy(&index.stderr).trim().into());
    }
    let mut fingerprint = Sha256::new();
    fingerprint.update(branch.as_bytes());
    fingerprint.update(head.as_bytes());
    fingerprint.update(index.stdout);
    Ok(format!("{:x}", fingerprint.finalize()))
}

fn revision(root: &str) -> Result<String, String> {
    revision_with(root, None)
}

fn root_and_prefix(cwd: &str) -> Result<(String, String), String> {
    if !Path::new(cwd).is_dir() {
        return Err("Repository folder is unavailable".into());
    }
    let out = text(cwd, &["rev-parse", "--show-toplevel", "--show-prefix"])?;
    let mut lines = out.split('\n');
    let dir = lines
        .next()
        .unwrap_or_default()
        .trim_end_matches('\r')
        .to_owned();
    let prefix = lines
        .next()
        .unwrap_or_default()
        .trim_end_matches('\r')
        .to_owned();
    Ok((dir, prefix))
}

fn repo_prefix(cwd: &str) -> Result<String, String> {
    Ok(text(cwd, &["rev-parse", "--show-prefix"])?
        .trim_end_matches(['\r', '\n'])
        .to_owned())
}

fn check_scope(cwd: &str, path: Option<&str>, scoped: bool) -> Result<(), String> {
    if !scoped {
        return Ok(());
    }
    let prefix = repo_prefix(cwd)?;
    if let Some(path) = path {
        checked_path(path)?;
        if !path.starts_with(&prefix) {
            return Err("File is outside the shared folder".into());
        }
    } else if !prefix.is_empty() {
        return Err("Select the shared repository root to commit or push".into());
    }
    Ok(())
}

fn snapshot(cwd: &str, options: SnapshotOptions, scoped: bool) -> Result<Value, String> {
    let (dir, prefix) = root_and_prefix(cwd)?;
    let spec = if scoped && !prefix.is_empty() {
        prefix.as_str()
    } else {
        "."
    };
    let branches = branches(&dir)?;
    let branch_ref = text(&dir, &["symbolic-ref", "--quiet", "HEAD"]).unwrap_or_default();
    let current_trimmed = branch_ref.trim();
    let current = current_trimmed
        .strip_prefix("refs/heads/")
        .unwrap_or(current_trimmed);
    let def = text(
        &dir,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    )
    .unwrap_or_default();
    let base = [def.trim(), "main", "master", "trunk"]
        .into_iter()
        .find(|v| branches.iter().any(|b| b == v))
        .or_else(|| {
            branches
                .iter()
                .find(|b| b.as_str() != current)
                .map(String::as_str)
        })
        .or_else(|| branches.first().map(String::as_str));
    let selected = options
        .base
        .as_deref()
        .or_else(|| options.compare.then_some(base).flatten());
    let files = if let Some(base) = selected {
        let merge = merge_base_with(&dir, base, Some(&branches))?;
        let records = text(
            &dir,
            &[
                "diff",
                "--name-status",
                "--no-renames",
                "-z",
                &merge,
                "HEAD",
                "--",
                spec,
            ],
        )?;
        let mut records = records.split_terminator('\0');
        let mut files = Vec::new();
        while let (Some(code), Some(path)) = (records.next(), records.next()) {
            files.push(FileEntry {
                path: path.into(),
                section: Section::Branch,
                status: code.into(),
            });
        }
        files
    } else if options.compare {
        vec![]
    } else {
        status(&dir, spec)?
    };
    Ok(
        json!({"root":dir,"prefix":prefix,"canCommit":!scoped || prefix.is_empty(),
        "branch":current,"branches":branches,"defaultBase":base,"files":files,"revision":revision_with(&dir, Some(&branch_ref))?}),
    )
}

fn file_matches(root: &str, path: &str, section: Section) -> Result<bool, String> {
    Ok(status(root, path)?
        .iter()
        .any(|e| e.path == path && e.section == section))
}

fn patch_bytes(dir: &str, options: &PatchOptions) -> Result<Vec<u8>, String> {
    checked_path(&options.path)?;
    let context = format!("--unified={}", options.context.unwrap_or(3).min(100000));
    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        &context,
    ];
    if options.ignore_whitespace {
        args.push("--ignore-all-space");
    }
    let merge;
    match options.section {
        Section::Untracked => {
            let ty = std::fs::symlink_metadata(Path::new(dir).join(&options.path))
                .map_err(|e| e.to_string())?
                .file_type();
            if !(ty.is_file() || ty.is_symlink()) {
                return Err("Cannot preview this file type".into());
            }
            args.extend(["--no-index", "--", "/dev/null", &options.path]);
        }
        Section::Branch => {
            merge = merge_base(dir, options.base.as_deref().unwrap_or(""))?;
            args.extend([merge.as_str(), "HEAD", "--", &options.path]);
        }
        section => {
            if section == Section::Staged {
                args.push("--cached");
            }
            args.extend(["--", &options.path]);
        }
    }
    use std::io::Read;
    use std::process::Stdio;
    const MAX: u64 = 768 * 1024;
    let mut child = command(dir, &args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    let stdout = child.stdout.take().unwrap();
    let read = stdout.take(MAX + 1).read_to_end(&mut bytes);
    if bytes.len() as u64 > MAX || read.is_err() {
        let _ = child.kill();
        let _ = child.wait();
        read.map_err(|e| e.to_string())?;
        return Err(
            "Patch exceeds 768 KiB; reduce the displayed context or review the file externally."
                .into(),
        );
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success()
        || (options.section == Section::Untracked && out.status.code() == Some(1))
    {
        Ok(bytes)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().into())
    }
}

// Include the index entry, file contents and filesystem type in a discard precondition.
// A binary change is just as important as a textual change even if the preview says "binary".
fn discard_fingerprint_with_lines(
    dir: &str,
    path: &str,
    section: Section,
) -> Result<Option<(String, Option<usize>)>, String> {
    use std::io::Read;
    let mut digest = Sha256::new();
    digest.update(if section == Section::Untracked {
        b"untracked".as_slice()
    } else {
        b"unstaged".as_slice()
    });
    digest.update(text(dir, &["ls-files", "--stage", "-z", "--", path])?.as_bytes());
    let target = Path::new(dir).join(path);
    let mut line_count = None;
    match std::fs::symlink_metadata(&target) {
        Ok(meta) if meta.is_symlink() => {
            digest.update(b"link");
            digest.update(
                std::fs::read_link(target)
                    .map_err(|e| e.to_string())?
                    .as_os_str()
                    .as_encoded_bytes(),
            );
        }
        Ok(meta) if meta.is_file() => {
            digest.update(b"regular");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                digest.update(meta.permissions().mode().to_ne_bytes());
            }
            let track_lines = meta.len() <= 16 * 1024 * 1024;
            let mut newlines = 0usize;
            let mut total_bytes = 0usize;
            let mut last_byte = None;
            let mut file = std::fs::File::open(target).map_err(|e| e.to_string())?;
            let mut buf = [0u8; 65536];
            loop {
                let n = file.read(&mut buf).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                let chunk = &buf[..n];
                digest.update(chunk);
                if track_lines {
                    newlines += chunk.iter().filter(|&&ch| ch == b'\n').count();
                    total_bytes += n;
                    last_byte = Some(chunk[n - 1]);
                }
            }
            if track_lines {
                line_count = Some(newlines + usize::from(total_bytes > 0 && last_byte != Some(b'\n')));
            }
        }
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => digest.update(b"deleted"),
        Err(e) => return Err(e.to_string()),
    }
    Ok(Some((format!("{:x}", digest.finalize()), line_count)))
}

fn discard_fingerprint(dir: &str, path: &str, section: Section) -> Result<Option<String>, String> {
    Ok(discard_fingerprint_with_lines(dir, path, section)?.map(|(fp, _)| fp))
}

fn hidden_lines(
    dir: &str,
    options: &PatchOptions,
    patch: &str,
    known_total: Option<usize>,
) -> usize {
    let shown: usize = patch
        .lines()
        .filter_map(|line| {
            let mut words = line.strip_prefix("@@ -")?.split_whitespace();
            let range = words.nth(1)?.strip_prefix('+')?;
            range
                .split_once(',')
                .map_or(Some(1), |(_, count)| count.parse::<usize>().ok())
        })
        .sum();
    if shown == 0 {
        return 0;
    }
    if options.section == Section::Unstaged {
        return known_total.map_or(0, |total| total.saturating_sub(shown));
    }
    let bytes = match options.section {
        Section::Untracked | Section::Unstaged => return 0,
        s => {
            let blob = if s == Section::Staged {
                format!(":{}", options.path)
            } else {
                format!("HEAD:{}", options.path)
            };
            if !text(dir, &["cat-file", "-s", &blob])
                .ok()
                .and_then(|s| s.trim().parse::<usize>().ok())
                .is_some_and(|n| n <= 16 * 1024 * 1024)
            {
                return 0;
            }
            git(dir, &["cat-file", "blob", &blob])
                .ok()
                .filter(|o| o.status.success())
                .map(|o| o.stdout)
        }
    };
    bytes.map_or(0, |b| {
        let total = b.iter().filter(|&&ch| ch == b'\n').count()
            + usize::from(!b.is_empty() && b.last() != Some(&b'\n'));
        total.saturating_sub(shown)
    })
}

fn patch(cwd: &str, options: PatchOptions) -> Result<Value, String> {
    let dir = root(cwd)?;
    checked_path(&options.path)?;
    let mutable = matches!(options.section, Section::Unstaged | Section::Untracked);
    if mutable && !file_matches(&dir, &options.path, options.section)? {
        return Err("File status changed. Refresh the review.".into());
    }
    let before = if mutable {
        discard_fingerprint_with_lines(&dir, &options.path, options.section)?
    } else {
        None
    };
    let fingerprint = before.as_ref().map(|(fp, _)| fp.clone());
    let known_lines = before.and_then(|(_, lines)| lines);
    let bytes = patch_bytes(&dir, &options)?;
    if mutable && fingerprint != discard_fingerprint(&dir, &options.path, options.section)? {
        return Err("File changed while loading the preview. Refresh the review.".into());
    }
    let patch = String::from_utf8_lossy(&bytes);
    let hidden = hidden_lines(&dir, &options, &patch, known_lines);
    Ok(json!({"patch":patch,"fingerprint":fingerprint,"hiddenLines":hidden}))
}

fn action(cwd: &str, options: ReviewAction) -> Result<Value, String> {
    let dir = root(cwd)?;
    if let ReviewAction::Push { commit, branch } = &options {
        if text(&dir, &["symbolic-ref", "--quiet", "--short", "HEAD"])?.trim() != branch {
            return Err("The active branch changed. Refresh before pushing.".into());
        }
        if text(&dir, &["rev-parse", "HEAD"])?.trim() != commit {
            return Err("HEAD changed since the commit. Refresh before pushing.".into());
        }
        text(&dir, &["push"])?;
        return Ok(json!({}));
    }
    if let ReviewAction::Commit {
        message,
        amend,
        push,
        revision: expected,
    } = options
    {
        if message.trim().is_empty() {
            return Err("Enter a commit message".into());
        }
        if revision(&dir)? != expected {
            return Err("The staged changes or HEAD changed. Refresh before committing.".into());
        }
        let mut args = vec!["commit"];
        if amend {
            args.push("--amend");
        }
        args.extend(["-m", message.trim()]);
        text(&dir, &args)?;
        let oid = text(&dir, &["rev-parse", "HEAD"])?;
        let push_error = if push {
            text(&dir, &["push"]).err()
        } else {
            None
        };
        return Ok(json!({"commit":oid.trim(),"pushError":push_error}));
    }
    let path = match &options {
        ReviewAction::Stage { path }
        | ReviewAction::Unstage { path }
        | ReviewAction::Discard { path, .. } => path,
        _ => unreachable!(),
    };
    checked_path(path)?;
    let entries = status(&dir, path)?;
    let sections: Vec<_> = entries
        .iter()
        .filter(|e| &e.path == path)
        .map(|e| e.section)
        .collect();
    let unstaged = sections.contains(&Section::Unstaged);
    let untracked = sections.contains(&Section::Untracked);
    match &options {
        ReviewAction::Stage { .. } if unstaged || untracked => {
            text(&dir, &["add", "--", path])?;
        }
        ReviewAction::Unstage { .. } if sections.contains(&Section::Staged) => {
            if git(&dir, &["rev-parse", "--verify", "HEAD"])?
                .status
                .success()
            {
                text(&dir, &["restore", "--staged", "--", path])?;
            } else {
                text(&dir, &["rm", "--cached", "--", path])?;
            }
        }
        ReviewAction::Discard { fingerprint, .. } if unstaged || untracked => {
            let section = if untracked {
                Section::Untracked
            } else {
                Section::Unstaged
            };
            if discard_fingerprint(&dir, path, section)?.as_ref() != Some(fingerprint) {
                return Err("File changed since review. Refresh before discarding.".into());
            }
            if untracked {
                let ty = std::fs::symlink_metadata(Path::new(&dir).join(path))
                    .map_err(|e| e.to_string())?
                    .file_type();
                if !ty.is_file() && !ty.is_symlink() {
                    return Err("Only individual files can be discarded".into());
                }
                text(&dir, &["clean", "-f", "--", path])?;
            } else {
                text(&dir, &["restore", "--worktree", "--", path])?;
            }
        }
        _ => return Err("File status changed. Refresh the review.".into()),
    }
    Ok(json!({}))
}

pub(crate) async fn review_snapshot(
    cwd: String,
    options: SnapshotOptions,
    scoped: bool,
) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || snapshot(&cwd, options, scoped))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) async fn review_patch(
    cwd: String,
    options: PatchOptions,
    scoped: bool,
) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        check_scope(&cwd, Some(&options.path), scoped)?;
        patch(&cwd, options)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) async fn review_action(
    cwd: String,
    options: ReviewAction,
    scoped: bool,
) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        let path = match &options {
            ReviewAction::Commit { .. } | ReviewAction::Push { .. } => None,
            ReviewAction::Stage { path }
            | ReviewAction::Unstage { path }
            | ReviewAction::Discard { path, .. } => Some(path.as_str()),
        };
        check_scope(&cwd, path, scoped)?;
        action(&cwd, options)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn git_review_snapshot(
    cwd: String,
    options: SnapshotOptions,
) -> Result<Value, String> {
    review_snapshot(cwd, options, false).await
}

#[tauri::command]
pub(crate) async fn git_review_patch(cwd: String, options: PatchOptions) -> Result<Value, String> {
    review_patch(cwd, options, false).await
}

#[tauri::command]
pub(crate) async fn git_review_action(cwd: String, options: ReviewAction) -> Result<Value, String> {
    review_action(cwd, options, false).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_str().unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.name", "Fixture"],
            vec!["config", "user.email", "fixture@example.invalid"],
            vec!["config", "commit.gpgsign", "false"],
            vec!["config", "core.autocrlf", "false"],
        ] {
            text(path, &args).unwrap();
        }
        dir
    }

    fn opts(path: &str, section: Section) -> PatchOptions {
        PatchOptions {
            path: path.into(),
            section,
            base: None,
            context: Some(3),
            ignore_whitespace: false,
        }
    }

    #[test]
    fn review_stage_unstage_literal_paths_and_safe_discard() {
        let tmp = repo();
        let dir = tmp.path().to_str().unwrap();
        // Pathspec magic must be taken literally; Windows forbids ':' and '*' in names.
        let name = if cfg!(windows) { "[ab] spaced.txt" } else { ":(glob)* spaced.txt" };
        fs::write(tmp.path().join(name), "alpha\n").unwrap();
        fs::write(tmp.path().join("untouched"), "unrelated").unwrap();
        assert!(patch(dir, opts("../outside", Section::Untracked)).is_err());
        let p = patch(dir, opts(name, Section::Untracked)).unwrap();
        assert!(p["patch"].as_str().unwrap().contains("+alpha"));
        action(dir, ReviewAction::Stage { path: name.into() }).unwrap();
        assert!(file_matches(dir, name, Section::Staged).unwrap());
        assert!(file_matches(dir, "untouched", Section::Untracked).unwrap());
        action(dir, ReviewAction::Unstage { path: name.into() }).unwrap();
        assert!(file_matches(dir, name, Section::Untracked).unwrap());
        fs::write(tmp.path().join(name), "changed after inspection").unwrap();
        assert!(action(
            dir,
            ReviewAction::Discard {
                path: name.into(),
                fingerprint: p["fingerprint"].as_str().unwrap().into()
            }
        )
        .is_err());
        let p = patch(dir, opts(name, Section::Untracked)).unwrap();
        action(
            dir,
            ReviewAction::Discard {
                path: name.into(),
                fingerprint: p["fingerprint"].as_str().unwrap().into(),
            },
        )
        .unwrap();
        assert!(!tmp.path().join(name).exists());
        assert!(tmp.path().join("untouched").exists());
    }

    #[tokio::test]
    async fn shared_subfolder_review_cannot_read_or_change_other_files_or_commit() {
        let repo = repo();
        let root = repo.path();
        fs::create_dir(root.join("shared")).unwrap();
        fs::write(root.join("outside.txt"), "private").unwrap();
        fs::write(root.join("shared/example.txt"), "shared").unwrap();
        let cwd = root.join("shared").to_str().unwrap().to_owned();
        let view = review_snapshot(
            cwd.clone(),
            SnapshotOptions {
                base: None,
                compare: false,
            },
            true,
        )
        .await
        .unwrap();
        assert_eq!(view["canCommit"], false);
        assert_eq!(view["files"].as_array().unwrap().len(), 1);
        assert_eq!(view["files"][0]["path"], "shared/example.txt");
        assert!(
            review_patch(cwd.clone(), opts("outside.txt", Section::Untracked), true)
                .await
                .is_err()
        );
        let p = review_patch(
            cwd.clone(),
            opts("shared/example.txt", Section::Untracked),
            true,
        )
        .await
        .unwrap();
        assert!(p["patch"].as_str().unwrap().contains("+shared"));
        assert!(review_action(
            cwd.clone(),
            ReviewAction::Stage {
                path: "outside.txt".into()
            },
            true
        )
        .await
        .is_err());
        assert!(review_action(
            cwd.clone(),
            ReviewAction::Discard {
                path: "outside.txt".into(),
                fingerprint: p["fingerprint"].to_string()
            },
            true
        )
        .await
        .is_err());
        assert!(review_action(
            cwd.clone(),
            ReviewAction::Commit {
                message: "fixture".into(),
                amend: false,
                push: false,
                revision: view["revision"].as_str().unwrap().into()
            },
            true
        )
        .await
        .is_err());
        assert!(review_action(
            cwd.clone(),
            ReviewAction::Push {
                commit: "anything".into(),
                branch: "main".into()
            },
            true
        )
        .await
        .is_err());
        review_action(
            cwd,
            ReviewAction::Stage {
                path: "shared/example.txt".into(),
            },
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            fs::read_to_string(root.join("outside.txt")).unwrap(),
            "private"
        );
    }

    #[test]
    fn branch_context_whitespace_partial_stage_commit_amend_and_push_result() {
        let tmp = repo();
        let dir = tmp.path().to_str().unwrap();
        let path = tmp.path().join("notes.txt");
        let original = (1..=80).map(|n| format!("line {n}\n")).collect::<String>();
        fs::write(&path, &original).unwrap();
        text(dir, &["add", "notes.txt"]).unwrap();
        text(dir, &["commit", "-m", "base"]).unwrap();
        text(dir, &["switch", "-c", "feature"]).unwrap();
        let first = original.replace("line 41\n", "new middle\n");
        fs::write(&path, &first).unwrap();
        let small = patch(dir, opts("notes.txt", Section::Unstaged)).unwrap();
        assert_eq!(small["hiddenLines"], 73);
        let full = patch(
            dir,
            PatchOptions {
                context: Some(100),
                ..opts("notes.txt", Section::Unstaged)
            },
        )
        .unwrap();
        assert_eq!(full["hiddenLines"], 0);
        action(
            dir,
            ReviewAction::Stage {
                path: "notes.txt".into(),
            },
        )
        .unwrap();
        fs::write(&path, first.replace("line 14\n", "line   14\n")).unwrap();
        let snapshot = snapshot(
            dir,
            SnapshotOptions {
                base: None,
                compare: false,
            },
            false,
        )
        .unwrap();
        assert_eq!(snapshot["files"].as_array().unwrap().len(), 2);
        assert_eq!(
            patch(
                dir,
                PatchOptions {
                    ignore_whitespace: true,
                    ..opts("notes.txt", Section::Unstaged)
                }
            )
            .unwrap()["patch"],
            ""
        );
        let unstaged = patch(dir, opts("notes.txt", Section::Unstaged)).unwrap();
        action(
            dir,
            ReviewAction::Discard {
                path: "notes.txt".into(),
                fingerprint: unstaged["fingerprint"].as_str().unwrap().into(),
            },
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), first);
        assert!(action(
            dir,
            ReviewAction::Commit {
                message: "new".into(),
                amend: false,
                push: false,
                revision: "stale".into()
            }
        )
        .is_err());
        let out = action(
            dir,
            ReviewAction::Commit {
                message: "new".into(),
                amend: false,
                push: true,
                revision: revision(dir).unwrap(),
            },
        )
        .unwrap();
        assert!(out["pushError"].is_string());
        assert_eq!(
            text(dir, &["log", "-1", "--format=%s"]).unwrap().trim(),
            "new"
        );
        // Retry the same commit to a disposable local bare origin. A changed HEAD
        // must never be pushed by the retry tied to the previous commit.
        let bare = tempfile::tempdir().unwrap();
        text(bare.path().to_str().unwrap(), &["init", "--bare"]).unwrap();
        text(
            dir,
            &["remote", "add", "origin", bare.path().to_str().unwrap()],
        )
        .unwrap();
        text(dir, &["config", "push.default", "current"]).unwrap();
        let committed = out["commit"].as_str().unwrap().to_owned();
        action(
            dir,
            ReviewAction::Push {
                commit: committed.clone(),
                branch: "feature".into(),
            },
        )
        .unwrap();
        assert_eq!(
            text(
                bare.path().to_str().unwrap(),
                &["rev-parse", "refs/heads/feature"]
            )
            .unwrap()
            .trim(),
            committed
        );
        let branch = patch(
            dir,
            PatchOptions {
                base: Some("main".into()),
                ..opts("notes.txt", Section::Branch)
            },
        )
        .unwrap();
        assert!(branch["patch"].as_str().unwrap().contains("+new middle"));
        assert!(merge_base(dir, "--help").is_err());
        action(
            dir,
            ReviewAction::Commit {
                message: "new title".into(),
                amend: true,
                push: false,
                revision: revision(dir).unwrap(),
            },
        )
        .unwrap();
        assert!(action(
            dir,
            ReviewAction::Push {
                commit: committed,
                branch: "feature".into()
            }
        )
        .is_err());
        assert_eq!(
            text(dir, &["rev-list", "--count", "HEAD"]).unwrap().trim(),
            "2"
        );
    }
}
