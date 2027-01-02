use super::*;
use std::collections::HashSet;

#[test]
fn permissions_and_shapes_are_explicit() {
    let mut names = HashSet::new();
    let mut p = Policy {
        mode: Mode::Inspect,
        raw: false,
        device: false,
        server_resources: false,
        auto_approve: false,
        actions: vec![],
        generation: String::new(),
    };
    for a in catalog::ACTIONS {
        assert!(names.insert(a.name));
        assert_eq!(p.allows(*a), a.read());
        assert!(a.validate(&json!({"connection":{"host":"other"}})).is_err());
        assert!(!a.label.is_empty());
    }
    p.mode = Mode::Operate;
    assert!(!p.allows(catalog::get("helper.prepare").unwrap()));
    p.mode = Mode::Custom;
    p.actions.push("helper.status".into());
    assert!(!p.allows(catalog::get("system.overview").unwrap()));
    assert!(p.allows(catalog::get("helper.status").unwrap()));
    assert!(catalog::get("system.overview")
        .unwrap()
        .validate(&json!({"details":"true"}))
        .is_err());
    assert!(catalog::get("ssh_write").is_err());
}
#[test]
fn prompt_preferences_still_require_device_access_and_review() {
    let action = catalog::get("preferences.set").unwrap();
    assert_eq!(
        action.local_scope(),
        Some(local_id::LocalMcpScope::Preferences)
    );
    assert!(action.approval());
    for name in ["reduceAiConfirmations", "allowAiSshFallback"] {
        action
            .validate(&json!({"name":name,"enabled":true}))
            .unwrap();
        assert!(action
            .validate(&json!({"name":name,"enabled":"true"}))
            .is_err());
    }
}

#[test]
fn docker_install_preserves_existing_daemon_settings() {
    let install = catalog::get("docker.engine.install").unwrap();
    install
        .validate(&json!({"version":"", "dataRoot":"", "mirrors":[], "boot":true}))
        .unwrap();
}

#[test]
fn remote_errors_keep_timeout_and_recovery_guidance_without_echoing_payloads() {
    for error in [
        "Docker helper timed out",
        "systemctl: context deadline exceeded",
        "Docker 操作超时",
    ] {
        assert!(execute::timed_out(error));
        let message = execute::safe_error(&format!("{error}: secret"));
        assert!(message.contains("超时"));
        assert!(!message.contains("secret"));
    }
    assert!(!execute::timed_out("missing helper"));
    let restored = execute::safe_error("更新失败，已自动回滚至 v1.2。Docker 操作超时 secret");
    assert!(restored.contains("已自动恢复") && !restored.contains("secret"));
    let pending = execute::safe_error("更新失败，自动回滚也失败。Docker 操作超时 secret");
    assert!(pending.contains("compose.recoverUpgrade") && !pending.contains("secret"));
    assert!(execute::safe_error("SSH channel closed").contains("中断"));
    assert!(execute::safe_error("已有 daemon.json").contains("dataRoot"));
    assert!(execute::safe_error("frps 版本校验失败").contains("校验失败"));
}

