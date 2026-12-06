// Project memory, thread transcripts, and notification log (included by lib.rs).

const PROJECT_MEMORY_FILE: &str = "BOARD-MEMORY.md";

#[tauri::command]
fn read_project_memory(folder: String) -> Result<String, String> {
    let path = PathBuf::from(folder).join(PROJECT_MEMORY_FILE);
    std::fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))
}

#[tauri::command]
fn write_project_memory(folder: String, content: String) -> Result<(), String> {
    let path = PathBuf::from(folder).join(PROJECT_MEMORY_FILE);
    std::fs::write(&path, content).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

fn remote_project_memory_path(folder: &str) -> Result<PathBuf, String> {
    let dir = std::fs::canonicalize(folder).map_err(|e| format!("cannot open {folder}: {e}"))?;
    if !dir.is_dir() {
        return Err("プロジェクトのフォルダを指定してください".into());
    }
    let path = dir.join(PROJECT_MEMORY_FILE);
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => Ok(path),
        Ok(_) => Err("プロジェクトメモリには通常のファイルを指定してください".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(path),
        Err(e) => Err(format!("cannot open {}: {e}", path.display())),
    }
}

fn read_remote_project_memory(folder: String) -> Result<String, String> {
    let path = remote_project_memory_path(&folder)?;
    match std::fs::read_to_string(&path) {
        Ok(content) => Ok(content),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

fn write_remote_project_memory(folder: String, content: String) -> Result<(), String> {
    let path = remote_project_memory_path(&folder)?;
    let parent = path.parent().ok_or("プロジェクトのフォルダを指定してください")?;
    // Readers (including the local memory dialog) see either complete revision,
    // even if two clients save concurrently or a write fails part way through.
    let save = || -> std::io::Result<()> {
        let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
        if let Ok(meta) = path.metadata() {
            if meta.permissions().readonly() {
                return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "read-only file"));
            }
            tmp.as_file().set_permissions(meta.permissions())?;
        }
        tmp.write_all(content.as_bytes())?;
        tmp.as_file().sync_all()?;
        tmp.persist(&path).map_err(|e| e.error)?;
        Ok(())
    };
    save().map_err(|e| format!("cannot write {}: {e}", path.display()))
}

#[derive(serde::Deserialize)]
struct TranscriptEntry {
    id: String,
    block: String,
}

// Core of write_thread_transcript, split out so the unit tests
// below call the production logic itself. Dedup state lives in a
// sibling "<chat>.md.ids" file (one message id per line); the
// markdown body is NEVER scanned for markers, so a post quoting
// another post's block — marker and all — cannot suppress the
// original. Write order is body first, synced to disk, then the
// ids, so a crash between the two can duplicate a post but never
// lose one (the agreed trade-off: duplication over loss). A thread
// with no ids file is pre-migration: its markdown is kept
// byte-for-byte and every offered entry is appended once and
// recorded, so legacy posts still in memory appear twice after
// migration — accepted for the same reason.
fn append_transcript(base: &std::path::Path, chat_id: &str, head: &str, entries: &[TranscriptEntry]) -> Result<PathBuf, String> {
    std::fs::create_dir_all(base).map_err(|e| format!("cannot create {}: {e}", base.display()))?;
    let safe: String = chat_id.chars().map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    let path = base.join(format!("{safe}.md"));
    let ids_path = base.join(format!("{safe}.md.ids"));
    let ids_text = std::fs::read_to_string(&ids_path).unwrap_or_default();
    let recorded: HashSet<&str> = ids_text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
    let mut seen: HashSet<&str> = HashSet::new();
    let fresh: Vec<&TranscriptEntry> = entries.iter()
        .filter(|e| !recorded.contains(e.id.as_str()) && seen.insert(e.id.as_str()))
        .collect();
    if !fresh.is_empty() {
        let md_empty = std::fs::metadata(&path).map(|m| m.len() == 0).unwrap_or(true);
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path)
            .map_err(|e| format!("cannot open {}: {e}", path.display()))?;
        if md_empty {
            let body = fresh.iter().map(|e| e.block.as_str()).collect::<Vec<_>>().join("\n\n");
            file.write_all(format!("{head}\n{body}\n").as_bytes())
                .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
        } else {
            let mut pending = String::new();
            for e in &fresh {
                pending.push_str(&e.block);
                pending.push_str("\n\n");
            }
            file.write_all(pending.as_bytes())
                .map_err(|e| format!("cannot append {}: {e}", path.display()))?;
        }
        file.sync_all().map_err(|e| format!("cannot sync {}: {e}", path.display()))?;
        drop(file);
        let mut ids_file = std::fs::OpenOptions::new().create(true).append(true).open(&ids_path)
            .map_err(|e| format!("cannot open {}: {e}", ids_path.display()))?;
        let mut lines = String::new();
        for e in &fresh {
            lines.push_str(&e.id);
            lines.push('\n');
        }
        ids_file.write_all(lines.as_bytes())
            .map_err(|e| format!("cannot write {}: {e}", ids_path.display()))?;
        ids_file.sync_all().map_err(|e| format!("cannot sync {}: {e}", ids_path.display()))?;
    } else if !ids_path.exists() && path.exists() {
        // Nothing to append (no posts offered), but the thread is
        // pre-migration: create the empty ids file so the migration
        // state is explicit and later appends take the normal path.
        let _ = std::fs::write(&ids_path, "");
    }
    Ok(path)
}

