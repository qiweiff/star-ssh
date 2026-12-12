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
#[ignore = "starts a real Go backend; requires the Go toolchain"]
async fn two_devices_against_go_backend() {
    let port = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let dir = std::env::temp_dir().join(format!("starssh-sync-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let mut fixture = Fixture {
        dir: dir.clone(),
        child: None,
    };
    let exe = dir.join(format!("sync-server{}", std::env::consts::EXE_SUFFIX));
    let backend = Path::new(env!("CARGO_MANIFEST_DIR")).join("../backend");
    assert!(Command::new("go")
        .args(["build", "-o"])
        .arg(&exe)
        .arg("./cmd")
        .current_dir(backend)
        .status()
        .unwrap()
        .success());
    let store = dir.join("remote");
    fixture.child = Some(
        Command::new(exe)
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
    let ca_ids = seed_connections_and_cas(&left);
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
        local::read_optional::<Vec<String>>(&right.join("_groups.json")).unwrap(),
        ["team", "", "empty"]
    );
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
    updated.get_mut(&format!("group:{group_id}")).unwrap()["name"] = json!("renamed");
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
    assert_eq!(
        local::read_items(&right, &b.key).unwrap()["connection:conn-fixture"]["group"],
        group_id
    );

    assert!(!local::read_items(&right, &b.key)
        .unwrap()
        .contains_key("script:one"));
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
