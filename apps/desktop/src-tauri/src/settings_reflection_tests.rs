// Adapter settings reflection and restart-pending tests (included by lib.rs).

#[cfg(test)]
mod settings_reflection_tests {
    use super::*;

    fn spawn_sleeping_process() -> Arc<AdapterProcess> {
        let script = "import sys\nsys.stdin.read()\n";
        let cwd = std::env::temp_dir();
        AdapterProcess::spawn(
            "python",
            &["-u".into(), "-c".into(), script.into()],
            cwd.to_str().unwrap(),
            Arc::new(|_| {}),
            &[],
            None,
        )
        .unwrap()
    }

    #[test]
    fn permission_policy_enforces_exec_confinement_rules() {
        let err = resolve_permission_policy_with_confinement(
            "codex",
            Some("edit"),
            Some("ask"),
            Some(true),
            Some(false),
            "edit",
            "on-request",
            || Ok("none".to_string()),
        )
        .unwrap_err();
        assert!(err.starts_with("exec-allow-confirmation-required:"));

        let confirmed = resolve_permission_policy_with_confinement(
            "codex",
            Some("edit"),
            Some("ask"),
            Some(true),
            Some(true),
            "edit",
            "on-request",
            || Ok("none".to_string()),
        )
        .unwrap();
        assert_eq!(
            confirmed,
            ResolvedPermissionPolicy {
                adapter_mode: "edit".into(),
                exec: "allow".into(),
                approval: "on-request".into(),
            }
        );

        let cwd_confined = resolve_permission_policy_with_confinement(
            "sandboxed",
            Some("edit"),
            Some("ask"),
            Some(true),
            Some(false),
            "edit",
            "on-request",
            || Ok("cwd".to_string()),
        )
        .unwrap();
        assert_eq!(cwd_confined.exec, "allow");

        // Plan/read-only always forces exec=none without calling confinement lookup.
        let plan = resolve_permission_policy_with_confinement(
            "codex",
            Some("plan"),
            Some("auto-all"),
            Some(true),
            Some(true),
            "edit",
            "on-request",
            || Err("should not query confinement for plan".to_string()),
        )
        .unwrap();
        assert_eq!(
            plan,
            ResolvedPermissionPolicy {
                adapter_mode: "read-only".into(),
                exec: "none".into(),
                approval: "on-request".into(),
            }
        );
    }

    #[test]
    fn permission_policy_maps_approval_modes_and_preserves_session_fallbacks() {
        // auto-all with exec=on-request must keep approval=on-request so commands
        // still surface to host tryAutoApprove rather than adapter auto-denying.
        let auto_all_no_exec = resolve_permission_policy_with_confinement(
            "codex",
            None,
            Some("auto-all"),
            Some(false),
            Some(false),
            "edit",
            "on-request",
            || Ok("none".to_string()),
        )
        .unwrap();
        assert_eq!(auto_all_no_exec.approval, "on-request");
        assert_eq!(auto_all_no_exec.exec, "on-request");

        let auto_all_with_exec = resolve_permission_policy_with_confinement(
            "codex",
            None,
            Some("auto-all"),
            Some(true),
            Some(true),
            "edit",
            "on-request",
            || Ok("none".to_string()),
        )
        .unwrap();
        assert_eq!(auto_all_with_exec.approval, "never");
        assert_eq!(auto_all_with_exec.exec, "allow");

        // Fallback preserves stored read-only/none when mode/exec_allow omitted.
        let preserved_ro = resolve_permission_policy_with_confinement(
            "codex",
            None,
            Some("ask"),
            None,
            None,
            "read-only",
            "none",
            || Ok("none".to_string()),
        )
        .unwrap();
        assert_eq!(preserved_ro.adapter_mode, "read-only");
        assert_eq!(preserved_ro.exec, "none");
    }

    #[test]
    fn apply_turn_overrides_omits_unset_and_sets_provided() {
        let mut base = json!({ "sessionId": "s1", "operationId": "op1", "text": "hi" });
        apply_turn_overrides(&mut base, None, Some("   "), None);
        assert!(base.get("permissionPolicy").is_none());
        assert!(base.get("model").is_none());
        assert!(base.get("effort").is_none());

        let policy = json!({ "mode": "edit", "exec": "allow", "approval": "on-request" });
        apply_turn_overrides(&mut base, Some(&policy), Some(" gpt-5.4 "), Some(" high "));
        assert_eq!(base["permissionPolicy"], policy);
        assert_eq!(base["model"], json!("gpt-5.4"));
        assert_eq!(base["effort"], json!("high"));
    }

