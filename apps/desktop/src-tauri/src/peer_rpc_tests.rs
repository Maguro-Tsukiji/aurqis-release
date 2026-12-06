// Integrated into peer_client::tests to exercise the real authenticated socket and RPC pump.

#[tokio::test]
async fn remote_project_memory_and_attachments_use_host_storage() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("project");
    let attachments = dir.path().join("attachments");
    std::fs::create_dir(&folder).unwrap();
    std::fs::create_dir(&attachments).unwrap();
    let (host, client, _, _, _) = paired_rpc_host(dir.path()).await;
    host.set_rpc_handler(
        crate::peer_rpc::PeerRpcBackend::new(Arc::default(), attachments.clone()).handler(),
    );

    let read = || {
        client.rpc(
            "peer",
            "read_project_memory",
            json!({ "folder": folder }),
            None,
        )
    };
    assert_eq!(read().await.unwrap(), "");
    let content = "任意の改行\nSecond line.\n";
    let result = client
        .rpc(
            "peer",
            "write_project_memory",
            json!({ "folder": folder, "content": content }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(result, Value::Null);
    assert_eq!(read().await.unwrap(), content);
    assert_eq!(
        crate::read_project_memory(folder.to_string_lossy().into_owned()).unwrap(),
        content
    );
    std::fs::write(folder.join(crate::PROJECT_MEMORY_FILE), [0xff]).unwrap();
    assert!(read().await.is_err());
    assert!(client
        .rpc(
            "peer",
            "write_project_memory",
            json!({ "folder": dir.path().join("missing"), "content":"x" }),
            None
        )
        .await
        .is_err());
    assert!(client
        .rpc(
            "peer",
            "github_clone_repo",
            json!({"repoUrl":"fixture/board", "parentDir":"relative-parent"}),
            None,
        )
        .await
        .unwrap_err()
        .contains("絶対パス"));

    let image = attachments.join("att-123-4.png");
    std::fs::write(&image, [0x89, 0x50, 0x4e, 0x47]).unwrap();
    let read_image = || {
        client.rpc(
            "peer",
            "attachment_data_url",
            json!({ "id":"att-123-4" }),
            None,
        )
    };
    assert_eq!(
        read_image().await.unwrap(),
        "data:image/png;base64,iVBORw=="
    );
    assert_eq!(
        client
            .rpc(
                "peer",
                "attachment_data_url",
                json!({ "id":"../att-123-4" }),
                None
            )
            .await
            .unwrap(),
        Value::Null
    );
    // This is within the application's 20 MiB cap but larger than the default
    // WebSocket 16 MiB frame limit once encoded.
    let len = 12 * 1024 * 1024 + 12;
    std::fs::OpenOptions::new()
        .write(true)
        .open(&image)
        .unwrap()
        .set_len(len)
        .unwrap();
    let url = read_image().await.unwrap();
    assert_eq!(
        url.as_str().unwrap().len(),
        "data:image/png;base64,".len() + len as usize / 3 * 4
    );
    client.disconnect("peer").unwrap();
    host.stop().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn github_and_worktree_rpc_use_host_cli_and_repository() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;
    const FIXTURE: &str = "AURQIS_TEST_PHASE2_GITHUB_FIXTURE";
    let Some(fixture) = std::env::var_os(FIXTURE) else {
        // Run only this test in a separate process so no other test or live user
        // repository can see the fixture gh CLI, Git config or credentials.
        let dir = tempfile::tempdir().unwrap();
        let gh = dir.path().join("gh");
        std::fs::write(&gh, r#"#!/bin/sh
set -eu
case "$1 $2" in
  "auth status") exit 0;;
  "repo list") echo '[{"name":"board","nameWithOwner":"fixture/board","url":"https://github.com/fixture/board","description":"fixture repository"}]';;
  "pr list") echo '[{"number":4,"title":"Fixture PR","headRefName":"topic","baseRefName":"main"}]';;
  "issue list") echo '[{"number":7,"title":"Fixture issue","body":"open this issue"}]';;
  "pr create")
    printf '%s\n' "$@" > "$AURQIS_TEST_PHASE2_GITHUB_FIXTURE/pr-args"
    if [ -f "$AURQIS_TEST_PHASE2_GITHUB_FIXTURE/missing-url" ]; then
      echo 'PR requested'
      exit 0
    fi
    if [ -f "$AURQIS_TEST_PHASE2_GITHUB_FIXTURE/wait" ]; then
      touch "$AURQIS_TEST_PHASE2_GITHUB_FIXTURE/started"
      attempts=0
      while [ -f "$AURQIS_TEST_PHASE2_GITHUB_FIXTURE/wait" ]; do
        attempts=$((attempts + 1))
        [ "$attempts" -lt 200 ] || exit 3
        sleep 0.05
      done
    fi
    echo 'https://github.com/fixture/board/pull/5';;
  *) exit 2;;
