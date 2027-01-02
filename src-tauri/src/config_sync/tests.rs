use super::*;
use std::{
    net::TcpListener,
    process::{Child, Command, Stdio},
    time::Duration,
};

// RFC 6238, Appendix B, SHA-1 test vector in Base32.
const RFC_6238_BASE32: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

struct Fixture {
    dir: PathBuf,
    child: Option<Child>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}
fn script(id: &str, content: &str) -> Value {
    json!({"id":id,"name":id,"content":content,"description":"","sortOrder":0,"createdAt":1,"updatedAt":2})
}
fn scripts(dir: &Path, items: &[Value]) {
    write_private_file(
        &dir.join("_scripts.json"),
        &serde_json::to_vec(items).unwrap(),
    )
    .unwrap()
}
fn otp(secret: &str) -> String {
    use ring::hmac;
    let seed = data_encoding::BASE32_NOPAD
        .decode(secret.as_bytes())
        .unwrap();
    let step = (crate::paths::current_timestamp().unwrap() / 30).to_be_bytes();
    let mac = hmac::sign(
        &hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &seed),
        &step,
    );
    let sig = mac.as_ref();
    let i = (sig[19] & 15) as usize;
    let n = u32::from_be_bytes(sig[i..i + 4].try_into().unwrap()) & 0x7fffffff;
    format!("{:06}", n % 1_000_000)
}
fn seed_connections_and_cas(dir: &Path) -> Vec<String> {
    use crate::site_certs::ca::{validated_ca_id, write_ca_library, CaMaterial};
    let connection = json!({
        "id":"conn-fixture","name":"Server","group":"team","host":"server.invalid","username":"alice","port":22,
        "extraGroups":[{"group":"project","order":5}],
        "authType":"keyboardInteractive","password":"private-ssh-fixture","privateKey":"","privateKeyPassphrase":null,
        "totpSecret":RFC_6238_BASE32,
        "autoLoadFileManager":false,"installStarSshHelper":false,"enableX11Forwarding":false,"x11Display":"","order":1,"notes":"","createdAt":1,"updatedAt":1,
        "futureProperty":{"keep":true}
    });
    connection_file::write(
        &dir.join("conn-fixture.json"),
        &serde_json::to_vec(&connection).unwrap(),
    )
    .unwrap();
    write_private_file(&dir.join("_groups.json"), br#"["team","","empty"]"#).unwrap();
    write_private_file(
        &dir.join("_recent_connections.json"),
        br#"[{"id":"conn-fixture","lastConnectedAt":10}]"#,
    )
    .unwrap();
    let cas: BTreeMap<_, _> = (0..2)
        .map(|_| {
            let key = rcgen::KeyPair::generate().unwrap();
            let mut cert = rcgen::CertificateParams::default();
            cert.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
            let ca = CaMaterial {
                cert_pem: cert.self_signed(&key).unwrap().pem(),
                key_pem: key.serialize_pem(),
            };
            (validated_ca_id(&ca).unwrap(), ca)
        })
        .collect();
    write_ca_library(dir, &cas).unwrap();
    cas.into_keys().collect()
}

#[test]
fn bulk_trust_skips_imports_conflicts_and_stale_summaries() {
    let dir = std::env::temp_dir().join(format!("starssh-review-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    seed_connections_and_cas(&dir);
    let key = crypto::encode(&[5; 32]);
    let path = dir.join("conn-fixture.json");
    let mut doc: Value = serde_json::from_slice(&connection_file::read(&path).unwrap()).unwrap();
    let pin = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    let other = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA";
    let sync = |doc: &Value| {
        connection_file::write(&path, &serde_json::to_vec(doc).unwrap()).unwrap();
        let mut state = SyncState::default();
        state.base = local::read_items(&dir, &key).unwrap();
        save_sealed(&dir, STATE, &state).unwrap();
        host_keys::review(&dir, Some(&key)).unwrap()
    };
    doc["hostKeyFingerprint"] = json!(pin);
    doc["hostKeyUnverified"] = json!(true);
    let imported = sync(&doc);
    assert_eq!(imported[0]["eligible"], false);
    assert!(host_keys::trust(&dir, &key, &json!(imported)).is_err());
    doc.as_object_mut().unwrap().remove("hostKeyUnverified");
    let report = sync(&doc);
    assert_eq!(report[0]["eligible"], true);
    doc["hostKeyFingerprint"] = json!(other);
    assert_eq!(sync(&doc)[0]["eligible"], true);
    assert!(host_keys::trust(&dir, &key, &json!(report)).is_err());
    assert!(crate::host_keys::known_hosts(&dir).unwrap().is_empty());
    crate::host_keys::write_trusted(&dir, &[("[server.invalid]:22".into(), pin.into())].into())
        .unwrap();
    let conflicted = sync(&doc);
    assert_eq!(conflicted[0]["eligible"], false);
    assert_eq!(conflicted[0]["conflict"], true);
    assert!(host_keys::trust(&dir, &key, &json!(conflicted)).is_err());
    assert_eq!(
        crate::host_keys::known_hosts(&dir).unwrap()["[server.invalid]:22"],
        pin
    );
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn fingerprint_review_only_trusts_the_selected_endpoints_and_rechecks_the_whole_selection() {
    let fixture = Fixture {
        dir: std::env::temp_dir().join(format!("starssh-review-{}", uuid::Uuid::new_v4())),
        child: None,
    };
    let dir = &fixture.dir;
    fs::create_dir_all(dir).unwrap();
    seed_connections_and_cas(dir);
    let key = crypto::encode(&[5; 32]);
    let first = dir.join("conn-fixture.json");
    let mut doc: Value = serde_json::from_slice(&connection_file::read(&first).unwrap()).unwrap();
    let pin = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    assert!(host_keys::review(dir, None).unwrap()[0]["fingerprint"].is_null());
    doc["hostKeyFingerprint"] = json!(pin);
    connection_file::write(&first, &serde_json::to_vec(&doc).unwrap()).unwrap();
    doc["id"] = json!("conn-alt");
    doc["port"] = json!(2222);
    connection_file::write(
        &dir.join("conn-alt.json"),
        &serde_json::to_vec(&doc).unwrap(),
    )
    .unwrap();
    let mut state = SyncState::default();
    state.base = local::read_items(dir, &key).unwrap();
    save_sealed(dir, STATE, &state).unwrap();
    let rows = host_keys::review(dir, Some(&key)).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["eligible"] == true));
    assert!(host_keys::review(dir, None)
        .unwrap()
        .iter()
        .all(|row| row["eligible"] == false));
    let mut forged = rows.clone();
    forged[1]["endpoint"] = json!("[other.invalid]:22");
    assert!(host_keys::trust(dir, &key, &json!(forged)).is_err());
    assert!(host_keys::trust(dir, &key, &json!([])).is_err());
    assert!(crate::host_keys::known_hosts(dir).unwrap().is_empty());
    let selected = rows.iter().find(|r| r["id"] == "conn-alt").unwrap();
    host_keys::trust(dir, &key, &json!([selected])).unwrap();
    let known = crate::host_keys::known_hosts(dir).unwrap();
    assert_eq!(known.len(), 1);
    assert_eq!(known["[server.invalid]:2222"], pin);
    assert!(host_keys::trust(dir, &key, &json!(rows)).is_err());
    let rows = host_keys::review(dir, Some(&key)).unwrap();
    assert_eq!(rows.iter().filter(|r| r["eligible"] == true).count(), 1);
    assert!(host_keys::review(dir, None)
        .unwrap()
        .iter()
        .any(|r| r["local"] == pin));
}

#[test]
fn fingerprint_review_checks_aliases_missing_from_the_current_connection_list() {
    let fixture = Fixture {
        dir: std::env::temp_dir().join(format!("starssh-alias-{}", uuid::Uuid::new_v4())),
        child: None,
    };
    let dir = &fixture.dir;
    fs::create_dir_all(dir).unwrap();
    seed_connections_and_cas(dir);
    let key = crypto::encode(&[5; 32]);
    let path = dir.join("conn-fixture.json");
    let mut doc: Value = serde_json::from_slice(&connection_file::read(&path).unwrap()).unwrap();
    doc["hostKeyFingerprint"] = json!("SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    connection_file::write(&path, &serde_json::to_vec(&doc).unwrap()).unwrap();
    let mut state = SyncState::default();
    state.base = local::read_items(dir, &key).unwrap();
    save_sealed(dir, STATE, &state).unwrap();
    let rows = host_keys::review(dir, Some(&key)).unwrap();
    assert_eq!(rows[0]["eligible"], true);
    let mut alias = doc.clone();
    alias["id"] = json!("deleted");
    alias["host"] = json!("SERVER.INVALID");
    alias["hostKeyFingerprint"] = json!("SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA");
    state.conflicts.insert(
        "conflict".into(),
        engine::Conflict {
            item: "connection:deleted".into(),
            value: alias.clone(),
        },
    );
    save_sealed(dir, STATE, &state).unwrap();
    assert_eq!(
        host_keys::review(dir, Some(&key)).unwrap()[0]["conflict"],
        true
    );
    assert!(host_keys::trust(dir, &key, &json!(rows)).is_err());
    state.conflicts.clear();
    state
        .base
        .insert("connection:deleted".into(), alias.clone());
    save_sealed(dir, STATE, &state).unwrap();
    assert!(host_keys::trust(dir, &key, &json!(rows)).is_err());
    state.base.remove("connection:deleted");
    save_sealed(dir, STATE, &state).unwrap();
    alias["hostKeyFingerprint"] = doc["hostKeyFingerprint"].clone();
    alias["hostKeyUnverified"] = json!(true);
    connection_file::write(
        &dir.join("deleted.json"),
        &serde_json::to_vec(&alias).unwrap(),
    )
    .unwrap();
    assert!(host_keys::trust(dir, &key, &json!(rows)).is_err());
    assert!(crate::host_keys::known_hosts(dir).unwrap().is_empty());
}

#[test]
fn old_clients_can_pass_through_extra_group_ids_without_creating_phantom_groups() {
    let dir = std::env::temp_dir().join(format!("starssh-group-upgrade-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    seed_connections_and_cas(&dir);
    let key = crypto::encode(&[7; 32]);
    let before = local::read_items(&dir, &key).unwrap();
    let mut older = before["connection:conn-fixture"].clone();
    let file = dir.join("conn-fixture.json");
    // An old client translates the first group, preserving unknown fields.
    older["group"] = json!("team");
    connection_file::write(&file, &serde_json::to_vec(&older).unwrap()).unwrap();
    let (saved, doc) = crate::saved_connections::read_connection_document(&file).unwrap();
    assert_eq!(saved.groups.order_in("project"), Some(5));
    assert!(doc.get("extraGroupIds").is_none());
    assert_eq!(local::read_items(&dir, &key).unwrap(), before);
    for group in ["project", ""] {
        older["group"] = json!(group);
        connection_file::write(&file, &serde_json::to_vec(&older).unwrap()).unwrap();
        let (saved, _) = crate::saved_connections::read_connection_document(&file).unwrap();
        assert_eq!(saved.groups.names().collect::<Vec<_>>(), [group]);
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn sync_removes_only_deleted_group_memberships() {
    let mut items = Items::new();
    let mut state = SyncState::default();
    for (order, name) in ["a", "b", "c"].into_iter().enumerate() {
        items.insert(format!("group:{name}"), json!({"name":name,"order":order}));
    }
    let key = "connection:shared";
    items.insert(
        key.into(),
        json!({"group":"a","order":1,"extraGroupIds":[
        {"group":"b","order":3},{"group":"c","order":5}
    ], "future":true}),
    );
    items.insert(
        "connection:mixed".into(),
        json!({"group":"c","order":3,"defaultGroupOrder":0}),
    );
    state.base = items.clone();
    let mut delete = |items, group| {
        engine::merge(
            &mut state,
            items,
            [(format!("group:{group}"), Value::Null)].into(),
        )
    };
    let after = delete(&items, "b");
    assert_eq!(
        after[key]["extraGroupIds"],
        json!([{"group":"c","order":5}])
    );
    let after = delete(&after, "a");
    assert_eq!(after[key], json!({"group":"c","order":5,"future":true}));
    let after = delete(&after, "c");
    assert_eq!(after[key], json!({"group":"","order":5,"future":true}));
    assert_eq!(after["connection:mixed"], json!({"group":"","order":0}));
}

#[test]
fn remote_delete_keeps_offline_edit_and_tombstone() {
    let mut s = SyncState::default();
    s.base.insert("script:a".into(), script("a", "base"));
    let local = Items::from([("script:a".into(), script("a", "offline"))]);
    let merged = engine::merge(
        &mut s,
        &local,
        Items::from([("script:a".into(), Value::Null)]),
    );
    assert!(merged.is_empty());
    assert_eq!(
        s.conflicts.values().next().unwrap().value,
        local["script:a"]
    );
    assert!(engine::diff(&s.base, &merged).is_empty());
}

#[test]
fn resolving_a_conflict_requires_the_exact_values_that_were_inspected() {
    let key = crypto::encode(&[42; 32]);
    let item = "connection:example";
    let previous = json!({"password":"fixture-one"});
    let current = Items::from([(item.into(), json!({"password":"fixture-two"}))]);
    let saved = json!({"password":"fixture-three"});
    let mut state = SyncState::default();
    let conflict = engine::Conflict {
        item: item.into(),
        value: saved.clone(),
    };
    let stale = engine::conflict_version(&key, &previous, &conflict).unwrap();
    let fresh = engine::conflict_version(&key, &current[item], &conflict).unwrap();
    assert_eq!(
        engine::conflict_detail(&previous, &saved),
        engine::conflict_detail(&current[item], &saved)
    );
    state.conflicts.insert("c".into(), conflict);
    for use_saved in [false, true] {
        let mut state = state.clone();
        assert!(
            engine::resolve_conflict(&mut state, &current, "c", &stale, use_saved, &key).is_err()
        );
        assert!(state.conflicts.contains_key("c"));
        let result =
            engine::resolve_conflict(&mut state, &current, "c", &fresh, use_saved, &key).unwrap();
        assert_eq!(
            &result[item],
            if use_saved { &saved } else { &current[item] }
        );
        assert!(state.conflicts.is_empty());
    }
}

#[tokio::test]
#[ignore = "starts the Rust sync server on loopback"]
async fn two_devices_against_rust_backend() {
    use crate::ai_ssh::{
        create_connection_id, create_group_id, delete_connection_id, list_group_servers,
        set_connection_id_enabled, validate_connection_id,
    };
    // CI supplies the extracted release binary. Local tests build the native
    // server with Cargo, using an independent target directory on both OSes.
    let exe = if let Some(path) = std::env::var_os("STAR_SSH_TEST_SYNC_SERVER") {
        fs::canonicalize(path).expect("STAR_SSH_TEST_SYNC_SERVER must name a local binary")
    } else {
        let backend = Path::new(env!("CARGO_MANIFEST_DIR")).join("../backend");
        assert!(Command::new(env!("CARGO"))
            .args(["build", "--locked", "--bin", "star-ssh-sync"])
            .args(["--target-dir", "target"])
            .env_remove("CARGO_BUILD_TARGET")
            .current_dir(&backend)
            .status()
            .expect("could not build the sync server")
            .success());
        backend
            .join("target/debug")
            .join(format!("star-ssh-sync{}", std::env::consts::EXE_SUFFIX))
    };
    let dir = std::env::temp_dir().join(format!("starssh-sync-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let mut fixture = Fixture {
        dir: dir.clone(),
        child: None,
    };
    let port = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let store = dir.join("remote");
    fixture.child = Some(
        Command::new(exe)
            .env_remove("STAR_SSH_SYNC_MASTER_KEY")
            .env("STAR_SSH_SYNC_ADDR", format!("127.0.0.1:{port}"))
            .env("STAR_SSH_SYNC_DATA_DIR", &store)
            .env("STAR_SSH_SYNC_LOG_DIR", dir.join("logs"))
            .current_dir(&dir)
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let url = format!("http://127.0.0.1:{port}");
    let health = reqwest::Client::builder()
        .timeout(Duration::from_millis(250))
        .build()
        .unwrap();
    for _ in 0..50 {
        assert!(
            fixture
                .child
                .as_mut()
                .unwrap()
                .try_wait()
                .unwrap()
                .is_none(),
            "sync server exited at startup"
        );
        if health.get(format!("{url}/health")).send().await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await
    }
    let api = Api::new(&url).unwrap();
    let mut a = api
        .authenticate("alice", "correct-horse", "", true)
        .await
        .unwrap()
        .unwrap();
    let mut b = api
        .authenticate("alice", "correct-horse", "", false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(a.key, b.key);
    assert!(api
        .authenticate("alice", "wrong-password", "", false)
        .await
        .is_err());
    let (left, right) = (dir.join("left"), dir.join("right"));
    for (d, s) in [(&left, &a), (&right, &b)] {
        fs::create_dir(d).unwrap();
        locked(d, || activate(d, s)).unwrap();
    }
    // Even when both devices synchronize the same server and group IDs,
    // a desktop grant belongs only to its own profile on this computer.
    use crate::management::local_id;
    let local_grant = local_id::save(
        &left,
        None,
        Some(serde_json::from_value(json!({"enabled":true,"scopes":["scripts"]})).unwrap()),
    )
    .unwrap();
    assert!(local_grant.is_some());
    let ca_ids = seed_connections_and_cas(&left);
    let single =
        create_connection_id(&left, "conn-fixture".into(), "private-id-label".into()).unwrap();
    let group = create_group_id(&left, "team".into(), String::new()).unwrap();
    let default = create_group_id(&left, String::new(), "default-access".into()).unwrap();
    let pin = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    crate::host_keys::write_trusted(
        &left,
        &[
            ("[server.invalid]:22".into(), pin.into()),
            ("[temporary.invalid]:22".into(), pin.into()),
        ]
        .into(),
    )
    .unwrap();
    scripts(&left, &[script("one", "private-fixture-A")]);
    scripts(&right, &[script("two", "private-fixture-B")]);
    engine::run(&left, &left, &api, &mut a, &|| {})
        .await
        .unwrap();
    engine::run(&right, &right, &api, &mut b, &|| {})
        .await
        .unwrap();
    engine::run(&left, &left, &api, &mut a, &|| {})
        .await
        .unwrap();
    assert_eq!(
        local::read_items(&left, &a.key).unwrap(),
        local::read_items(&right, &b.key).unwrap()
    );
    let received = local::read_items(&right, &b.key).unwrap();
    assert_eq!(
        received["connection:conn-fixture"]["hostKeyFingerprint"],
        pin
    );
    assert!(crate::host_keys::known_hosts(&right).unwrap().is_empty());
    locked(&right, || {
        assert!(host_keys::can_confirm_host_key(
            &right,
            "server.invalid",
            22,
            Some(pin),
            false
        )?);
        assert!(!host_keys::can_confirm_host_key(
            &right,
            "server.invalid",
            22,
            None,
            true
        )?);
        Ok(())
    })
    .unwrap();
    let report = host_keys::review(&right, Some(&b.key)).unwrap();
    assert_eq!(report.len(), 1);
    assert_eq!(report[0]["eligible"], true);
    host_keys::trust(&right, &b.key, &json!(report)).unwrap();
    assert!(host_keys::trust(&right, &b.key, &json!(report)).is_err());
    let trusted = crate::host_keys::known_hosts(&right).unwrap();
    assert_eq!(trusted.len(), 1);
    assert_eq!(trusted["[server.invalid]:22"], pin);
    assert!(validate_connection_id(&right, &single.id).is_err());
    assert!(list_group_servers(&right, &group.id).is_err());
    assert!(list_group_servers(&right, &default.id).is_err());
    assert!(set_connection_id_enabled(
        &right,
        &default.id,
        true,
        Some(json!({"group":"默认分组"}))
    )
    .is_err());
    assert_eq!(local_id::load(&left).unwrap(), local_grant);
    assert!(local_id::load(&right).unwrap().is_none());
    let grant = crate::management::Policy::synced();
    set_connection_id_enabled(
        &right,
        &default.id,
        true,
        Some(json!({"group":"","management":grant})),
    )
    .unwrap();
    assert!(list_group_servers(&right, &default.id)
        .unwrap()
        .servers
        .is_empty());
    assert!(set_connection_id_enabled(&right, &single.id, true, None).is_err());
    set_connection_id_enabled(
        &right,
        &single.id,
        true,
        Some(json!({
            "connectionId":"conn-fixture", "host":"server.invalid", "port":22, "username":"alice","management":grant
        })),
    )
    .unwrap();
    set_connection_id_enabled(
        &right,
        &group.id,
        true,
        Some(json!({"group":"team","management":grant})),
    )
    .unwrap();
    assert!(crate::ai_ssh::resolve_ssh_target(&right, &single.id).is_ok());
    assert!(validate_connection_id(&right, &single.id).is_err());
    assert_eq!(
        list_group_servers(&right, &group.id).unwrap().servers.len(),
        1
    );
    set_connection_id_enabled(&right, &single.id, false, None).unwrap();
    assert!(validate_connection_id(&left, &single.id).is_ok());
    assert_eq!(received, local::read_items(&right, &b.key).unwrap());
    assert_eq!(received.keys().filter(|k| k.starts_with("mcp:")).count(), 3);
    for (key, value) in received.iter().filter(|(k, _)| k.starts_with("mcp:")) {
        assert!(!key.contains("starssh-"));
        assert!(value.get("enabled").is_none());
        assert!(value.get("management").is_none());
    }
    assert_eq!(
        local::read_optional::<Vec<String>>(&right.join("_groups.json")).unwrap(),
        ["team", "", "empty", "project"]
    );
    let project = &received["connection:conn-fixture"]["extraGroupIds"][0];
    let project_id = project["group"].as_str().unwrap();
    assert_ne!(project_id, "project");
    assert_eq!(received[&format!("group:{project_id}")]["name"], "project");
    assert_eq!(project["order"], 5);
    let group_id = received["connection:conn-fixture"]["group"]
        .as_str()
        .unwrap();
    assert_eq!(received[&format!("group:{group_id}")]["name"], "team");
    assert_eq!(
        received["connection:conn-fixture"]["futureProperty"]["keep"],
        true
    );
    assert_eq!(received["recent:conn-fixture"]["lastConnectedAt"], 10);
    assert_eq!(
        received["connection:conn-fixture"]["totpSecret"],
        RFC_6238_BASE32
    );
    for id in ca_ids {
        assert!(received[&format!("ca:{id}")]["keyPem"]
            .as_str()
            .unwrap()
            .contains("PRIVATE KEY"));
    }
    for dir in [&left, &right] {
        let file = dir.join(crate::site_certs::ca::CA_LIBRARY_PATH);
        assert!(connection_file::is_encrypted(&fs::read(file).unwrap()));
    }
    assert!(connection_file::is_encrypted(
        &fs::read(right.join("conn-fixture.json")).unwrap()
    ));
    let mut updated = received.clone();
    updated.get_mut("connection:conn-fixture").unwrap()["defaultGroupOrder"] = json!(0);
    updated.get_mut(&format!("group:{group_id}")).unwrap()["name"] = json!("renamed");
    updated.get_mut(&format!("group:{project_id}")).unwrap()["name"] = json!("updated-project");
    local::install(
        &left,
        &received,
        &updated,
        &engine::checkpoint(&left).unwrap(),
    )
    .unwrap();
    scripts(&left, &[script("two", "private-fixture-B")]);
    scripts(
        &right,
        &[
            script("one", "offline edit"),
            script("two", "private-fixture-B"),
        ],
    );
    engine::run(&left, &left, &api, &mut a, &|| {})
        .await
        .unwrap();
    engine::run(&right, &right, &api, &mut b, &|| {})
        .await
        .unwrap();
    assert_eq!(engine::checkpoint(&right).unwrap().conflicts.len(), 1);
    let renamed: Value =
        serde_json::from_slice(&connection_file::read(&right.join("conn-fixture.json")).unwrap())
            .unwrap();
    assert_eq!(renamed["group"], "renamed");
    assert_eq!(renamed["defaultGroupOrder"], 0);
    assert_eq!(
        renamed["extraGroups"],
        json!([{"group":"updated-project","order":5}])
    );
    assert_eq!(
        list_group_servers(&right, &group.id).unwrap().group,
        "renamed"
    );
    let members = list_group_servers(&right, &default.id).unwrap().servers;
    assert_eq!(members.len(), 1);
    assert_eq!(members[0].server_id, "conn-fixture");
    set_connection_id_enabled(&right, &default.id, false, None).unwrap();
    assert!(list_group_servers(&right, &default.id).is_err());
    assert!(list_group_servers(&left, &default.id).is_ok());
    assert!(validate_connection_id(&right, &single.id).is_err());
    assert_eq!(
        local::read_items(&right, &b.key).unwrap()["connection:conn-fixture"]["group"],
        group_id
    );

    assert!(!local::read_items(&right, &b.key)
        .unwrap()
        .contains_key("script:one"));
    delete_connection_id(&left, &group.id).unwrap();
    delete_connection_id(&left, &default.id).unwrap();
    delete_connection_id(&left, &single.id).unwrap();
    engine::restore(&left, &left, &api, &mut a, 1, &|| {})
        .await
        .unwrap();
    engine::run(&right, &right, &api, &mut b, &|| {})
        .await
        .unwrap();
    assert_eq!(
        local::read_items(&right, &b.key).unwrap()["script:one"]["content"],
        "private-fixture-A"
    );
    for device in [&left, &right] {
        assert!(crate::ai_ssh::list_connection_ids(device)
            .unwrap()
            .is_empty());
        assert!(list_group_servers(device, &group.id).is_err());
        assert!(validate_connection_id(device, &single.id).is_err());
    }
    assert_eq!(local_id::load(&left).unwrap(), local_grant);
    assert!(local_id::load(&right).unwrap().is_none());
    let setup = api
        .security(&left, &mut a, "setup", &json!({"password":"correct-horse"}))
        .await
        .unwrap();
    let code = otp(setup["secret"].as_str().unwrap());
    let result = api
        .security(
            &left,
            &mut a,
            "enable",
            &json!({"ticket":setup["ticket"],"code":code}),
        )
        .await
        .unwrap();
    assert!(a.mfa);
    assert!(api
        .authenticate("alice", "correct-horse", "", false)
        .await
        .unwrap()
        .is_none());
    assert!(engine::run(&right, &right, &api, &mut b, &|| {})
        .await
        .is_err());
    assert!(account::load(&right).is_err());
    assert!(local::read_items(&right, &b.key)
        .unwrap()
        .contains_key("connection:conn-fixture"));
    let recovery = result["codes"][0].as_str().unwrap();
    let b = api
        .authenticate("alice", "correct-horse", recovery, false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(a.key, b.key);
    assert!(api
        .authenticate("alice", "correct-horse", recovery, false)
        .await
        .is_err());
    api.security(&left,&mut a,"password",&json!({"password":"correct-horse","newPassword":"replacement-password","code":result["codes"][1]})).await.unwrap();
    assert!(api
        .authenticate("alice", "correct-horse", "", false)
        .await
        .is_err());
    api.security(
        &left,
        &mut a,
        "disable",
        &json!({"password":"replacement-password","code":result["codes"][2]}),
    )
    .await
    .unwrap();
    let unlocked = api
        .authenticate("alice", "replacement-password", "", false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(a.key, unlocked.key);
    let other = api
        .authenticate("bob", "other-password", "", true)
        .await
        .unwrap()
        .unwrap();
    locked(&left, || activate(&left, &other)).unwrap();
    assert!(
        local::read_items(&bound_dir(&left, &other).unwrap(), &other.key)
            .unwrap()
            .is_empty()
    );
    assert!(bound_dir(&left, &a).is_err());
    assert_eq!(account::load(&left).unwrap().user_id, other.user_id);
    locked(&left, || activate(&left, &a)).unwrap();
    assert!(local::read_items(&bound_dir(&left, &a).unwrap(), &a.key)
        .unwrap()
        .contains_key("connection:conn-fixture"));

    for entry in fs::read_dir(store.join("v2")).unwrap().flatten() {
        let bytes = fs::read(entry.path()).unwrap();
        for secret in [
            "private-ssh-fixture",
            RFC_6238_BASE32,
            "PRIVATE KEY",
            "private-fixture-A",
            "private-fixture-B",
            "private-id-label",
            &single.id,
            &group.id,
            pin,
            "correct-horse",
            recovery,
            setup["secret"].as_str().unwrap(),
        ] {
            assert!(!bytes.windows(secret.len()).any(|w| w == secret.as_bytes()));
        }
    }
}

#[test]
fn concurrent_recent_connections_keep_the_newest_visit() {
    let recent = |at| {
        Items::from([(
            "recent:server".into(),
            json!({"id": "server", "lastConnectedAt": at}),
        )])
    };
    for (local, remote) in [(10, 15), (15, 10)] {
        let mut state = SyncState::default();
        let merged = engine::merge(&mut state, &recent(local), recent(remote));
        assert_eq!(merged, recent(15));
        assert!(state.conflicts.is_empty());
    }
}