    #[test]
    fn deferred_restart_waits_for_all_active_sessions_then_shuts_down() {
        let mut lc = AdapterLifecycle::default();
        let proc = spawn_sleeping_process();
        lc.processes.insert("codex".into(), proc.clone());

        assert_eq!(lc.begin_turn("codex", "s1"), TurnRegistration::Started(1));
        assert_eq!(lc.begin_turn("codex", "s2"), TurnRegistration::Started(2));

        let req = lc.request_restart("codex");
        assert_eq!(req.emit_pending, Some(true));
        assert!(req.shutdown.is_none());
        assert!(lc.is_restart_pending("codex"));
        assert_eq!(lc.pending_adapters(), vec!["codex".to_string()]);
        assert!(proc.is_running().unwrap());

        // Ending only s1 keeps restart pending and process alive.
        let after_s1 = lc.end_turn("codex", "s1", Some(1));
        assert_eq!(after_s1.emit_pending, None);
        assert!(after_s1.shutdown.is_none());
        assert!(lc.is_restart_pending("codex"));
        assert_eq!(lc.active_turn_count("codex"), 1);

        // Ending s2 clears pending and returns the process to shut down.
        let after_s2 = lc.end_turn("codex", "s2", Some(2));
        assert_eq!(after_s2.emit_pending, Some(false));
        assert!(after_s2.mark_needs_resume);
        assert!(!lc.is_restart_pending("codex"));
        assert!(lc.pending_adapters().is_empty());
        let p = after_s2.shutdown.expect("process should shut down on last turn end");
        assert!(Arc::ptr_eq(&p, &proc));
        p.shutdown();
        for _ in 0..50 {
            if !p.is_running().unwrap() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("process did not terminate after deferred shutdown");
    }

    #[test]
    fn immediate_restart_when_idle_shuts_down_without_pending() {
        let mut lc = AdapterLifecycle::default();
        let proc = spawn_sleeping_process();
        lc.processes.insert("claude-code".into(), proc.clone());

        let req = lc.request_restart("claude-code");
        assert_eq!(req.emit_pending, None);
        assert!(req.mark_needs_resume);
        assert!(!lc.is_restart_pending("claude-code"));
        let p = req.shutdown.expect("idle process should stop immediately");
        p.shutdown();
    }

    #[test]
    fn turn_token_and_take_pending_prevent_races() {
        let mut lc = AdapterLifecycle::default();
        let proc = spawn_sleeping_process();
        lc.processes.insert("codex".into(), proc.clone());

        let reg = lc.begin_turn("codex", "s1");
        assert_eq!(reg, TurnRegistration::Started(1));
        assert_eq!(lc.begin_turn("codex", "s1"), TurnRegistration::AlreadyActive);

        // Wrong token does not end the turn.
        let stale = lc.end_turn("codex", "s1", Some(999));
        assert!(stale.shutdown.is_none());
        assert_eq!(lc.active_turn_count("codex"), 1);

        // If restart_pending is somehow set while idle, take_pending_restart_if_idle
        // evicts the old process before a new turn can use it.
        lc.end_turn("codex", "s1", Some(1));
        lc.restart_pending.insert("codex".into());
        let taken = lc.take_pending_restart_if_idle("codex");
        assert_eq!(taken.emit_pending, Some(false));
        assert!(taken.mark_needs_resume);
        assert!(!lc.is_restart_pending("codex"));
        taken.shutdown.unwrap().shutdown();
    }

    #[test]
    fn process_exit_hook_clears_pending_and_ignores_stale_arc() {
        let mut lc = AdapterLifecycle::default();
        let old_proc = spawn_sleeping_process();
        let new_proc = spawn_sleeping_process();
        lc.processes.insert("codex".into(), new_proc.clone());
        lc.begin_turn("codex", "s1");
        lc.restart_pending.insert("codex".into());

        // Delayed exit notification from old_proc must not touch new_proc.
        let ignored = lc.on_process_exited("codex", &old_proc);
        assert_eq!(ignored.emit_pending, None);
        assert!(!ignored.mark_needs_resume);
        assert!(lc.is_restart_pending("codex"));
        assert_eq!(lc.active_turn_count("codex"), 1);

        // Exit of current process clears active turns and restart_pending.
        let cleared = lc.on_process_exited("codex", &new_proc);
        assert_eq!(cleared.emit_pending, Some(false));
        assert!(cleared.mark_needs_resume);
        assert!(!lc.is_restart_pending("codex"));
        assert_eq!(lc.active_turn_count("codex"), 0);

        old_proc.shutdown();
        new_proc.shutdown();
    }

    #[test]
    fn stale_spawn_is_rejected_when_config_generation_advances() {
        let mut lc = AdapterLifecycle::default();
        assert_eq!(lc.generation_of("codex"), 0);

        // Simulate reading settings & starting a spawn at generation 0 while idle.
        let spawn_gen = lc.generation_of("codex");
        let stale_proc = spawn_sleeping_process();

        // A config save occurs mid-spawn, advancing config_generation even with no process yet.
        let idle_restart = lc.request_restart("codex");
        assert!(idle_restart.shutdown.is_none());
        assert_eq!(idle_restart.emit_pending, None);
        assert_eq!(lc.generation_of("codex"), 1);

        // The older spawn must be rejected rather than inserted with stale config.
        let stale_err = match lc.insert_process_if_current("codex", spawn_gen, stale_proc.clone()) {
            Ok(()) => panic!("stale spawn from older generation should be rejected"),
            Err(returned) => returned,
        };
        assert!(Arc::ptr_eq(&stale_err, &stale_proc));
        assert!(!lc.processes.contains_key("codex"));
        stale_err.shutdown();

        // Spawning again at generation 1 succeeds.
        let fresh_gen = lc.generation_of("codex");
        let fresh_proc = spawn_sleeping_process();
        assert!(lc.insert_process_if_current("codex", fresh_gen, fresh_proc.clone()).is_ok());
        assert!(lc.processes.get("codex").is_some_and(|p| Arc::ptr_eq(p, &fresh_proc)));

        // A subsequent save during an active turn advances generation again and marks restart_pending.
        assert_eq!(lc.begin_turn("codex", "s1"), TurnRegistration::Started(1));
        let pending_restart = lc.request_restart("codex");
        assert!(pending_restart.shutdown.is_none());
        assert_eq!(pending_restart.emit_pending, Some(true));
        assert_eq!(lc.generation_of("codex"), 2);

        let late_proc = spawn_sleeping_process();
        let rejected = match lc.insert_process_if_current("codex", fresh_gen, late_proc.clone()) {
            Ok(()) => panic!("spawn from superseded generation should be rejected"),
            Err(returned) => returned,
        };
        assert!(Arc::ptr_eq(&rejected, &late_proc));
        assert!(lc.processes.get("codex").is_some_and(|p| Arc::ptr_eq(p, &fresh_proc)));

        rejected.shutdown();
        fresh_proc.shutdown();
    }

    #[test]
    fn an_acp_agent_is_run_by_the_bundled_adapter() {
        let agent = |acp| CustomAgent {
            id: "gemini".into(), name: "Gemini CLI".into(), command: "gemini".into(), args: vec!["--acp".into()], acp,
        };
        let def = agent(true).into_def("/app");
        assert_eq!(def.command, "python");
        assert!(def.args[0].ends_with("main.py"));
        assert_eq!(def.args[1..], ["--agent-id", "gemini", "--agent-name", "Gemini CLI", "--acp-args=[\"--acp\"]", "--cli", "gemini"]);
        assert!(def.cli_selectable);
        let plain = agent(false).into_def("/app");
        assert_eq!((plain.command.as_str(), plain.args.as_slice()), ("gemini", &["--acp".to_string()][..]));
        // agents.json written before ACP support has no "acp" field.
        let old: CustomAgent = serde_json::from_str(r#"{"id":"x","name":"X","command":"x","args":[]}"#).unwrap();
        assert!(!old.acp);
    }

    #[test]
    fn adapter_launch_args_appends_cli_only_when_selectable_and_set() {
        let base = vec!["adapters/claude-code/src/main.mjs".to_string()];
        assert_eq!(
            adapter_launch_args(&base, true, Some("C:\\tools\\claude.exe")),
            vec![
                "adapters/claude-code/src/main.mjs".to_string(),
                "--cli".to_string(),
                "C:\\tools\\claude.exe".to_string(),
            ]
        );
        assert_eq!(
            adapter_launch_args(&base, true, Some("  C:\\tools\\claude.exe  ")),
            vec![
                "adapters/claude-code/src/main.mjs".to_string(),
                "--cli".to_string(),
                "C:\\tools\\claude.exe".to_string(),
            ]
        );
        assert_eq!(adapter_launch_args(&base, true, Some("   ")), base);
        assert_eq!(adapter_launch_args(&base, true, None), base);
        assert_eq!(adapter_launch_args(&base, false, Some("C:\\tools\\claude.exe")), base);
    }

    #[test]
    fn adapter_settings_cli_path_is_backward_compatible() {
        let legacy: AdapterSettings = serde_json::from_str(r#"{"pluginsEnabled":true,"disabledPlugins":["p1"]}"#).unwrap();
        assert!(legacy.plugins_enabled);
        assert_eq!(legacy.disabled_plugins, vec!["p1".to_string()]);
        assert_eq!(legacy.cli_path, None);

        let with_cli = AdapterSettings {
            plugins_enabled: false,
            disabled_plugins: vec![],
            cli_path: Some("/custom/bin/codex".to_string()),
        };
        let encoded = serde_json::to_string(&with_cli).unwrap();
        assert!(encoded.contains("\"cliPath\":\"/custom/bin/codex\""));
        let decoded: AdapterSettings = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.cli_path.as_deref(), Some("/custom/bin/codex"));
    }
}