#[test]
fn discover_accepts_every_canonical_name_and_ignores_case() {
    for action in catalog::ACTIONS {
        let result = catalog::discover(&action.name.to_ascii_uppercase());
        assert!(
            result["actions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["name"] == action.name),
            "{}",
            action.name
        );
    }
    assert!(
        catalog::discover("compose.redisConnect")["examples"]["compose.redisConnect"].is_object()
    );
}
#[test]
fn projects_only_safe_scalars() {
    assert_eq!(
        catalog::project(
            &json!([{"id":"a","name":{"password":"hidden"},"privateKey":"hidden"}]),
            "id name"
        ),
        json!([{"id":"a"}])
    );
}

#[test]
fn local_actions_never_inherit_server_or_group_authority() {
    let mut legacy: Policy =
        serde_json::from_value(json!({"mode":"full","raw":true,"device":true})).unwrap();
    let mut limited = legacy.clone();
    limited.device = false;
    let mut new = limited.clone();
    new.prepare_server_grant().unwrap();
    let mut scopes = HashSet::new();
    for a in catalog::ACTIONS.iter().copied() {
        if let Some(scope) = a.local_scope() {
            scopes.insert(json!(scope).to_string());
            assert!(a.approval() && !a.read() && !a.helper, "{}", a.name);
            assert!(!legacy.allows(a) && !new.allows(a));
            let mut custom = new.clone();
            custom.mode = Mode::Custom;
            custom.actions.push(a.name.into());
            assert!(!custom.allows(a));
            assert!(custom.prepare_server_grant().is_err());
        } else if a.uses_local_input() {
            assert!(
                a.approval() && legacy.allows(a) && new.allows(a),
                "{}",
                a.name
            );
            assert!(!limited.allows(a));
        }
    }
    assert_eq!(scopes.len(), 7);
    limited.renew();
    assert!(!limited.allows(catalog::get("script.run").unwrap()));
    legacy.prepare_server_grant().unwrap();
    assert!(!legacy.device && legacy.server_resources);
}

#[tokio::test]
async fn local_requests_need_a_live_scoped_id_and_no_server() {
    use local_id::{LocalMcpRequest, LocalMcpScope::Desktop};
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let pool = Arc::new(SshPool::default());
    let grant = || {
        Some(LocalMcpRequest {
            enabled: true,
            scopes: vec![Desktop],
        })
    };
    let item = local_id::save(root, None, grant()).unwrap().unwrap();
    let id = item.id.clone();
    let call = |id: &str, action: &str| {
        Request::Plan(serde_json::from_value(json!({"id":id, "action":action})).unwrap())
    };
    let send = |request| handle(root, Arc::clone(&pool), request);
    for wrong in [
        "starssh-000000000000",
        "starssh-group-000000000000",
        "starssh-local-abc",
    ] {
        assert!(send(call(wrong, "desktop.version")).await.is_err());
    }
    assert!(send(call(&id, "key.list")).await.is_err());
    assert!(send(call(&id, "script.run")).await.is_err());
    assert!(management_selector(id.clone(), Some("server")).is_err());
    assert!(ai_ssh::ssh_target_id(id.clone(), None).is_err());
    assert!(ai_ssh::resolve_ssh_target(root, &id).is_err());
    let plan = send(call(&id, "desktop.version")).await.unwrap();
    assert_eq!(plan["requiresApproval"], true);
    let task = || Task {
        id: id.clone(),
        server_id: None,
        task_id: plan["planId"].as_str().unwrap().into(),
    };
    let result = send(Request::Apply(task())).await.unwrap();
    assert_eq!(result["state"], "waiting");
    let tasks = journal::list(root, root).unwrap();
    assert_eq!(tasks[0]["localTarget"], true);
    assert!(tasks[0].get("autoApproved").is_none());
    assert!(journal::poll_for_test(root).unwrap().is_none());
    assert!(!json!(tasks).to_string().contains(&id));
    for _ in 1..24 {
        send(call(&id, "desktop.version")).await.unwrap();
    }
    assert!(send(call(&id, "desktop.version")).await.is_err());
    let renewed = local_id::save(root, Some(item), grant()).unwrap().unwrap();
    assert_eq!(renewed.id, id);
    assert!(send(Request::Status(task())).await.is_err());
    send(call(&id, "desktop.version")).await.unwrap();
    assert_eq!(
        journal::list(root, root)
            .unwrap()
            .iter()
            .filter(|r| r["state"] == "cancelled")
            .count(),
        24
    );
    local_id::save(root, Some(renewed), None).unwrap();
    assert!(journal::list(root, root)
        .unwrap()
        .iter()
        .all(|r| r["state"] == "cancelled"));
    assert!(send(call(&id, "desktop.version")).await.is_err());
}

// Keep management tests offline. Supply the preview that remote checks would
// produce, then exercise the real per-ID grants, encrypted journal and queue.
mod auto_approval {
    use super::*;

    fn fixture(root: &Path, server: &str, mut policy: Policy, group: bool) -> String {
        let saved = json!({
            "id": server, "name": server, "host": format!("{server}.invalid"), "port": 22,
            "username": "root", "authType": "password", "password": "fixture", "privateKey": "",
            "autoLoadFileManager": false, "installStarSshHelper": true, "enableX11Forwarding": false,
            "x11Display": "", "group": "", "order": 0, "notes": "", "createdAt": 0, "updatedAt": 0
        });
        connection_file::write(
            &root.join(format!("{server}.json")),
            &serde_json::to_vec(&saved).unwrap(),
        )
        .unwrap();
        let id = if group {
            ai_ssh::create_group_id(root, String::new(), String::new())
        } else {
            ai_ssh::create_connection_id(root, server.into(), String::new())
        }
        .unwrap()
        .id;
        policy.prepare_server_grant().unwrap();
        let mut records = ai_ssh::list_connection_ids(root).unwrap();
        records.iter_mut().find(|r| r.id == id).unwrap().management = Some(policy);
        ai_ssh::write_connection_ids(root, &records).unwrap();
        management_selector(id, group.then_some(server)).unwrap()
    }

    fn full(auto_approve: bool) -> Policy {
        Policy {
            mode: Mode::Full,
            auto_approve,
            ..Policy::synced()
        }
    }

    fn plan(
        root: &Path,
        selector: &str,
        name: &str,
        args: Value,
        preview: Value,
        manual: bool,
    ) -> Task {
        let a = catalog::get(name).unwrap();
        let grant = resolve_grant(root, selector, a).unwrap();
        a.validate(&args).unwrap();
        let p = journal::plan(&grant, a, args, preview).unwrap();
        assert_eq!(p["requiresApproval"], manual, "{name}");
        assert_eq!(p["preview"]["approval"], manual, "{name}");
        let (id, server_id) = selector
            .split_once('.')
            .map_or((selector, None), |(i, s)| (i, Some(s.to_owned())));
        Task {
            id: id.into(),
            server_id,
            task_id: p["planId"].as_str().unwrap().into(),
        }
    }

    #[test]
    fn old_synced_and_downgraded_grants_default_to_manual() {
        let legacy: Policy =
            serde_json::from_value(json!({"mode":"full","raw":true,"device":true})).unwrap();
        for mut p in [legacy, Policy::synced()] {
            p.prepare_server_grant().unwrap();
            assert!(!p.auto_approve);
            assert!(json!(p).get("autoApprove").is_none());
        }
        for mode in [Mode::Off, Mode::Inspect, Mode::Operate] {
            let mut p = full(true);
            p.mode = mode;
            p.prepare_server_grant().unwrap();
            assert!(!p.auto_approve);
            p.mode = Mode::Full;
            p.prepare_server_grant().unwrap();
            assert!(!p.auto_approve);
        }
    }

    #[test]
    fn automatic_review_never_skips_input_or_a_confirmation() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let id = fixture(root, "test", full(true), false);
        for (name, args, preview) in [
            ("script.run", json!({}), json!({})),
            (
                "ssh.verifyKey",
                json!({}),
                json!({"requiresKeySelection":false}),
            ),
            ("file.upload", json!({"remotePath":"/demo"}), json!({})),
            (
                "cert.autoRenew",
                json!({"id":"cert","enabled":true,"renewBeforeDays":30,"httpPort":80}),
                json!({}),
            ),
            (
                "file.delete",
                json!({"path":"/demo","isDirectory":false}),
                json!({"confirmation":"/demo"}),
            ),
        ] {
            let task = plan(root, &id, name, args, preview, true);
            let applied = journal::transition(root, task, State::Running, None).unwrap();
            assert_eq!(applied["state"], "waiting", "{name}");
            assert!(applied.get("autoApproved").is_none());
            assert_eq!(
                journal::list(root, root).unwrap()[0]["needsInput"],
                true,
                "{name}"
            );
        }
        assert!(journal::poll_for_test(root).unwrap().is_none());
    }

    #[test]
    fn cluster_pairing_needs_both_ids_to_opt_in() {
        for (primary, member) in [(false, true), (true, false), (true, true)] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let id = fixture(root, "primary", full(primary), false);
            let peer = fixture(root, "member", full(member), false);
            let a = catalog::get("cluster.add").unwrap();
            let m = resolve_grant(root, &peer, a).unwrap();
            let args = json!({
                "id":"demo", "revision":1, "memberId":peer,
                "nodeName":"member", "host":"member.invalid", "port":22
            });
            let mut forged = args.clone();
            forged["memberAutoApprove"] = json!(true);
            assert!(a.validate(&forged).is_err());
            let preview = json!({"memberAutoApprove":m.auto_approve, "memberStamp":m.stamp});
            let both = primary && member;
            let task = plan(root, &id, a.name, args, preview, !both);
            let applied = journal::transition(root, task, State::Running, None).unwrap();
            assert_eq!(applied["state"], if both { "queued" } else { "waiting" });
            assert!(!json!(journal::list(root, root).unwrap())
                .to_string()
                .contains(&peer));
        }
    }

    #[test]
    fn scoped_group_approvals_share_one_execution_slot() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let id = fixture(root, "test", full(false), false);
        let policy = Policy {
            mode: Mode::Custom,
            actions: vec!["helper.prepare".into()],
            ..full(true)
        };
        let group = fixture(root, "test", policy, true);
        assert!(resolve_grant(root, &group, catalog::get("terminal.run").unwrap()).is_err());
        assert!(resolve_grant(root, &group, catalog::get("desktop.version").unwrap()).is_err());
        let manual = plan(root, &id, "helper.prepare", json!({}), json!({}), true);
        assert_eq!(
            journal::transition(root, manual, State::Running, None).unwrap()["state"],
            "waiting"
        );
        for _ in 0..2 {
            let task = plan(root, &group, "helper.prepare", json!({}), json!({}), false);
            let res = journal::transition(root, task, State::Running, None).unwrap();
            assert_eq!(res["state"], "queued");
            assert_eq!(res["autoApproved"], true);
        }
        let rows = journal::list(root, root).unwrap();
        assert_eq!(rows[2]["needsInput"], false);
        let (first, guard) = journal::poll_for_test(root).unwrap().unwrap();
        assert_eq!(rows[1]["taskId"], first);
        assert!(journal::poll_for_test(root).unwrap().is_none());
        drop(guard);
        let (second, _guard) = journal::poll_for_test(root).unwrap().unwrap();
        assert_eq!(rows[0]["taskId"], second);
        let current = journal::list(root, root).unwrap();
        assert_eq!(current[0]["autoApproved"], true);
        assert_eq!(current[2]["state"], "waiting");
    }

    #[test]
    fn busy_terminal_command_queues_once_and_retries_after_unlock() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let id = fixture(root, "test", full(true), false);
        let first = plan(root, &id, "helper.prepare", json!({}), json!({}), false);
        journal::transition(root, first, State::Running, None).unwrap();
        let (_, guard) = journal::poll_for_test(root).unwrap().unwrap();

        let task = plan(
            root,
            &id,
            "terminal.run",
            json!({"command":"pwd"}),
            json!({}),
            false,
        );
        let task_id = task.task_id.clone();
        let result = journal::transition(root, task, State::Running, None).unwrap();
        assert_eq!(result["state"], "queued");
        assert_eq!(result["autoApproved"], true);
        let duplicate = Task {
            id,
            server_id: None,
            task_id: task_id.clone(),
        };
        assert_eq!(
            journal::transition(root, duplicate, State::Running, None).unwrap(),
            result
        );
        assert!(journal::poll_for_test(root).unwrap().is_none());

        drop(guard);
        let (selected, _guard) = journal::poll_for_test(root).unwrap().unwrap();
        assert_eq!(selected, task_id);
        assert_eq!(journal::list(root, root).unwrap().len(), 2);
    }

    #[test]
    fn changing_auto_approval_invalidates_existing_requests_in_both_directions() {
        for auto in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let id = fixture(root, "test", full(auto), false);
            let task = plan(root, &id, "helper.prepare", json!({}), json!({}), !auto);
            let res = journal::transition(root, task, State::Running, None).unwrap();
            assert_eq!(res["state"], if auto { "queued" } else { "waiting" });
            let mut records = ai_ssh::list_connection_ids(root).unwrap();
            let policy = records[0].management.as_mut().unwrap();
            policy.auto_approve = !auto;
            policy.prepare_server_grant().unwrap();
            ai_ssh::write_connection_ids(root, &records).unwrap();
            assert!(journal::poll_for_test(root).unwrap().is_none());
            assert_eq!(journal::list(root, root).unwrap()[0]["state"], "cancelled");
        }
    }

    #[test]
    fn queued_requests_are_rechecked_before_dispatch() {
        for expected in ["cancelled", "expired"] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let id = fixture(root, "test", full(true), false);
            let task = plan(root, &id, "helper.prepare", json!({}), json!({}), false);
            let res = journal::transition(root, task, State::Running, None).unwrap();
            assert_eq!(res["state"], "queued");
            if expected == "cancelled" {
                ai_ssh::delete_connection_id(root, &id).unwrap();
            } else {
                let path = root.join("_mcp_tasks.bin");
                let mut rows: Value =
                    serde_json::from_slice(&connection_file::read(&path).unwrap()).unwrap();
                rows[0]["created"] = json!(0);
                connection_file::write(&path, &serde_json::to_vec(&rows).unwrap()).unwrap();
            }
            assert!(journal::poll_for_test(root).unwrap().is_none());
            let rows = journal::list(root, root).unwrap();
            assert_eq!(rows[0]["state"], expected);
            assert_eq!(rows[0]["autoApproved"], true);
            assert!(rows[0].get("args").is_none() && rows[0].get("preview").is_none());
        }
    }
}