#[tauri::command]
fn write_thread_transcript(app: AppHandle, chat_id: String, folder: Option<String>, head: String, entries: Vec<TranscriptEntry>) -> Result<String, String> {
    // Shared threads keep a full transcript file the agents can read:
    // inside the project (<folder>/.aurqis2/threads/) when the thread
    // belongs to one, otherwise in the app data dir. The file is an
    // APPEND-ONLY log (item 90): posts the in-memory ring buffer
    // later evicts stay in the record. See append_transcript for the
    // dedup design. The head (title / project / participants) is
    // written only when the file is created; later renames do not
    // rewrite history.
    let base = match &folder {
        Some(f) if !f.is_empty() => PathBuf::from(f).join(".aurqis2").join("threads"),
        _ => app.path().app_data_dir().map_err(|e| format!("no app data dir: {e}"))?.join("threads"),
    };
    std::fs::create_dir_all(&base).map_err(|e| format!("cannot create {}: {e}", base.display()))?;
    // Keep the transcript folder out of the project's git status.
    if let Some(f) = &folder {
        let git_dir = PathBuf::from(f).join(".git");
        if git_dir.is_dir() {
            let exclude = git_dir.join("info").join("exclude");
            let already = std::fs::read_to_string(&exclude)
                .map(|s| s.lines().any(|l| l.trim() == ".aurqis2/"))
                .unwrap_or(false);
            if !already {
                if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&exclude) {
                    let _ = writeln!(file, ".aurqis2/");
                }
            }
        }
    }
    let path = append_transcript(&base, &chat_id, &head, &entries)?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn read_thread_transcript(app: AppHandle, chat_id: String, folder: Option<String>) -> Result<String, String> {
    // Item 109: the read side of write_thread_transcript. The
    // frontend parses the file and merges any posts the in-app
    // retention cap evicted back into the chat (dedup by post id),
    // so a thread whose history was pushed out of memory can be
    // restored from its own transcript.
    let base = match &folder {
        Some(f) if !f.is_empty() => PathBuf::from(f).join(".aurqis2").join("threads"),
        _ => app.path().app_data_dir().map_err(|e| format!("no app data dir: {e}"))?.join("threads"),
    };
    let path = base.join(format!("{chat_id}.md"));
    std::fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))
}

#[cfg(test)]
mod transcript_tests {
    use super::{append_transcript, PathBuf, TranscriptEntry};

    fn entry(id: &str, who: &str, when: &str, text: &str) -> TranscriptEntry {
        TranscriptEntry {
            id: id.to_string(),
            block: format!("## [{when}] {who} <!-- msg:{id} -->\n\n{text}"),
        }
    }