esac
"#).unwrap();
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut paths = vec![dir.path().to_owned()];
        paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "peer_client::tests::github_and_worktree_rpc_use_host_cli_and_repository",
                "--nocapture",
            ])
            .env(FIXTURE, dir.path())
            .env("PATH", std::env::join_paths(paths).unwrap())
            .env("HOME", dir.path())
            .env("GIT_CONFIG_GLOBAL", dir.path().join("gitconfig"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ALLOW_PROTOCOL", "file")
            .env("GIT_AUTHOR_NAME", "Fixture")
            .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
            .env("GIT_COMMITTER_NAME", "Fixture")
            .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    };

    let dir = PathBuf::from(fixture);
    assert_eq!(std::env::var("GIT_ALLOW_PROTOCOL").unwrap(), "file");
    assert_eq!(crate::github::resolve_gh_bin().unwrap(), dir.join("gh"));
    let git = |cwd: &std::path::Path, args: &[&str]| {
        crate::run_git_checked(cwd.to_str().unwrap(), args).unwrap()
    };
    let origin = dir.join("origin.git");
    let seed = dir.join("seed");
    let repo = dir.join("board-clone");
    let wt = dir.join("worktree");
    let remote_url = "https://github.com/fixture/board.git";
    git(
        &dir,
        &["init", "--bare", "-b", "main", origin.to_str().unwrap()],
    );
    git(&dir, &["init", "-b", "main", seed.to_str().unwrap()]);
    git(&seed, &["commit", "--allow-empty", "-m", "initial"]);
    git(
        &seed,
        &["remote", "add", "origin", origin.to_str().unwrap()],
    );
    git(&seed, &["push", "-u", "origin", "main"]);
    let rewrite = format!("url.{}.insteadOf", origin.display());
    git(&dir, &["config", "--global", &rewrite, remote_url]);

    let (host, client, _, _, mut host_events) = paired_rpc_host(&dir).await;
    let registry = Arc::new(Mutex::new(HashMap::new()));
    host.set_rpc_handler(
        crate::peer_rpc::PeerRpcBackend::new(registry.clone(), dir.join("attachments")).handler(),
    );
    let rpc = |cmd: &'static str, args: Value| client.rpc("peer", cmd, args, Some(15_000));

    let repos = rpc("github_list_repos", json!({"query":"fixture"}))
        .await
        .unwrap();
    assert_eq!(repos["repos"][0]["nameWithOwner"], "fixture/board");
    let clone = rpc(
        "github_clone_repo",
        json!({"repoUrl":"fixture/board","parentDir":dir,"folderName":"board-clone"}),
    )
    .await
    .unwrap();
    assert_eq!(clone, json!({"name":"board-clone","path":repo}));
    assert!(repo.join(".git").is_dir());
    git(&seed, &["commit", "--allow-empty", "-m", "on-origin"]);
    git(&seed, &["push"]);
    for action in ["fetch", "pull"] {
        assert_eq!(
            rpc("git_sync", json!({"cwd":repo,"action":action}))
                .await
                .unwrap()["ok"],
            true
        );
    }
    assert_eq!(
        git(&repo, &["log", "-1", "--format=%s"]).trim(),
        "on-origin"
    );
    git(&repo, &["checkout", "-b", "topic"]);
    git(&repo, &["commit", "--allow-empty", "-m", "topic"]);
    assert_eq!(
        rpc("git_sync", json!({"cwd":repo,"action":"push"}))
            .await
            .unwrap()["ok"],
        true
    );
    assert_eq!(
        git(&origin, &["rev-parse", "topic"]),
        git(&repo, &["rev-parse", "HEAD"])
    );

    git(&dir, &["config", "--global", "--unset", &rewrite]);
    git(
        &repo,
        &[
            "remote",
            "set-url",
            "origin",
            "https://user:fixture-value@github.com/fixture/board.git",
        ],
    );
    git(
        &repo,
        &[
            "remote",
            "set-url",
            "--push",
            "origin",
            origin.to_str().unwrap(),
        ],
    );
    let overview = rpc("github_overview", json!({"cwd":repo})).await.unwrap();
    assert_eq!(overview["branch"], "topic");
    assert_eq!(overview["repoSlug"], "fixture/board");
    assert_eq!(overview["remoteUrl"], remote_url);
    assert_eq!(overview["prs"][0]["title"], "Fixture PR");
    assert_eq!(overview["issues"][0]["number"], 7);
    let pr = rpc(
        "github_create_pr",
        json!({"cwd":repo,"title":"Topic PR","body":"line 1\nline 2","draft":true}),
    )
    .await
    .unwrap();
    assert_eq!(pr["branch"], "topic");
    assert_eq!(pr["url"], "https://github.com/fixture/board/pull/5");
    assert!(std::fs::read_to_string(dir.join("pr-args"))
        .unwrap()
        .contains("--body=line 1\nline 2\n--draft\n"));

    git(
        &repo,
        &["worktree", "add", "-b", "wt-branch", wt.to_str().unwrap()],
    );
    std::fs::write(wt.join("note.txt"), "original\n").unwrap();
    git(&wt, &["add", "note.txt"]);
    std::fs::write(wt.join("note.txt"), "final\n").unwrap();
    registry.lock().unwrap().insert(
        "s".into(),
        crate::WorktreeInfo {
            path: wt.to_str().unwrap().into(),
            repo: repo.to_str().unwrap().into(),
            branch: "wt-branch".into(),
            provision: String::new(),
            created_at: 0,
        },
    );
    assert_eq!(
        rpc("worktree_status", json!({"sessionId":"unknown"}))
            .await
            .unwrap()["hasWorktree"],
        false
    );
    let status = rpc("worktree_status", json!({"sessionId":"s"}))
        .await
        .unwrap();
    assert_eq!(status["files"], json!(["note.txt"]));
    assert!(rpc("worktree_diff", json!({"sessionId":"s"}))
        .await
        .unwrap()
        .as_str()
        .unwrap()
        .contains("+final"));

    std::fs::write(dir.join("missing-url"), "").unwrap();
    for (cmd, args) in [
        (
            "github_create_pr",
            json!({"cwd":repo,"title":"Topic PR","body":""}),
        ),
        (
            "worktree_create_pr",
            json!({"sessionId":"s","title":"Worktree PR","body":""}),
        ),
    ] {
        assert!(rpc(cmd, args).await.unwrap_err().contains("PR の URL"));
    }
    std::fs::remove_file(dir.join("missing-url")).unwrap();

    // Disconnect after git/gh has started. Host state still gets the actual PR URL.
    std::fs::write(dir.join("wait"), "").unwrap();
    let pending = {
        let client = client.clone();
        tokio::spawn(async move {
            client
                .rpc(
                    "peer",
                    "worktree_create_pr",
                    json!({"sessionId":"s","title":"Worktree PR","body":"test"}),
                    None,
                )
                .await
        })
    };
    tokio::time::timeout(Duration::from_secs(15), async {
        while !dir.join("started").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    client.disconnect("peer").unwrap();
    assert_eq!(pending.await.unwrap().unwrap_err(), RPC_DISCONNECTED);
    std::fs::remove_file(dir.join("wait")).unwrap();
    let (_, event) = host_events
        .wait_for(5000, |name, _| name == "peer-host-worktree-pr-created")
        .await;
    assert_eq!(
        event,
        json!({"sessionId":"s","url":"https://github.com/fixture/board/pull/5","branch":"wt-branch"})
    );
    assert_eq!(git(&origin, &["show", "wt-branch:note.txt"]), "final\n");
    assert!(!repo.join("note.txt").exists());
    host.stop().await.unwrap();
}

#[tokio::test]
async fn terminal_runs_cargo_test_in_the_selected_host_project() {
    use base64::Engine;
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("pty-host-project");
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(
        project.join("Cargo.toml"),
        "[package]\nname='pty_fixture'\nversion='0.1.0'\nedition='2021'\n[workspace]\n",
    )
    .unwrap();
    std::fs::write(
        project.join("src/lib.rs"),
        "#[test]\nfn host_fixture() { assert_eq!(2+2,4); }\n",
    )
    .unwrap();
    let (host, client, mut events, _, _) = paired_rpc_host(root.path()).await;
    let term = client
        .rpc(
            "peer",
            "term_spawn",
            json!({"cwd":project,"cols":200,"rows":32}),
            None,
        )
        .await
        .unwrap();
    // A real Cargo project exercises PTY output for subprocesses and working
    // directory selection, independently of the user's current repo or registry.
    let cargo = env!("CARGO");
    #[cfg(unix)]
    let command = format!("printf 'HOST-CWD=%s\\n' \"$(pwd)\"; '{}' test --target-dir target --offline --quiet --color never -- --color never\r", cargo.replace('\'', "'\\''"));
    #[cfg(windows)]
    let command = format!("Write-Output ('HOST-CWD=' + (Get-Location).Path); & '{}' test --target-dir target --offline --quiet --color never -- --color never\r", cargo.replace('\'', "''"));
    client
        .rpc(
            "peer",
            "term_write",
            json!({"id":term, "data":command}),
            None,
        )
        .await
        .unwrap();
    let mut output = Vec::new();
    events
        .wait_for(45_000, |ev, frame| {
            if ev != "peer-client-rpc-event"
                || frame["event"] != "term-output"
                || frame["payload"]["id"] != term
            {
                return false;
            }
            let data = frame["payload"]["data"].as_str().unwrap();
            output.extend(
                base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .unwrap(),
            );
            String::from_utf8_lossy(&output).contains("1 passed; 0 failed")
        })
        .await;
    let transcript = String::from_utf8_lossy(&output);
    assert!(transcript
        .lines()
        .any(|line| line.contains("HOST-CWD=") && line.trim_end().ends_with("pty-host-project")));
    assert!(project.join("target").is_dir());
    client
        .rpc("peer", "term_close", json!({"id":term}), None)
        .await
        .unwrap();
    client.disconnect("peer").unwrap();
    host.stop().await.unwrap();
}

#[tokio::test]
async fn project_file_rpc_requires_a_shared_host_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("project");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("plan.md"), "# Host plan\n").unwrap();
    let (host, client, _, _, _) = paired_rpc_host(dir.path()).await;
    host.set_rpc_handler(crate::peer_rpc::PeerRpcBackend::default().handler());
    let read = || client.rpc("peer", "project_file_read", json!({"root":root,"path":"plan.md"}), None);
    assert!(read().await.is_err());
    host.push_summary(json!({"projects":[{"folder":root}],"chats":[]})).unwrap();
    let listing = client.rpc("peer","project_file_list",json!({"root":root}),None).await.unwrap();
    assert_eq!(listing["entries"][0]["name"], "plan.md");
    assert_eq!(read().await.unwrap()["content"], "# Host plan\n");
    assert_eq!(client.rpc("peer","project_file_search",json!({"root":root,"query":"plan","artifactsOnly":true}),None).await.unwrap(), json!(["plan.md"]));
    assert!(client.rpc("peer","project_file_read",json!({"root":root,"path":"../plan.md"}),None).await.is_err());
    assert!(client.rpc("peer","project_file_list",json!({"root":dir.path()}),None).await.is_err());
    host.push_summary(json!({"projects":[],"chats":[]})).unwrap();
    assert!(read().await.is_err());
    client.disconnect("peer").unwrap();
    host.stop().await.unwrap();
}