    fn temp_base(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aurqis2-transcript-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn read(base: &std::path::Path, name: &str) -> String {
        std::fs::read_to_string(base.join(name)).unwrap_or_default()
    }

    // (1) A post that exists only in the file survives migration;
    // a post that exists only in memory is appended exactly once
    // and recorded in the ids file.
    #[test]
    fn migration_preserves_file_only_posts() {
        let base = temp_base("t1");
        let a = entry("m-a", "ユーザー", "2026/11/22 9:00:00", "ファイルにだけある投稿");
        let legacy_a = a.block.replace(" <!-- msg:m-a -->", "");
        std::fs::write(base.join("c-test.md"), format!("# スレッド「t」全文\n\n{legacy_a}\n")).unwrap();
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "メモリにだけある投稿");
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[b]).unwrap();
        let md = read(&base, "c-test.md");
        assert!(md.contains("ファイルにだけある投稿"), "file-only post must survive migration");
        assert_eq!(md.matches("メモリにだけある投稿").count(), 1, "memory-only post appended exactly once");
        assert!(read(&base, "c-test.md.ids").lines().any(|l| l == "m-b"), "appended id recorded");
    }

    // (2) A second identical write changes neither file; a later
    // call appends only the genuinely new entry.
    #[test]
    fn second_write_is_noop() {
        let base = temp_base("t2");
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "投稿B");
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[b]).unwrap();
        let md1 = read(&base, "c-test.md");
        let ids1 = read(&base, "c-test.md.ids");
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "投稿B");
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[b]).unwrap();
        assert_eq!(read(&base, "c-test.md"), md1, "second write must not change the markdown");
        assert_eq!(read(&base, "c-test.md.ids"), ids1, "second write must not change the ids file");
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "投稿B");
        let c = entry("m-c", "ユーザー", "2026/11/22 9:02:00", "投稿C");
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[b, c]).unwrap();
        let md = read(&base, "c-test.md");
        assert_eq!(md.matches("投稿B").count(), 1);
        assert_eq!(md.matches("投稿C").count(), 1);
    }

    // (3) B's whole block quoted inside A's body does not suppress
    // B: B is still saved as its own post.
    #[test]
    fn quoted_block_does_not_suppress() {
        let base = temp_base("t3");
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "引用される投稿B");
        let b_stripped = b.block.replace(" <!-- msg:m-b -->", "");
        let a_text = format!("前の投稿を引用します。\n\n{b_stripped}");
        let a = entry("m-a", "ユーザー", "2026/11/22 9:03:00", &a_text);
        let legacy_a = a.block.replace(" <!-- msg:m-a -->", "");
        std::fs::write(base.join("c-test.md"), format!("# スレッド「t」全文\n\n{legacy_a}\n")).unwrap();
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[a, b]).unwrap();
        let md = read(&base, "c-test.md");
        assert_eq!(md.matches("<!-- msg:m-b -->").count(), 1, "B saved once as its own post despite the quote");
        assert!(read(&base, "c-test.md.ids").lines().any(|l| l == "m-b"));
    }

    // (4) B's full block WITH its marker, pre-placed in a
    // pre-migration file, does not suppress B either: exactly one
    // append happens, and a re-run changes neither file.
    #[test]
    fn marker_bearing_quote_does_not_suppress() {
        let base = temp_base("t4");
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "マーカー付きで置かれた投稿B");
        std::fs::write(base.join("c-test.md"), format!("# スレッド「t」全文\n\n{}\n", b.block)).unwrap();
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[b]).unwrap();
        let md = read(&base, "c-test.md");
        assert_eq!(md.matches("<!-- msg:m-b -->").count(), 2, "pre-placed copy plus exactly one append");
        let ids = read(&base, "c-test.md.ids");
        assert_eq!(ids.lines().filter(|l| *l == "m-b").count(), 1);
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "マーカー付きで置かれた投稿B");
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[b]).unwrap();
        assert_eq!(read(&base, "c-test.md"), md, "re-run must not change the markdown");
        assert_eq!(read(&base, "c-test.md.ids"), ids, "re-run must not change the ids file");
    }

    // (5) A post whose timestamp, speaker and body are identical
    // to a legacy post already in the file, but whose id differs,
    // is still saved: dedup is by recorded id only.
    #[test]
    fn same_content_different_id_is_saved() {
        let base = temp_base("t5");
        let a = entry("m-a", "muse", "2026/11/22 9:01:00", "同じ内容の投稿");
        let legacy_a = a.block.replace(" <!-- msg:m-a -->", "");
        std::fs::write(base.join("c-test.md"), format!("# スレッド「t」全文\n\n{legacy_a}\n")).unwrap();
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "同じ内容の投稿");
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[b]).unwrap();
        let md = read(&base, "c-test.md");
        assert_eq!(md.matches("同じ内容の投稿").count(), 2, "legacy copy plus B appended once despite identical content");
        assert_eq!(md.matches("<!-- msg:m-b -->").count(), 1, "B saved once as its own post");
        assert!(read(&base, "c-test.md.ids").lines().any(|l| l == "m-b"), "appended id recorded");
        let ids = read(&base, "c-test.md.ids");
        let b = entry("m-b", "muse", "2026/11/22 9:01:00", "同じ内容の投稿");
        append_transcript(&base, "c-test", "# スレッド「t」全文\n", &[b]).unwrap();
        assert_eq!(read(&base, "c-test.md"), md, "re-run must not change the markdown");
        assert_eq!(read(&base, "c-test.md.ids"), ids, "re-run must not change the ids file");
    }

    #[test]
    fn project_root_resolves_adapters_directory() {
        let root = std::path::PathBuf::from(super::project_root());
        assert!(
            root.join("adapters").is_dir(),
            "project_root() ({}) should contain adapters/",
            root.display()
        );
    }
}

static NOTIFY_LOG_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn append_notify_log_line(dir: &std::path::Path, line: &str) -> Result<(), String> {
    let _guard = NOTIFY_LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let path = dir.join("notify-log.jsonl");
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 4_000_000 {
            if let Ok(content) = std::fs::read_to_string(&path) {
                let mut keep_from = content.len().saturating_sub(1_000_000);
                while keep_from < content.len() && !content.is_char_boundary(keep_from) {
                    keep_from += 1;
                }
                let tail = &content[keep_from..];
                let tail = tail.split_once('\n').map(|(_, rest)| rest).unwrap_or(tail);
                let _ = std::fs::write(&path, tail);
            }
        }
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    writeln!(file, "{line}").map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    Ok(())
}

#[tauri::command]
async fn notify_log(app: AppHandle, line: String) -> Result<(), String> {
    // Notification delivery log: the frontend appends one JSON line at
    // every fan-out / gate / deliver / turn-end decision point, so a
    // notification that never reached an agent can be traced after the
    // fact. Lives in the app data dir as notify-log.jsonl; trimmed
    // from the head when it grows past ~4 MB so it cannot fill a disk.
    let dir = app.path().app_data_dir().map_err(|e| format!("no app data dir: {e}"))?;
    tokio::task::spawn_blocking(move || append_notify_log_line(&dir, &line))
        .await
        .map_err(|e| format!("notify log task error: {e}"))?
}
